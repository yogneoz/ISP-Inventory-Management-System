/**
 * Migration 0110 — cheque party_id backfill.
 *
 * Old cheque rows have no party_id because migration 0108 added the column as
 * nullable. Clearance needs a party for its AR/AP control leg, so 0110 fills
 * the id from the linked invoice, then from a unique name match, and leaves
 * ambiguous rows for finance to fix on the edit form.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_cheque_party_backfill_test';
const BR = 'CQBF';
const OTHER_BR = 'CQBO';
const schemaSql = fs.readFileSync(path.join(process.cwd(), 'scripts', 'schema.sql'), 'utf8');
const migrationSql = fs.readFileSync(
  path.join(process.cwd(), 'scripts', 'migrations', '0110_cheque_party_backfill.sql'),
  'utf8'
);

let dbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    dbReachable = true;
  } catch {
    dbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

describe('migration 0110 cheque party backfill', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;

  before(async () => {
    throwaway = await createThrowawayDatabase(testDatabaseConnectionString()!, TEST_DB);
    const db = throwaway.pool;
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    await db.query(schemaSql);
    await db.query(
      `INSERT INTO branches (id, code, name, location, active, allow_procurement, allow_warehouse_transfer, is_demo)
       VALUES ($1, $1, 'Backfill Branch', 'Test', TRUE, TRUE, TRUE, FALSE),
              ($2, $2, 'Other Branch', 'Test', TRUE, TRUE, TRUE, FALSE)`,
      [BR, OTHER_BR]
    );
    await db.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status, credit_limit)
       VALUES ('cqbf-c1', 'cqbf-c1', 'Unique Customer', '9800000010', $1, 'ACTIVE', 0),
              ('cqbf-c2', 'cqbf-c2', 'Shared Customer', '9800000011', $1, 'ACTIVE', 0),
              ('cqbf-c3', 'cqbf-c3', 'Shared Customer', '9800000012', $1, 'ACTIVE', 0),
              ('cqbf-c4', 'cqbf-c4', 'Unique Customer', '9800000013', $2, 'ACTIVE', 0)`,
      [BR, OTHER_BR]
    );
    await db.query(
      `INSERT INTO suppliers (id, supplier_code, name, status)
       VALUES ('cqbf-s1', 'CQBF-S1', 'Unique Supplier', 'ACTIVE'),
              ('cqbf-s2', 'CQBF-S2', 'Twin Supplier', 'ACTIVE'),
              ('cqbf-s3', 'CQBF-S3', 'Twin Supplier', 'ACTIVE')`
    );
    await db.query(
      `INSERT INTO sales_invoices (id, invoice_number, customer_id, customer_name, branch_id, invoice_date_ad, invoice_date_bs)
       VALUES ('cqbf-si-1', 'CQBF-INV-1', 'cqbf-c1', 'Unique Customer', $1, '2026-10-10', '2083-06-24'),
              ('cqbf-si-2', 'CQBF-INV-2', 'cqbf-c4', 'Unique Customer', $2, '2026-10-10', '2083-06-24')`,
      [BR, OTHER_BR]
    );
    await db.query(
      `INSERT INTO purchase_invoices (id, invoice_number, supplier_id, supplier_name, branch_id, invoice_date_ad, invoice_date_bs)
       VALUES ('cqbf-pi-1', 'CQBF-BILL-1', 'cqbf-s1', 'Unique Supplier', $1, '2026-10-10', '2083-06-24')`,
      [BR]
    );
    await db.query(
      `INSERT INTO cheque_instruments
         (id, branch_id, cheque_no, cheque_date_ad, cheque_date_bs, direction, party, amount, status,
          source_doc_type, source_doc_id, party_id)
       VALUES
         ('cqbf-src-sales', $1, 'CN-1', '2026-10-11', '2083-06-25', 'RECEIVED', 'Old Customer Name', 100, 'UNCLEARED', 'SALES_INVOICE', 'cqbf-si-1', NULL),
         ('cqbf-src-purchase', $1, 'CN-2', '2026-10-11', '2083-06-25', 'ISSUED', 'Old Vendor', 200, 'CLEARED', 'PURCHASE_INVOICE', 'cqbf-pi-1', NULL),
         ('cqbf-name-cust', $1, 'CN-3', '2026-10-11', '2083-06-25', 'RECEIVED', '  unique customer ', 300, 'UNCLEARED', NULL, NULL, NULL),
         ('cqbf-name-sharing', $1, 'CN-4', '2026-10-11', '2083-06-25', 'RECEIVED', 'Shared Customer', 400, 'UNCLEARED', NULL, NULL, NULL),
         ('cqbf-name-sup', $1, 'CN-5', '2026-10-11', '2083-06-25', 'ISSUED', 'Unique Supplier', 500, 'UNCLEARED', NULL, NULL, NULL),
         ('cqbf-name-twin', $1, 'CN-6', '2026-10-11', '2083-06-25', 'ISSUED', 'Twin Supplier', 600, 'UNCLEARED', NULL, NULL, NULL),
         ('cqbf-preset', $1, 'CN-7', '2026-10-11', '2083-06-25', 'RECEIVED', 'Shared Customer', 700, 'UNCLEARED', NULL, NULL, 'KEEP-ME'),
         ('cqbf-other-branch', $1, 'CN-8', '2026-10-11', '2083-06-25', 'RECEIVED', 'Unlisted Party', 800, 'UNCLEARED', 'SALES_INVOICE', 'cqbf-si-2', NULL)`,
      [BR]
    );
  });

  after(async () => {
    if (throwaway) await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
  });

  test('fills from the source invoice, then a unique name match, and leaves ambiguous rows null', async () => {
    await throwaway!.pool.query(migrationSql);
    await throwaway!.pool.query(migrationSql);

    const rows = (
      await throwaway!.pool.query(
        `SELECT id, party_id AS "partyId" FROM cheque_instruments WHERE id LIKE 'cqbf-%' ORDER BY id`
      )
    ).rows;
    const byId = new Map(rows.map((row: any) => [row.id, row.partyId]));
    assert.equal(byId.get('cqbf-src-sales'), 'cqbf-c1', 'received cheque takes the sales invoice customer');
    assert.equal(byId.get('cqbf-src-purchase'), 'cqbf-s1', 'issued cheque takes the purchase invoice supplier');
    assert.equal(byId.get('cqbf-name-cust'), 'cqbf-c1', 'unique branch customer name fills the id');
    assert.equal(byId.get('cqbf-name-sharing'), null, 'shared customer name stays null');
    assert.equal(byId.get('cqbf-name-sup'), 'cqbf-s1', 'unique supplier name fills the id');
    assert.equal(byId.get('cqbf-name-twin'), null, 'shared supplier name stays null');
    assert.equal(byId.get('cqbf-preset'), 'KEEP-ME', 'an existing party id is never rewritten');
    assert.equal(
      byId.get('cqbf-other-branch'),
      null,
      'a source invoice at another branch does not supply a party'
    );
  });
});
