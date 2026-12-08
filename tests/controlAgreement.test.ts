/**
 * R4 (docs/erp-invariant-review-2026-11-29.md) — one document of every kind on
 * one database, then the control-account invariant across all of them.
 *
 * The write path already refuses a control line that would disagree with its
 * subledger, and each module has its own tests. What none of them can say is
 * "after every posting type has run, every control account still equals its
 * party subledger" — a new path, or a path that writes the GL line and forgets
 * the subledger row, keeps each per-module suite green.
 *
 * This file posts, through the real HTTP routes against a throwaway database:
 *
 *   opening balance (AR with its customer party)   sales invoice
 *   customer receipt and its reversal              vendor bill
 *   vendor payment and its reversal                payroll run
 *   fixed-asset acquisition                        depreciation run
 *   fixed-asset disposal                           consumable issue
 *   stock adjustment
 *
 * then asks the shipped guard (`scripts/check_control_agreement.ts`, the same
 * SQL the Control Account Agreement report uses) for the answer company-wide
 * and per branch. The second case writes one extra subledger row and requires
 * the guard to fail, naming the account code, the branch and the delta — so a
 * green first case cannot come from a check that never looks.
 *
 * A throwaway database, not the shared one: the company-wide assertion is only
 * meaningful if no other suite's fixtures are posting into it concurrently.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { businessDateAD } from '../shared/businessDate';

dotenv.config();

const TEST_DB = 'inventory_r4_control_agreement_test';
const BR1 = 'r4-wh';
const BR2 = 'r4-br';
const CUSTOMER = 'r4-customer';
const PRODUCT = 'r4-prod';
const PRODUCT_NAME = 'R4 Router';
const ACQ = '2026-09-10';
const PERIOD = '2026-10';
const MONTH_END = '2026-10-31';
/** The AR account's opening balance, before any document moves it. */
const AR_OPENING = 1500;
/** One sale of 1 × 100 + 13% VAT. */
const SALE_TOTAL = 113;
/** One bill of 10 × 100 + 13% VAT, and a payment against it. */
const BILL_TOTAL = 1130;
const VENDOR_PAYMENT = 500;
/** Payroll: 5,000 gross less 500 TDS and 550 SSF. */
const PAYROLL_GROSS = 5000;
const PAYROLL_TDS = 500;
const PAYROLL_SSF = 550;

