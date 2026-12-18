/**
 * Reconcile a recorded migration checksum with the current file ONLY after the
 * migration's schema effects have been verified in the live database.
 *
 * This is not a migration bypass and it does not rewrite applied SQL. It is for
 * the narrow case where a numbered migration's file was corrected after it ran
 * (for example, the LEND-1 table file gained its BS-date columns, which 0023
 * then backfills). The version row keeps its original source/applied_at; only
 * the stale checksum is refreshed so the runner can proceed to the next
 * forward-only migration.
 *
 * Usage: npx tsx scripts/reconcile_migration_checksums.ts
 */
import { testDatabaseConnectionString } from './dbTarget.mjs';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import pg from 'pg';
import { migrationChecksum } from '../server/src/boot/migrations';

dotenv.config({ quiet: true });

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'scripts', 'migrations');

/** The definition of the posting-role CHECK the live database enforces. */
async function postingRoleConstraint(client: pg.PoolClient): Promise<string> {
  const result = await client.query(`
    SELECT pg_get_constraintdef(c.oid) AS definition
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'gl_accounts'
       AND c.conname = 'gl_accounts_posting_role_check'
  `);
  const definition = String(result.rows[0]?.definition || '');
  if (!definition) {
    throw new Error('gl_accounts_posting_role_check is missing from gl_accounts.');
  }
  return definition;
}

/**
 * 0011 and 0019 add their posting-role CHECK NOT VALID so a replay over a
 * populated schema.sql database cannot refuse rows their older lists predate.
 * Refreshing either checksum is only honest when the live constraint already
 * admits every role the current baseline allows (0028 installed and validated
 * that list), so the verifier reads the constraint instead of trusting the file.
 */
async function requirePostingRoles(
  client: pg.PoolClient,
  version: string,
  roles: string[]
): Promise<void> {
  const definition = await postingRoleConstraint(client);
  const missing = roles.filter((role) => !definition.includes(`'${role}'`));
  if (missing.length > 0) {
    throw new Error(
      `${version} cannot be reconciled: gl_accounts_posting_role_check does not admit ${missing.join(', ')}.`
    );
  }
}

/** Checks that the live schema already contains the migration's effects. */
const VERIFIERS: Record<string, (client: pg.PoolClient) => Promise<void>> = {
  '0011_wallet_receipts_and_settlements': async (client) => {
    await requirePostingRoles(client, '0011', ['LOAN_PAYABLE', 'SALES_RETURNS']);
  },
  '0019_lender_subledger': async (client) => {
    await requirePostingRoles(client, '0019', ['LOAN_PAYABLE', 'SALES_RETURNS']);
  },
  '0030_hot_table_storage': async (client) => {
    const result = await client.query(`
      SELECT relname, reloptions
        FROM pg_class
       WHERE relname IN ('inventory_stock', 'document_sequence_daily')
    `);
    for (const table of ['inventory_stock', 'document_sequence_daily']) {
      const options = String(result.rows.find((row: any) => row.relname === table)?.reloptions || '');
      if (!options.includes('fillfactor=80') || !options.includes('autovacuum_vacuum_scale_factor=0.02')) {
        throw new Error(`0030 cannot be reconciled: ${table} is missing its storage parameters.`);
      }
    }
  },
  '0022_lenders_and_loans': async (client) => {
    const result = await client.query(`
      SELECT
        to_regclass('public.lenders') IS NOT NULL AS lenders,
        to_regclass('public.loans') IS NOT NULL AS loans
    `);
    const row = result.rows[0] || {};
    if (!row.lenders || !row.loans) {
      throw new Error('0022 cannot be reconciled: lenders/loans tables are missing.');
    }
  },
  '0087_accounting_deletion_archives': async (client) => {
    const result = await client.query(`
      SELECT
        to_regclass('public.accounting_deletion_archives') IS NOT NULL AS archives,
        EXISTS (
          SELECT 1
            FROM information_schema.columns
           WHERE table_schema = 'public'
             AND table_name = 'accounting_deletion_archives'
             AND column_name = 'journal_date_bs'
             AND is_nullable = 'NO'
        ) AS journal_date_bs,
        (
          SELECT count(*)
            FROM pg_indexes
           WHERE schemaname = 'public'
             AND tablename = 'accounting_deletion_archives'
             AND indexname IN (
               'idx_accounting_deletion_archives_journal',
               'idx_accounting_deletion_archives_deleted_at'
             )
        ) AS indexes
    `);
    const row = result.rows[0] || {};
    if (!row.archives) {
      throw new Error('0087 cannot be reconciled: accounting_deletion_archives is missing.');
    }
    if (!row.journal_date_bs) {
      throw new Error(
        '0087 cannot be reconciled: accounting_deletion_archives.journal_date_bs is missing or nullable.'
      );
    }
    if (Number(row.indexes) < 2) {
      throw new Error('0087 cannot be reconciled: accounting_deletion_archives indexes are missing.');
    }
  },
};

/**
 * The same digest the runner records, imported rather than re-implemented: a
 * repaired row must agree with what the next boot recomputes, and a comment-only
 * difference is not a mismatch at all any more (worklist A4).
 */
function checksum(sql: string): string {
  return migrationChecksum(sql);
}

async function main(): Promise<void> {
  if (!testDatabaseConnectionString()) {
    throw new Error('DATABASE_URL is not set.');
  }
  const pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined });
  const client = await pool.connect();
  try {
    const recorded = await client.query(
      'SELECT version, checksum, source FROM schema_migrations ORDER BY version'
    );
    const files = new Map<string, string>();
    for (const file of fs.readdirSync(MIGRATIONS_DIR)) {
      if (!/^\d{4}_.*\.sql$/.test(file)) continue;
      files.set(
        file.replace(/\.sql$/, ''),
        checksum(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
      );
    }

    const mismatches = recorded.rows.filter((row) => {
      const current = files.get(row.version);
      return current && current !== row.checksum;
    });
    if (mismatches.length === 0) {
      console.log('migration checksums: nothing to reconcile');
      return;
    }

    await client.query('BEGIN');
    try {
      for (const row of mismatches) {
        const verify = VERIFIERS[row.version];
        if (!verify) {
          throw new Error(
            `Migration ${row.version} differs from its recorded checksum and has no verifier. ` +
              'Add a schema verifier before reconciling it.'
          );
        }
        await verify(client);
        const current = files.get(row.version)!;
        await client.query('UPDATE schema_migrations SET checksum = $2 WHERE version = $1', [
          row.version,
          current,
        ]);
        console.log(
          `migration checksum reconciled: ${row.version} ` +
            `(${row.checksum.slice(0, 12)}… -> ${current.slice(0, 12)}…)`
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
