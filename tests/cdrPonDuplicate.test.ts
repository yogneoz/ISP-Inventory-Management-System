/**
 * Customer-device duplicate probe — a blank PON serial is not an identity.
 *
 * PROVES, against real PostgreSQL:
 *   1. two register rows that both have no PON serial do not flag each other as
 *      duplicates (the probe used to compare `UPPER(TRIM(pon_serial)) = $3`
 *      unguarded, so `''` matched every empty-string PON in the register);
 *   2. a device that really does carry a PON still matches, so the guard
 *      narrowed the comparison instead of switching it off.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import dotenv from 'dotenv';
import { CDR_DUPLICATE_CHECK_SQL } from '../server/src/models/inventory.repo';

dotenv.config();

const BRANCH = 'PON-NULL-BR';
const CDR_NO_PON_A = 'pon-null-a';
const CDR_NO_PON_B = 'pon-null-b';
const CDR_WITH_PON = 'pon-null-c';
const DEVICE_WITH_PON = 'PONNULL-CARRY';

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 2, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (customer device duplicate probe)';

describe('customer-device duplicate probe with a blank PON', { skip: skipNoDb }, () => {
  before(async () => {
    await pool!.query(
      `INSERT INTO branches (id, code, name, location)
       VALUES ($1, 'PONB', 'Blank PON branch', 'Kathmandu')
       ON CONFLICT (id) DO NOTHING`,
      [BRANCH]
    );
    await pool!.query(
      `INSERT INTO customer_device_records
         (id, customer_name, customer_code, branch_id, product_name, device_serial, pon_serial, mac_address, status, notes)
       VALUES
         ($1, 'No PON A', 'PNA', $4, 'ONU', 'PONNULL-A', '', NULL, 'RENTAL', 'blank pon fixture'),
         ($2, 'No PON B', 'PNB', $4, 'ONU', 'PONNULL-B', '', NULL, 'RENTAL', 'blank pon fixture'),
         ($3, 'Has PON', 'PNC', $4, 'ONU', $5, 'PONNULL-PON', NULL, 'RENTAL', 'blank pon fixture')
       ON CONFLICT (id) DO NOTHING`,
      [CDR_NO_PON_A, CDR_NO_PON_B, CDR_WITH_PON, BRANCH, DEVICE_WITH_PON]
    );
  });

  after(async () => {
    if (pool) {
      await pool.query('DELETE FROM customer_device_records WHERE id = ANY($1::text[])', [
        [CDR_NO_PON_A, CDR_NO_PON_B, CDR_WITH_PON],
      ]);
      await pool.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
    }
  });

  test('two devices with no PON serial do not flag each other as duplicates', async () => {
    const result = await pool!.query(CDR_DUPLICATE_CHECK_SQL, [CDR_NO_PON_A, 'PONNULL-A', '', '']);
    assert.equal(
      result.rowCount,
      0,
      `a blank PON must not match another blank PON: ${JSON.stringify(result.rows)}`
    );
  });

  test('a real PON still matches, so the guard did not switch the check off', async () => {
    // The probe runs for a device nobody has registered yet, carrying a serial
    // nobody holds, so the PON is the only identity that can match.
    const result = await pool!.query(CDR_DUPLICATE_CHECK_SQL, ['pon-null-new', 'PONNULL-NEW', 'PONNULL-PON', '']);
    assert.equal(result.rowCount, 1, 'the carried PON is still detected');
    assert.equal(result.rows[0].field, 'pon_serial');
    assert.equal(result.rows[0].deviceSerial, DEVICE_WITH_PON);
  });
});
