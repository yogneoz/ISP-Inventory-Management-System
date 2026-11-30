/**
 * A schema-only database that already holds rows must survive the full numbered
 * replay that boot performs after adopting its shape.
 *
 * That is the state CI and the restore drill live in: `.github/workflows/ci.yml`
 * applies `scripts/schema.sql` with psql, seeds, and the booted server adopts the
 * shape and applies every migration the ledger has never seen. 0011 and 0019
 * re-declared `gl_accounts_posting_role_check` with the lists that were current
 * when they were written, so the replay died with
 *
 *   check constraint "gl_accounts_posting_role_check" of relation "gl_accounts"
 *   is violated by some row        (SQLSTATE 23514)
 *
 * as soon as the chart held a `LOAN_PAYABLE` or `SALES_RETURNS` account — roles
 * later migrations added. Both files now install their historical lists
 * `NOT VALID`, and 0028 replaces the posting-role constraint with the full list,
 * validated.
 *
 * Every value seeded here is read from the constraints the baseline itself
 * installs, so a role or subledger type added to `schema.sql` later lands in the
 * seed and a narrowing migration fails here before it reaches an install.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import { runSchemaMigrations } from '../server/src/boot/migrations';
import {
  createThrowawayDatabase,
  dropThrowawayDatabase,
  type ThrowawayDatabase,
} from './fixtures/throwawayDatabase';

dotenv.config();

const ROOT = path.resolve('.');
const SCHEMA_SQL = fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8');
const MIGRATIONS_DIR = path.join(ROOT, 'scripts', 'migrations');
const DB_NAME = 'inventory_schema_replay_test';
const BASE_URL = process.env.DATABASE_URL;

let reachable = false;
if (BASE_URL) {
  const probe = new pg.Client({ connectionString: BASE_URL, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    reachable = true;
  } catch {
    reachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = reachable ? false : 'needs a reachable PostgreSQL (requirePostgres gate)';

interface ConstraintShape {
  definition: string;
  validated: boolean;
}

async function readConstraint(pool: pg.Pool, name: string): Promise<ConstraintShape> {
  const result = await pool.query(
    `SELECT pg_get_constraintdef(c.oid) AS definition, c.convalidated AS validated
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.conname = $1
        AND n.nspname = current_schema()`,
    [name]
  );
  assert.equal(result.rowCount, 1, `${name} must exist on the baseline schema`);
  return {
    definition: String(result.rows[0].definition),
    validated: Boolean(result.rows[0].validated),
  };
}

/** The quoted literals of a generated CHECK — its IN-list values. */
function allowedValues(definition: string): string[] {
  return [...definition.matchAll(/'([^']+)'/g)].map((match) => match[1]);
}

