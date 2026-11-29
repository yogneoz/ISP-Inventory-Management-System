/**
 * Phase 4 — field custody and staged mobile asset events.
 *
 * Proves the boundary the owner approved:
 *   1. a staged event changes no register until an approver applies it;
 *   2. install applies the custody copy (asset, serial, device row, warranty)
 *      with the visit's date, not the approval date;
 *   3. a rejection leaves every register untouched;
 *   4. a return keeps the unit's seller coverage (warranty follows the serial);
 *   5. a swap preserves the customer's original window on the replacement while
 *      each unit keeps its own vendor coverage;
 *   6. a CAPITALIZATION event cannot be applied by a store approver.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setPermissionMatrix } from '../server/src/state/runtimeState';
import { withTransaction } from '../server/src/db/transactions';
import { stageMobileLifecycleEvents, stageAssetLifecycleEvent } from '../server/src/services/assetLifecycle.service';
import { purgeAuditLogs } from './support/purgeAuditLogs';
import { resolveBsDateForLedgerSync } from '../server/src/utils/bsDate';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (process.env.DATABASE_URL) {
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const BRANCH = 'p4-br-a';
const BRANCH_B = 'p4-br-b';
const CUSTOMER = 'p4-cus';
const TECH = 'p4-tech';
const WO = 'a4a4a4a4-0000-4000-8000-000000000001';
const TODAY = '2026-11-29';

const ASSET_INSTALL = 'p4-asset-install';
const SERIAL_INSTALL = 'P4-SN-INSTALL';
const ASSET_SWAP_OUT = 'p4-asset-swap-out';
const SERIAL_SWAP_OUT = 'P4-SN-SWAP-OUT';
const ASSET_SWAP_IN = 'p4-asset-swap-in';
const SERIAL_SWAP_IN = 'P4-SN-SWAP-IN';
const ASSET_RETURN = 'p4-asset-return';
const SERIAL_RETURN = 'P4-SN-RETURN';

function user(id: string, role: string, branchId = BRANCH) {
  return { id, email: `${id}@example.com`, name: id, role, branchId, allowedBranchIds: [], canSwitchUser: false };
}
const superToken = issueAuthToken(user('p4-super', 'SUPER_ADMIN') as any);
const storeToken = issueAuthToken(user('p4-store', 'BRANCH_MANAGER') as any);
const financeToken = issueAuthToken(user('p4-finance', 'ACCOUNTANT') as any);
const auditorToken = issueAuthToken(user('p4-auditor', 'AUDITOR') as any);
const otherBranchToken = issueAuthToken(user('p4-store-b', 'BRANCH_MANAGER', BRANCH_B) as any);

describe('field custody and staged asset events (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let server: http.Server | null = null;
  let base = '';

  async function request(method: string, path: string, body: any, token: string) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  async function stageInstall(assetId: string, serial: string) {
    return withTransaction(async (client) => {
      return stageMobileLifecycleEvents({
        client,
        employee: { id: TECH, branch_id: BRANCH },
        order: { id: WO, branch_id: BRANCH, customer_id: CUSTOMER, customer_name: 'P4 Customer' },
        dateAD: TODAY,
        installSerials: [serial],
        returnedSerials: [],
        swaps: [],
        actor: 'p4-tech@example.com',
      });
    });
  }

  async function assetRow(id: string) {
    return (
      await pool!.query(
        `SELECT status, assigned_customer_id AS "customerId", assigned_employee_id AS "employeeId",
                to_char(assignment_date_ad, 'YYYY-MM-DD') AS "assignmentDateAD"
           FROM fixed_assets WHERE id = $1`,
        [id]
      )
    ).rows[0];
  }

  async function serialRow(serial: string) {
    return (
      await pool!.query(
        `SELECT status, customer_id AS "customerId", holder_employee_id AS "holder",
                location_kind AS "locationKind", location_id AS "locationId",
                to_char(installed_date_ad, 'YYYY-MM-DD') AS "installedDateAD",
                installed_date_bs AS "installedDateBS",
                to_char(vendor_warranty_expiry_ad, 'YYYY-MM-DD') AS "vendorExpiry"
           FROM serial_log WHERE device_serial = $1`,
        [serial]
      )
    ).rows[0];
  }

  before(async () => {
    await pool!.query('DELETE FROM asset_lifecycle_events WHERE source_ref LIKE $1', ['P4-%']);
    await pool!.query('DELETE FROM asset_lifecycle_events WHERE branch_id = ANY($1::text[])', [[BRANCH, BRANCH_B]]);
    await pool!.query('DELETE FROM warranty_coverages WHERE serial_number LIKE $1', ['P4-SN-%']);
    await pool!.query('DELETE FROM customer_device_records WHERE device_serial LIKE $1', ['P4-SN-%']);
    await pool!.query('DELETE FROM fixed_assets WHERE id LIKE $1', ['p4-asset-%']);
    await pool!.query('DELETE FROM serial_log WHERE device_serial LIKE $1', ['P4-SN-%']);
    await pool!.query('DELETE FROM field_work_orders WHERE id = $1::uuid', [WO]);
    await pool!.query('DELETE FROM employees WHERE id = $1', [TECH]);
    await pool!.query('DELETE FROM customer_records WHERE id = $1', [CUSTOMER]);
    await pool!.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, BRANCH_B]]);

    await pool!.query(
      "INSERT INTO branches (id, code, name, location) VALUES ($1,'P4A','P4 Branch A','T'), ($2,'P4B','P4 Branch B','T')",
      [BRANCH, BRANCH_B]
    );
    await pool!.query(
      "INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id) VALUES ($1,'P4C','P4 Customer','9800000001',$2)",
      [CUSTOMER, BRANCH]
    );
    await pool!.query(
      "INSERT INTO employees (id, employee_code, name, branch_id) VALUES ($1,'P4T','P4 Technician',$2)",
      [TECH, BRANCH]
    );
    await pool!.query(
      `INSERT INTO field_work_orders
        (id, work_order_no, branch_id, customer_id, kind, status, technician_id, technician_name, scheduled_date_ad, created_by)
       VALUES ($1::uuid, 'P4-WO-1', $2, $3, 'INSTALL', 'ASSIGNED', $4, 'P4 Technician', $5, 'p4-test')`,
      [WO, BRANCH, CUSTOMER, TECH, TODAY]
    );

    const insertAsset = (id: string, serial: string, status: string, customer: string | null) =>
      pool!.query(
        `INSERT INTO fixed_assets
          (id, tag_number, name, category, branch_id, acquisition_date_ad, acquisition_date_bs,
           acquisition_cost, net_book_value, status, device_serial,
           assigned_type, assigned_customer_id, assigned_customer_name,
           assigned_employee_id, assigned_employee_name, assigned_work_order_id, assignment_date_ad, assignment_date_bs)
         VALUES ($1, $2, 'P4 ONU', 'CPE', $3, $4, $5, 1000, 1000, $6, $7,
                 $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          id,
          `TAG-${id}`,
          BRANCH,
          TODAY,
          '2082-08-13',
          status,
          serial,
          customer ? 'CUSTOMER' : 'EMPLOYEE',
          customer,
          customer ? 'P4 Customer' : null,
          customer ? null : TECH,
          customer ? null : 'P4 Technician',
          customer ? null : WO,
          customer ? TODAY : null,
          customer ? '2082-08-13' : null,
        ]
      );

    await insertAsset(ASSET_INSTALL, SERIAL_INSTALL, 'IN_USE', null);
    await insertAsset(ASSET_SWAP_IN, SERIAL_SWAP_IN, 'IN_USE', null);
    await insertAsset(ASSET_SWAP_OUT, SERIAL_SWAP_OUT, 'ASSIGNED_TO_CUSTOMER', CUSTOMER);
    await insertAsset(ASSET_RETURN, SERIAL_RETURN, 'ASSIGNED_TO_CUSTOMER', CUSTOMER);

    const serial = (id: string, status: string, customer: string | null, holder: string | null) =>
      pool!.query(
        `INSERT INTO serial_log (id, device_serial, product_name, branch_id, status, customer_id,
                                 customer_name, holder_employee_id, created_at)
         VALUES ($1, $2, 'P4 ONU', $3, $4, $5, $6, $7, now())`,
        [`${id}-row`, id, BRANCH, status, customer, customer ? 'P4 Customer' : null, holder]
      );
    await serial(SERIAL_INSTALL, 'IN_CUSTODY', null, TECH);
    await serial(SERIAL_SWAP_IN, 'IN_CUSTODY', null, TECH);
    await serial(SERIAL_SWAP_OUT, 'CUSTOMER_ASSIGNED', CUSTOMER, null);
    await serial(SERIAL_RETURN, 'CUSTOMER_ASSIGNED', CUSTOMER, null);

    const coverageSeeds: Array<[string, string, string, string, string]> = [
      ['p4-wc-out-seller', 'SELLER', SERIAL_SWAP_OUT, '2026-06-01', '2027-05-31'],
      ['p4-wc-ret-seller', 'SELLER', SERIAL_RETURN, '2025-10-01', '2026-09-30'],
      ['p4-wc-out-vendor', 'VENDOR', SERIAL_SWAP_OUT, '2026-01-01', '2028-01-01'],
      ['p4-wc-in-vendor', 'VENDOR', SERIAL_SWAP_IN, '2026-02-01', '2028-02-01'],
      ['p4-wc-ins-vendor', 'VENDOR', SERIAL_INSTALL, '2026-03-01', '2027-02-03'],
    ];
    for (const [id, type, serial, startAD, endAD] of coverageSeeds) {
      await pool!.query(
        `INSERT INTO warranty_coverages
          (id, coverage_type, item_category, product_name, serial_number, branch_id,
           source_type, start_date_ad, start_date_bs, end_date_ad, end_date_bs, is_current)
         VALUES ($1, $2, 'CPE', 'P4 ONU', $3, $4, 'MANUAL', $5, $6, $7, $8, TRUE)`,
        [id, type, serial, BRANCH, startAD, resolveBsDateForLedgerSync(startAD), endAD, resolveBsDateForLedgerSync(endAD)]
      );
    }

    setPermissionMatrix({
      'assets-view': { SUPER_ADMIN: true, BRANCH_MANAGER: true, ACCOUNTANT: true, AUDITOR: true },
      'assets-manage': { SUPER_ADMIN: true, BRANCH_MANAGER: true, ACCOUNTANT: true, AUDITOR: false },
      'assets-review': { SUPER_ADMIN: true, BRANCH_MANAGER: true, ACCOUNTANT: true, AUDITOR: false },
      'assets-capitalize-approve': { SUPER_ADMIN: true, BRANCH_MANAGER: false, ACCOUNTANT: true, AUDITOR: false },
    } as any);

    const app = createApp();
    registerAllRoutes(app);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  after(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        (server as any).closeAllConnections?.();
        server!.close(() => resolve());
      });
    }
    if (pool) {
      await pool.query('DELETE FROM asset_lifecycle_events WHERE branch_id = ANY($1::text[])', [[BRANCH, BRANCH_B]]);
      await pool.query('DELETE FROM warranty_coverages WHERE serial_number LIKE $1', ['P4-SN-%']);
      await pool.query('DELETE FROM customer_device_records WHERE device_serial LIKE $1', ['P4-SN-%']);
      await pool.query('DELETE FROM fixed_assets WHERE id LIKE $1', ['p4-asset-%']);
      await pool.query('DELETE FROM serial_log WHERE device_serial LIKE $1', ['P4-SN-%']);
      await pool.query('DELETE FROM field_work_orders WHERE id = $1::uuid', [WO]);
      await purgeAuditLogs(pool, 'DELETE FROM audit_logs WHERE branch_id = ANY($1::text[])', [[BRANCH, BRANCH_B]]);
      await pool.query('DELETE FROM employees WHERE id = $1', [TECH]);
      await pool.query('DELETE FROM customer_records WHERE id = $1', [CUSTOMER]);
      await pool.query('DELETE FROM branches WHERE id = ANY($1::text[])', [[BRANCH, BRANCH_B]]);
      await pool.end();
    }
    setPermissionMatrix({});
  });

  test('a staged install moves nothing until a store approver applies it', async () => {
    const staged = await stageInstall(ASSET_INSTALL, SERIAL_INSTALL);
    assert.equal(staged.staged.length, 1);
    assert.equal(staged.staged[0].event_type, 'INSTALL');
    assert.equal(staged.staged[0].status, 'PENDING_REVIEW');

    assert.equal((await assetRow(ASSET_INSTALL)).status, 'IN_USE', 'staging does not move the asset');
    assert.equal((await serialRow(SERIAL_INSTALL)).status, 'IN_CUSTODY', 'staging does not move the serial');

    const queue = await request('GET', '/api/assets/review-queue', undefined, storeToken);
    assert.equal(queue.status, 200, JSON.stringify(queue.body));
    assert.ok(queue.body.rows.some((row: any) => row.id === staged.staged[0].id), 'the queue lists the pending install');

    const applied = await request(
      'POST',
      `/api/assets/review-queue/${staged.staged[0].id}/apply`,
      {},
      storeToken
    );
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const asset = await assetRow(ASSET_INSTALL);
    assert.equal(asset.status, 'ASSIGNED_TO_CUSTOMER');
    assert.equal(asset.customerId, CUSTOMER);
    assert.equal(asset.employeeId, null, 'the technician custody is cleared');
    assert.equal(asset.assignmentDateAD, TODAY, 'the visit date, not the approval date');

    const serial = await serialRow(SERIAL_INSTALL);
    assert.equal(serial.status, 'CUSTOMER_ASSIGNED');
    assert.equal(serial.locationKind, 'CUSTOMER');
    assert.equal(serial.locationId, CUSTOMER);
    assert.equal(serial.installedDateAD, TODAY);
    assert.ok(serial.installedDateBS, 'the BS half is written, never supplied by the caller');
    assert.equal(serial.vendorExpiry, '2027-02-03', 'the register snapshots the vendor term');

    const cdr = await pool!.query('SELECT status FROM customer_device_records WHERE id = $1', [
      `cdr-asset-${ASSET_INSTALL}`,
    ]);
    assert.equal(cdr.rows[0]?.status, 'RENTAL');

    const again = await request(
      'POST',
      `/api/assets/review-queue/${staged.staged[0].id}/apply`,
      {},
      storeToken
    );
    assert.equal(again.status, 200);
    assert.equal(again.body.alreadyApplied, true, 'a second apply is a no-op');

    const custody = await request('GET', `/api/assets/custody/${ASSET_INSTALL}`, undefined, storeToken);
    assert.equal(custody.status, 200);
    assert.equal(custody.body.location_kind, 'CUSTOMER');
    assert.ok(custody.body.timeline.some((row: any) => row.event_type === 'INSTALL'));
  });

  test('a rejection leaves the register untouched and records its reason', async () => {
    const staged = await stageInstall(ASSET_SWAP_IN, SERIAL_SWAP_IN);
    const eventId = staged.staged[0].id;
    const rejected = await request(
      'POST',
      `/api/assets/review-queue/${eventId}/reject`,
      { reason: 'Wrong unit scanned at the site' },
      storeToken
    );
    assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
    assert.equal(rejected.body.status, 'REJECTED');
    assert.equal((await assetRow(ASSET_SWAP_IN)).status, 'IN_USE');
    assert.equal((await serialRow(SERIAL_SWAP_IN)).status, 'IN_CUSTODY');

    const applyRejected = await request('POST', `/api/assets/review-queue/${eventId}/apply`, {}, storeToken);
    assert.equal(applyRejected.status, 409);
  });

  test('a swap keeps vendor cover per serial and the customer window on the replacement', async () => {
    const staged = await withTransaction(async (client) =>
      stageMobileLifecycleEvents({
        client,
        employee: { id: TECH, branch_id: BRANCH },
        order: { id: WO, branch_id: BRANCH, customer_id: CUSTOMER, customer_name: 'P4 Customer' },
        dateAD: TODAY,
        installSerials: [],
        returnedSerials: [],
        swaps: [{ out: SERIAL_SWAP_OUT, in: SERIAL_SWAP_IN }],
        actor: 'p4-tech@example.com',
      })
    );
    assert.equal(staged.staged.length, 2);
    const outEvent = staged.staged.find((row: any) => row.event_type === 'SWAP_OUT');
    const inEvent = staged.staged.find((row: any) => row.event_type === 'SWAP_IN');
    assert.equal(inEvent.original_install_date_ad, '2026-06-01');
    assert.equal(inEvent.warranty_end_date_ad, '2027-05-31');
    assert.equal(String(inEvent.prior_event_id), String(outEvent.id));

    assert.equal((await request('POST', `/api/assets/review-queue/${outEvent.id}/apply`, {}, storeToken)).status, 200);
    assert.equal((await request('POST', `/api/assets/review-queue/${inEvent.id}/apply`, {}, storeToken)).status, 200);

    const outSerial = await serialRow(SERIAL_SWAP_OUT);
    assert.equal(outSerial.status, 'IN_STOCK', 'the failed unit returns to the shelf');
    assert.equal((await assetRow(ASSET_SWAP_OUT)).status, 'ACTIVE');

    const inSerial = await serialRow(SERIAL_SWAP_IN);
    assert.equal(inSerial.status, 'CUSTOMER_ASSIGNED');
    assert.equal(inSerial.customerId, CUSTOMER);
    assert.equal(inSerial.installedDateAD, TODAY);
    assert.equal((await assetRow(ASSET_SWAP_IN)).status, 'ASSIGNED_TO_CUSTOMER');

    // The customer's promise follows the replacement: same start and expiry.
    const coverage = await pool!.query(
      `SELECT to_char(start_date_ad,'YYYY-MM-DD') AS "start", to_char(end_date_ad,'YYYY-MM-DD') AS "end", is_current
         FROM warranty_coverages WHERE serial_number = $1 AND coverage_type = 'SELLER'`,
      [SERIAL_SWAP_IN]
    );
    assert.deepEqual(coverage.rows[0], { start: '2026-06-01', end: '2027-05-31', is_current: true });

    // Each unit keeps its own vendor term; the swap never transfers one.
    const vendor = await pool!.query(
      `SELECT serial_number, to_char(end_date_ad,'YYYY-MM-DD') AS "end"
         FROM warranty_coverages WHERE coverage_type = 'VENDOR' AND serial_number = ANY($1) ORDER BY 1`,
      [[SERIAL_SWAP_OUT, SERIAL_SWAP_IN]]
    );
    assert.deepEqual(
      vendor.rows.map((row: any) => [row.serial_number, row.end]),
      [
        [SERIAL_SWAP_IN, '2028-02-01'],
        [SERIAL_SWAP_OUT, '2028-01-01'],
      ]
    );
  });

  test('a return keeps the seller coverage and clears the customer custody', async () => {
    const staged = await withTransaction(async (client) =>
      stageMobileLifecycleEvents({
        client,
        employee: { id: TECH, branch_id: BRANCH },
        order: { id: WO, branch_id: BRANCH, customer_id: CUSTOMER, customer_name: 'P4 Customer' },
        dateAD: TODAY,
        installSerials: [],
        returnedSerials: [SERIAL_RETURN],
        swaps: [],
        actor: 'p4-tech@example.com',
      })
    );
    const eventId = staged.staged[0].id;
    const applied = await request('POST', `/api/assets/review-queue/${eventId}/apply`, {}, storeToken);
    assert.equal(applied.status, 200, JSON.stringify(applied.body));

    const serial = await serialRow(SERIAL_RETURN);
    assert.equal(serial.status, 'IN_STOCK');
    assert.equal(serial.locationKind, 'BRANCH');
    assert.equal(serial.customerId, null);

    const asset = await assetRow(ASSET_RETURN);
    assert.equal(asset.status, 'ACTIVE');
    assert.equal(asset.customerId, null);
    assert.equal(asset.employeeId, null);

    const coverage = await pool!.query(
      "SELECT is_current FROM warranty_coverages WHERE serial_number = $1 AND coverage_type = 'SELLER'",
      [SERIAL_RETURN]
    );
    assert.equal(coverage.rows[0]?.is_current, true, 'warranty follows the serial, not the site');
  });

  test('a capitalisation event needs finance, and a store approver is refused', async () => {
    const staged = await withTransaction(async (client) =>
      stageAssetLifecycleEvent(client, {
        eventType: 'CAPITALIZE',
        reviewKind: 'CAPITALIZATION',
        branchId: BRANCH,
        occurredOnAD: TODAY,
        source: 'WEB',
        sourceRef: 'P4-capitalize',
        idempotencyKey: 'P4-CAP-1',
        requestedBy: 'p4-store@example.com',
      })
    );
    const eventId = staged.event.id;
    const store = await request('POST', `/api/assets/review-queue/${eventId}/apply`, {}, storeToken);
    assert.equal(store.status, 403, JSON.stringify(store.body));
    assert.match(String(store.body.message), /finance/i);

    const finance = await request('POST', `/api/assets/review-queue/${eventId}/apply`, {}, financeToken);
    assert.notEqual(finance.status, 403, 'finance passes the grant check');
    assert.equal(finance.status, 409, 'the capitalisation apply path is not wired in Phase 4');
  });

  test('the queue is branch-scoped and needs the review grant', async () => {
    const other = await request('GET', '/api/assets/review-queue', undefined, otherBranchToken);
    assert.equal(other.status, 200);
    assert.equal(other.body.rows.length, 0, 'another branch sees none of this branch work');

    const auditor = await request('GET', '/api/assets/review-queue', undefined, auditorToken);
    assert.equal(auditor.status, 403);
  });
});