// A cheap reachability probe decides whether the suite runs at all; the
// throwaway database itself is created inside before().
let appDbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    appDbReachable = true;
  } catch {
    appDbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !appDbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const ADMIN = {
  id: 'r4-admin',
  email: 'r4-admin@example.com',
  name: 'R4 Admin',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as any;

/** Every AD date from `from` to `to`, inclusive. */
function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

describe('control-account agreement across every posting path (throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let db: { adminPool: pg.Pool; pool: pg.Pool; url: string } | null = null;
  let pool: pg.Pool | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let token = '';
  let checks!: typeof import('../scripts/check_control_agreement');
  let accounts: Record<string, string> = {};
  let mirrorStock: () => Promise<void> = async () => undefined;

  async function request(method: 'GET' | 'POST' | 'PATCH', pathName: string, body?: unknown) {
    const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        authorization: `Bearer ${token}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* a non-JSON body is itself a finding */
    }
    return { status: res.status, json };
  }

  const get = (pathName: string) => request('GET', pathName);
  const post = (pathName: string, body: unknown) => request('POST', pathName, body);
  const patch = (pathName: string, body: unknown) => request('PATCH', pathName, body);

  function invoiceLine(overrides: Record<string, unknown> = {}) {
    return {
      productId: PRODUCT,
      productName: PRODUCT_NAME,
      sku: 'R4-SKU',
      unit: 'Pcs',
      quantity: 1,
      unitPrice: 100,
      discount: 0,
      taxRate: 13,
      isTaxExempt: false,
      ...overrides,
    };
  }

  function employeeBody() {
    return {
      employeeCode: 'R4-001',
      name: 'R4 Payroll Employee',
      branchId: BR1,
      department: 'Field Operations',
      designation: 'Technician',
      panNumber: 'PAN-R4-001',
      ssfNumber: 'SSF-R4-001',
      employmentType: 'Non-PB',
      joiningDateAD: '2026-09-01',
      dateOfBirthAD: '1995-01-15',
      workStation: 'R4 Station',
      personalContact: '9800000001',
      monthlySalary: 5000,
      ssfEligible: false,
    };
  }

  /** The one scope/account pair this assertion is about, named on failure. */
  function rowAt(
    report: import('../scripts/check_control_agreement').ControlAgreementReport,
    branchId: string | null,
    code: string
  ) {
    const scope = report.scopes.find((entry) => entry.branchId === branchId);
    assert.ok(scope, `the report must include ${branchId === null ? 'the company-wide scope' : `branch ${branchId}`}`);
    const row = scope!.rows.find((entry) => entry.code === code);
    assert.ok(row, `scope ${branchId === null ? 'company' : branchId} must include control account ${code}`);
    return row!;
  }

  before(async () => {
    if (!testDatabaseConnectionString()) return;
    const today = businessDateAD();

    // Everything below reads DATABASE_URL at module load (db.ts builds its pool
    // there), so the throwaway database has to exist before the server modules
    // are imported.
    const { createThrowawayDatabase } = await import('./fixtures/throwawayDatabase');
    db = await createThrowawayDatabase(testDatabaseConnectionString(), TEST_DB);
    pointDatabaseAt(db!.url);
    pool = db!.pool;

    const { ensureReferenceData, ensureBsDayRecords } = await import('./fixtures/referenceData');
    // The opening balance posts in the earliest open period — the first month
    // of an open fiscal year — and the fixed-asset paths date themselves in
    // September and October, so seed the bundled calendar over the whole span
    // rather than only the business day's month (which ensureReferenceData
    // covers).
    await ensureReferenceData(pool, today);
    await ensureBsDayRecords(pool, datesBetween('2025-07-01', today));

    await pool.query(
      `INSERT INTO branches (id, code, name, location) VALUES
         ($1, 'R4WH', 'R4 Warehouse Branch', 'Test'),
         ($2, 'R4BR', 'R4 Second Branch', 'Test')`,
      [BR1, BR2]
    );
    await pool.query(
      `INSERT INTO customer_records (id, customer_id, customer_name, contact_number, branch_id, status)
       VALUES ($1, $1, 'R4 Customer', '9800000000', $2, 'ACTIVE')`,
      [CUSTOMER, BR1]
    );
    await pool.query(
      `INSERT INTO products
        (id, name, sku, category, product_group, unit, cost_price, selling_price,
         requires_serial_tracking, tracking_type)
       VALUES ($1, $2, 'R4-SKU', 'Equipment', 'Product Item', 'Pcs', 90, 150, FALSE, 'QUANTITY_ONLY')`,
      [PRODUCT, PRODUCT_NAME]
    );
    await pool.query(
      `INSERT INTO inventory_stock (id, product_id, branch_id, quantity_on_hand, average_cost, min_reorder_level)
       VALUES ('r4-stock-wh', $1, $2, 10, 90, 1), ('r4-stock-br', $1, $3, 10, 90, 1)`,
      [PRODUCT, BR1, BR2]
    );

    const { createApp, registerAllRoutes } = await import('../server/src/app');
    const { issueAuthToken } = await import('../server/src/middleware/auth');
    const { setBranches, setInventoryStock, setPermissionMatrix, setProducts } = await import(
      '../server/src/state/runtimeState'
    );
    const { realPoolInstance } = await import('../server/db');
    realPoolInstance?.on?.('error', () => undefined);
    const { DEFAULT_PERMISSIONS_MATRIX } = await import('../client/src/utils/permissionMatrixData');
    checks = await import('../scripts/check_control_agreement');

    const branchRows = [
      { id: BR1, code: 'R4WH', name: 'R4 Warehouse Branch', location: 'Test', active: true },
      { id: BR2, code: 'R4BR', name: 'R4 Second Branch', location: 'Test', active: true },
      { id: 'WH001', code: 'WH001', name: 'Branch 1 (Head Office)', location: 'Example Location 1', active: true },
    ];
    setBranches(branchRows as any);
    setProducts([
      {
        id: PRODUCT,
        name: PRODUCT_NAME,
        sku: 'R4-SKU',
        category: 'Equipment',
        productGroup: 'Product Item',
        unit: 'Pcs',
        costPrice: 90,
        sellingPrice: 150,
        requiresSerialTracking: false,
        trackingType: 'QUANTITY_ONLY',
      } as any,
    ]);
    // Stock operations re-read the live mirror for their availability pre-flight,
    // so it has to follow the rows the database holds after every movement.
    mirrorStock = async () => {
      const { rows } = await pool!.query(
        `SELECT id, product_id, branch_id, quantity_on_hand, damaged_qty, reserved_qty, min_reorder_level
           FROM inventory_stock WHERE product_id = $1`,
        [PRODUCT]
      );
      setInventoryStock(
        rows.map((row) => ({
          id: String(row.id),
          productId: String(row.product_id),
          branchId: String(row.branch_id),
          quantityOnHand: Number(row.quantity_on_hand),
          damagedQty: Number(row.damaged_qty || 0),
          reservedQty: Number(row.reserved_qty || 0),
          incomingQty: 0,
          minReorderLevel: Number(row.min_reorder_level || 0),
          lastUpdated: new Date().toISOString(),
        })) as any
      );
    };
    await mirrorStock();

    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));
    token = issueAuthToken(ADMIN);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    closeServer = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });

    const defaults = await get('/api/accounting/posting-defaults');
    assert.equal(defaults.status, 200, JSON.stringify(defaults.json));
    for (const [role, value] of Object.entries(defaults.json.defaults || {})) {
      accounts[role] = String((value as any).accountId);
    }
    for (const role of ['CASH', 'AR_CONTROL', 'AP_CONTROL', 'RETAINED_EARNINGS']) {
      assert.ok(accounts[role], `the default chart must expose ${role}`);
    }
  });

  after(async () => {
    if (closeServer) await closeServer();
    if (testDatabaseConnectionString()) {
      const { setPermissionMatrix } = await import('../server/src/state/runtimeState');
      setPermissionMatrix({});
    }
    if (pool) await pool.end().catch(() => undefined);
    if (testDatabaseConnectionString()) {
      const { realPoolInstance } = await import('../server/db');
      if (realPoolInstance) await realPoolInstance.end().catch(() => undefined);
    }
    if (db) {
      const { dropThrowawayDatabase } = await import('./fixtures/throwawayDatabase');
      await dropThrowawayDatabase(db!.adminPool, TEST_DB);
    }
  });

  test('every posting path leaves each control account equal to its party subledger', async () => {
    const today = businessDateAD();

    // 1. Opening balance: brings the branch onto the books with an AR line that
    //    names its customer, so the control account starts out tied by the same
    //    rule the rest of this test checks.
    const opening = await post('/api/accounting/opening-balances', {
      branchId: BR1,
      lines: [
        { accountId: accounts.CASH, debit: 1000, credit: 0, memo: 'R4 opening cash' },
        {
          accountId: accounts.AR_CONTROL,
          debit: AR_OPENING,
          credit: 0,
          subledgerType: 'CUSTOMER',
          partyId: CUSTOMER,
          partyName: 'R4 Customer',
          memo: 'R4 opening receivable',
        },
        { accountId: accounts.RETAINED_EARNINGS, debit: 0, credit: 1000 + AR_OPENING, memo: 'R4 opening equity' },
      ],
    });
    assert.equal(opening.status, 201, JSON.stringify(opening.json));

    const employee = await post('/api/employees', employeeBody());
    assert.equal(employee.status, 201, JSON.stringify(employee.json));

    // 2. Sales invoice → AR, revenue, output VAT and the stock relief.
    const sale = await post('/api/sales-invoices', {
      id: 'r4-si-1',
      branchId: BR1,
      invoiceDateAD: today,
      customerId: CUSTOMER,
      customerName: 'R4 Customer',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      amountPaid: 0,
      items: [invoiceLine()],
    });
    assert.equal(sale.status, 201, JSON.stringify(sale.json));
    assert.equal(sale.json.grandTotal, SALE_TOTAL);

    // 3. Customer receipt settles it, then its reversal puts the receivable back.
    const receipt = await post('/api/customer-payments', {
      invoiceId: 'r4-si-1',
      customerId: CUSTOMER,
      customerName: 'R4 Customer',
      branchId: BR1,
      paymentDateAD: today,
      amount: SALE_TOTAL,
      paymentMethod: 'CASH',
      notes: 'R4 receipt',
    });
    assert.equal(receipt.status, 201, JSON.stringify(receipt.json));
    const receiptReversal = await post(`/api/customer-payments/${encodeURIComponent(receipt.json.id)}/reverse`, {
      reason: 'R4 receipt reversal',
    });
    assert.equal(receiptReversal.status, 200, JSON.stringify(receiptReversal.json));

    // 4. Vendor bill in the second branch → AP and inventory, then a payment
    //    and its reversal. Both branches carry AR/AP at different figures, so
    //    the per-branch assertion below cannot pass by symmetry.
    const bill = await post('/api/purchase-invoices', {
      id: 'r4-pi-1',
      invoiceNumber: 'PI-2083-R4-PI-1',
      branchId: BR2,
      invoiceDateAD: today,
      supplierName: 'R4 Supplier',
      paymentMethod: 'CREDIT',
      paymentStatus: 'UNPAID',
      items: [invoiceLine({ quantity: 10 })],
    });
    assert.equal(bill.status, 201, JSON.stringify(bill.json));
    assert.equal(bill.json.grandTotal, BILL_TOTAL);

    const vendorPayment = await post('/api/vendor-payments', {
      invoiceId: 'r4-pi-1',
      branchId: BR2,
      supplierName: 'R4 Supplier',
      paymentDateAD: today,
      amount: VENDOR_PAYMENT,
      paymentMethod: 'CASH',
      notes: 'R4 vendor payment',
    });
    assert.equal(vendorPayment.status, 201, JSON.stringify(vendorPayment.json));
    const vendorReversal = await post(`/api/vendor-payments/${encodeURIComponent(vendorPayment.json.id)}/reverse`, {
      reason: 'R4 vendor payment reversal',
    });
    assert.equal(vendorReversal.status, 200, JSON.stringify(vendorReversal.json));

    // 5. Payroll run → salary payable, TDS and SSF, each with its employee party.
    const payroll = await post('/api/payroll-runs', {
      branchId: BR1,
      periodKey: today.slice(0, 7),
      runDateAD: today,
      lines: [
        {
          employeeId: employee.json.id,
          gross: PAYROLL_GROSS,
          tds: PAYROLL_TDS,
          ssf: PAYROLL_SSF,
          advance: 0,
          loan: 0,
        },
      ],
    });
    assert.equal(payroll.status, 201, JSON.stringify(payroll.json));

    // 6. Fixed asset: acquire, depreciate, dispose.
    const asset = await post('/api/assets', {
      id: 'r4-fa-1',
      tagNumber: 'R4-FA-1',
      name: 'R4 Depreciation Fixture',
      category: 'IT Equipment',
      branchId: BR1,
      acquisitionDateAD: ACQ,
      acquisitionCost: 1200,
      depreciationMethod: 'STRAIGHT_LINE',
      depreciationRatePercent: 12,
    });
    assert.equal(asset.status, 201, JSON.stringify(asset.json));

    const depreciation = await post('/api/fixed-assets/depreciation', { branchId: BR1, periodKey: PERIOD });
    assert.equal(depreciation.status, 201, JSON.stringify(depreciation.json));

    const disposed = await patch('/api/assets/r4-fa-1/status', {
      status: 'DISPOSED',
      disposalDateAD: MONTH_END,
      disposalProceeds: 1170,
      disposalPaymentMethod: 'CASH',
    });
    assert.equal(disposed.status, 200, JSON.stringify(disposed.json));

    // 7. Stock movements: an adjustment and a consumable issue into custody.
    const adjustment = await post('/api/stock-operations', {
      id: 'r4-stock-adjust',
      referenceNumber: 'R4-ADJ-1',
      type: 'MANUAL_ADJUSTMENT',
      branchId: BR1,
      dateAD: today,
      destinationWarehouseId: 'WH001',
      items: [{ productId: PRODUCT, productName: PRODUCT_NAME, quantity: 2 }],
    });
    assert.equal(adjustment.status, 201, JSON.stringify(adjustment.json));
    await mirrorStock();

    const consumable = await post('/api/stock-operations', {
      id: 'r4-consumable',
      referenceNumber: 'R4-CON-1',
      type: 'CONSUMABLE_ISSUE',
      branchId: BR1,
      dateAD: today,
      destinationWarehouseId: 'WH001',
      employeeId: employee.json.id,
      items: [{ productId: PRODUCT, productName: PRODUCT_NAME, quantity: 1 }],
    });
    assert.equal(consumable.status, 201, JSON.stringify(consumable.json));
    await mirrorStock();

    // The reversal pair must net to nothing: a contra journal without its
    // contra subledger row would leave the control account short.
    const reversed = await pool!.query(
      `SELECT COALESCE(sum(l.debit), 0)::numeric AS debit, COALESCE(sum(l.credit), 0)::numeric AS credit
         FROM gl_journal_lines l
         JOIN gl_journals j ON j.id = l.journal_id
        WHERE j.source_id = $1`,
      [receipt.json.id]
    );
    assert.equal(Number(reversed.rows[0].debit), Number(reversed.rows[0].credit));

    // The invariant, company-wide and per branch, through the shipped check.
    const report = await checks.controlAgreementReport(pool!);
    assert.equal(report.checkedAccounts, 10, 'the default chart has ten control accounts');
    assert.deepEqual(
      report.mismatches.map((row) => `${row.branchId ?? 'company'} ${row.code} ${row.difference}`),
      [],
      'every control account must equal its party subledger'
    );
    assert.equal(checks.controlAgreementExitCode(report), 0);

    // Non-zero expectations: the check would also pass on a database where
    // every path silently posted nothing.
    const ar = rowAt(report, null, '2110');
    assert.equal(ar.glBalance, AR_OPENING + SALE_TOTAL, 'opening plus the sale, with the receipt reversed away');
    assert.equal(ar.subledgerBalance, AR_OPENING + SALE_TOTAL);
    assert.equal(report.scopes.find((scope) => scope.branchId === BR1)!.rows.find((row) => row.code === '2110')!.glBalance,
      AR_OPENING + SALE_TOTAL);
    assert.equal(rowAt(report, BR2, '2110').glBalance, 0, 'branch 2 never touched receivables');
    assert.equal(rowAt(report, BR2, '5010').glBalance, -BILL_TOTAL, 'the bill, with the payment reversed away');
    assert.equal(rowAt(report, BR1, '5010').glBalance, 0, 'branch 1 never touched payables');
    assert.equal(rowAt(report, null, '5270').glBalance, -(PAYROLL_GROSS - PAYROLL_TDS - PAYROLL_SSF));
    assert.equal(rowAt(report, null, '5220').glBalance, -PAYROLL_TDS);
    assert.equal(rowAt(report, null, '5250').glBalance, -PAYROLL_SSF);
    for (const code of ['2140', '4010', '9000', '9010', '9020']) {
      assert.equal(rowAt(report, null, code).glBalance, 0, `control account ${code} must be untouched`);
    }

    // The ledger itself is balanced, company-wide and per branch.
    const totals = await pool!.query(
      `SELECT branch_id AS "branchId",
              COALESCE(sum(debit), 0)::numeric AS debit,
              COALESCE(sum(credit), 0)::numeric AS credit
         FROM gl_journal_lines
        GROUP BY branch_id`
    );
    assert.equal(totals.rows.length, 2, 'every journal landed in one of the two test branches');
    for (const row of totals.rows) {
      assert.equal(
        Number(row.debit),
        Number(row.credit),
        `branch ${row.branchId} must have equal total debits and credits`
      );
    }
  });

  test('the guard names a drifted control account and branch instead of passing', async () => {
    const account = await pool!.query('SELECT id, code FROM gl_accounts WHERE id = $1', [accounts.AR_CONTROL]);
    const code = String(account.rows[0].code);

    // One subledger row the GL never saw: exactly the drift a posting path that
    // writes the journal and forgets the party entry would leave behind.
    await pool!.query(
      `INSERT INTO gl_subledger_entries (
         id, journal_id, journal_line_id, account_id, subledger_id, subledger_type,
         party_id, party_name, branch_id, entry_date_ad, entry_date_bs, debit, credit
       )
       SELECT 'r4-drift-1', journal_id, journal_line_id, account_id, subledger_id, subledger_type,
              'r4-drift-party', 'R4 Drift Party', branch_id, entry_date_ad, entry_date_bs, 0, 25
         FROM gl_subledger_entries
        WHERE account_id = $1 AND branch_id = $2
        LIMIT 1`,
      [accounts.AR_CONTROL, BR1]
    );

    const report = await checks.controlAgreementReport(pool!);
    assert.equal(checks.controlAgreementExitCode(report), 1, 'drift must fail the check');

    const drifts = report.mismatches.filter((row) => row.code === code);
    assert.equal(drifts.length, 2, 'the company-wide sum and the branch that drifted are both named');
    assert.deepEqual(
      drifts.map((row) => row.branchId).sort((a, b) => String(a).localeCompare(String(b))),
      [BR1, null].sort((a, b) => String(a).localeCompare(String(b)))
    );
    for (const drift of drifts) {
      assert.equal(drift.difference, 25, 'the GL is 25 ahead of the subledger');
    }

    const message = checks.formatControlAgreementReport(report);
    assert.match(message, new RegExp(`control account ${code}`));
    assert.match(message, new RegExp(`branch ${BR1}`));
    assert.match(message, /delta 25\.00/);
  });
});