describe('numbered migration replay over a seeded schema-only database', { skip: skipNoDb }, () => {
  let db: ThrowawayDatabase | null = null;

  after(async () => {
    if (!db) return;
    await db.pool.end().catch(() => undefined);
    await dropThrowawayDatabase(db.adminPool, DB_NAME);
    db = null;
  });

  test('applies every migration and leaves the posting-role CHECK validated and full', async () => {
    assert.ok(BASE_URL);
    db = await createThrowawayDatabase(BASE_URL, DB_NAME);
    const { pool } = db;

    const postingRoles = allowedValues(
      (await readConstraint(pool, 'gl_accounts_posting_role_check')).definition
    );
    const subledgerTypes = allowedValues(
      (await readConstraint(pool, 'gl_accounts_subledger_type_check')).definition
    ).filter((type) => type !== 'NONE');
    assert.equal(
      postingRoles.length,
      29,
      'scripts/schema.sql installs the 29 posting roles that 0011 and 0019 predate'
    );
    assert.ok(subledgerTypes.length > 0, 'the baseline must name its subledger types');

    await pool.query(
      `INSERT INTO gl_account_groups (id, code, name, account_type, statement_group, normal_balance)
       VALUES ('g-replay', 'REPLAY', 'Replay probe', 'ASSET', 'CURRENT_ASSET', 'DEBIT')`
    );
    await pool.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ('b-replay', 'REPLAY', 'Replay probe', 'Kathmandu')`
    );

    // One account per posting role, the way a seeded chart holds them: 0011 and
    // 0019 both re-declare the constraint every one of these rows must satisfy.
    for (const [index, role] of postingRoles.entries()) {
      await pool.query(
        `INSERT INTO gl_accounts
           (id, code, name, group_id, is_control, subledger_type, posting_role, normal_balance)
         VALUES ($1, $2, $3, 'g-replay', FALSE, 'NONE', $4, 'D')`,
        [`replay-role-${index}`, `R${index}`, `Replay role ${role}`, role]
      );
    }

    // A control account and a book per subledger type, plus one posted entry
    // each: the three other CHECKs 0019 re-declares. The date predates every
    // fiscal partition the migrations create, so the rows stay in the default
    // partition and cannot block a new one.
    await pool.query(
      `INSERT INTO gl_journals_registry (id, journal_no, journal_date_ad)
       VALUES ('j-replay', 'REPLAY-1', DATE '2000-01-01')`
    );
    for (const [index, type] of subledgerTypes.entries()) {
      const accountId = `replay-control-${index}`;
      await pool.query(
        `INSERT INTO gl_accounts
           (id, code, name, group_id, is_control, subledger_type, normal_balance)
         VALUES ($1, $2, $3, 'g-replay', TRUE, $4, 'D')`,
        [accountId, `C${index}`, `Replay control ${type}`, type]
      );
      await pool.query(
        `INSERT INTO gl_subledgers (id, code, name, subledger_type, main_account_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [`book-${index}`, `B${index}`, `Replay book ${type}`, type, accountId]
      );
      const lineId = `line-${index}`;
      await pool.query(
        `INSERT INTO gl_journal_line_registry (id, journal_id, line_no, journal_date_ad)
         VALUES ($1, 'j-replay', $2, DATE '2000-01-01')`,
        [lineId, index + 1]
      );
      await pool.query(
        `INSERT INTO gl_subledger_entries
           (id, journal_id, journal_line_id, account_id, subledger_id, subledger_type,
            branch_id, entry_date_ad, entry_date_bs, debit, credit)
         VALUES ($1, 'j-replay', $2, $3, $4, $5, 'b-replay', DATE '2000-01-01', '2056-09-17', 1.00, 0)`,
        [`entry-${index}`, lineId, accountId, `book-${index}`, type]
      );
    }

    const client = await pool.connect();
    try {
      const result = await runSchemaMigrations(client as any, {
        baselineSql: SCHEMA_SQL,
        migrationsDir: MIGRATIONS_DIR,
      });

      const versions = fs
        .readdirSync(MIGRATIONS_DIR)
        .filter((name) => /^\d{4}_[A-Za-z0-9_.-]+\.sql$/.test(name))
        .map((name) => name.replace(/\.sql$/, ''))
        .sort();
      assert.equal(result.baselineSource, 'ADOPTED', 'the seeded schema must be adopted, not rebuilt');
      assert.equal(result.applied.length, versions.length, 'every numbered file must replay');
      assert.equal(result.currentVersion, versions[versions.length - 1]);
    } finally {
      client.release();
    }

    const finalCheck = await readConstraint(pool, 'gl_accounts_posting_role_check');
    assert.equal(finalCheck.validated, true, '0028 must leave the posting-role CHECK validated');
    const finalRoles = allowedValues(finalCheck.definition);
    assert.deepEqual(
      finalRoles.slice().sort(),
      postingRoles.slice().sort(),
      'the replay must not narrow the posting roles the baseline allows'
    );
    assert.ok(finalRoles.includes('LOAN_PAYABLE'), 'LOAN_PAYABLE must survive the replay');
    assert.ok(finalRoles.includes('SALES_RETURNS'), 'SALES_RETURNS must survive the replay');

    const seeded = await pool.query(
      `SELECT count(*)::int AS accounts FROM gl_accounts WHERE id LIKE 'replay-%'`
    );
    assert.equal(
      seeded.rows[0].accounts,
      postingRoles.length + subledgerTypes.length,
      'the replay must leave the seeded accounts in place'
    );
  });
});
