/**
 * Unit tests for the inventory repo query builders (node:test).
 * Verifies SQL text and param ordering without a live database.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  TXN_INSERT_NOW_SQL,
  miscPulloutTxnParams,
  buildStockListQuery,
  STOCK_FIND_BY_ID_SQL,
  STOCK_UPSERT_LEVELS_SQL,
  stockUpsertLevelsParams,
  STOCK_UPSERT_REORDER_SQL,
  stockUpsertReorderParams,
  STOCK_RECONCILE_UPSERT_SQL,
  stockReconcileUpsertParams,
  TXN_INSERT_ON_CONFLICT_SQL,
  txnInsertOnConflictParams,
  DAMAGE_RECORD_ADJUSTMENT_SQL,
  damageAdjustmentParams,
  DAMAGE_RECORD_AUDIT_SHORTAGE_SQL,
  damageAuditShortageParams,
  DAMAGE_RECORD_CANCEL_SQL,
  STOCK_LOCK_FOR_UPDATE_SQL,
  stockLockForUpdateParams,
  buildAssetListQuery,
  ASSET_UPSERT_SQL,
  assetUpsertParams,
  ASSET_SET_ASSIGNMENT_SQL,
  buildStockOperationListQuery,
  buildStockOperationPagedQuery,
  buildStockOperationKeysetQuery,
  buildStockOperationCountQuery,
  buildStockOperationStatusCountQuery,
  STOCK_OPERATION_INSERT_SQL,
  stockOperationInsertParams,
  STOCK_DAMAGE_APPLY_SQL,
  STOCK_RELEASE_DAMAGED_SQL,
  STOCK_CONSUME_QOH_SQL,
  STOCK_REVERSE_DAMAGE_SQL,
  STOCK_OPERATION_CANCEL_SQL,
  STOCK_OPERATION_FIND_FOR_RECEIVE_SQL,
  STOCK_REVERSE_DAMAGE_BATCH_SQL,
  stockReverseDamageBatchParams,
  STOCK_RETURN_QOH_BATCH_SQL,
  stockReturnQohBatchParams,
  DAMAGE_RECORD_CANCEL_BATCH_SQL,
  damageRecordCancelBatchParams,
  buildTxnMultiRowInsertSql,
  flattenTxnParams,
  STOCK_OPERATION_SET_STATUS_SQL,
  PULLOUT_RECEIVE_STOCK_SQL,
  pulloutReceiveStockParams,
  buildCustomerDevicePageQuery,
  buildCustomerDeviceExportQuery,
  buildCustomerDeviceCountQuery,
  buildCustomerDeviceOverviewQuery,
  CDR_SEARCH_TEXT_SQL,
  CUSTOMER_DEVICE_EXPORT_MAX,
  CDR_DUPLICATE_CHECK_SQL,
  CDR_SERIAL_ROW_SQL,
  CDR_REDEPLOY_BY_SERIAL_SQL,
  cdrRedeployParams,
  CUSTOMER_FOR_CDR_INSERT_SQL,
  CDR_ASSIGNMENT_DAMAGED_RETURN_SQL,
  CDR_FIND_NARROW_SQL,
  CDR_UPDATE_STATUS_SQL,
  CDR_UPSERT_SQL,
  CDR_EXCHANGE_INSERT_SQL,
  customerDeviceInsertParams,
  CDR_ASSIGNMENT_STOCK_SQL,
  cdrAssignmentStockParams,
  CDR_ASSIGNMENT_STOCK_RETURN_SQL,
  cdrAssignmentReturnParams,
  CDR_CUSTOMER_COUNT_UPSERT_SQL,
  customerCountUpsertParams,
  buildSerialLookupSql,
  SERIAL_LOG_SELECT_PREFIX,
  buildSerialLogQuery,
  buildSerialLogCountQuery,
  buildSerialLogKeysetQuery,
  buildSerialLogStatusCountQuery,
  SERIAL_LOG_FIND_BY_DEVICE_SQL,
  SERIAL_LOG_UPDATE_SQL,
  serialLogUpdateParams,
  SERIAL_LOG_INSERT_SQL,
  serialLogInsertParams,
  SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL,
  SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL,
  SERIAL_LOG_PON_OWNER_SQL,
  SERIAL_LOG_MAC_OWNER_SQL,
  SERIAL_LOG_DELETE_BY_INVOICE_SERIALS_SQL,
  SERIAL_LOG_MOVED_BY_INVOICE_SERIALS_SQL,
} from '../server/src/models/inventory.repo';
import { MISC_PULLOUT_TXN_SQL } from '../server/src/models/misc.repo';
import type { TransactionLog } from '../client/src/types';

/** Max placeholder index used by a SQL string, e.g. $7 → 7. */
function maxPlaceholder(sql: string): number {
  const matches = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  return matches.length ? Math.max(...matches) : 0;
}

const baseTxn: TransactionLog = {
  id: 'txn-1',
  transactionNumber: 'TXN-12345',
  productId: 'p1',
  productSku: 'SKU-1',
  productName: 'ONU',
  branchId: 'WH001',
  changeType: 'DAMAGE',
  quantityBefore: 4,
  quantityChanged: -1,
  quantityAfter: 3,
  unitCost: 3500,
  referenceDocId: 'OP-1',
  timestampAD: '2026-09-22T00:00:00.000Z',
  timestampBS: '2083-04-22 BS',
};

describe('stock list / lookup', () => {
  test('buildStockListQuery orders by branch then product; filters concrete branches', () => {
    const { sql, params } = buildStockListQuery('BR02');
    assert.match(sql, / WHERE branch_id = \$1 ORDER BY branch_id, product_id$/);
    assert.deepEqual(params, ['BR02']);
    const all = buildStockListQuery('ALL');
    assert.ok(!all.sql.includes(' WHERE '));
    assert.deepEqual(all.params, []);
    assert.ok(all.sql.includes('"quantityOnHand"') && all.sql.includes('"lastUpdated"'));
  });

  test('STOCK_FIND_BY_ID_SQL reads the eight non-timestamp columns', () => {
    assert.match(STOCK_FIND_BY_ID_SQL, / FROM inventory_stock WHERE id = \$1$/);
    assert.ok(!STOCK_FIND_BY_ID_SQL.includes('last_updated'));
  });
});

describe('stock upserts', () => {
  const stk = {
    id: 'stk-wh001-p1', productId: 'p1', branchId: 'WH001',
    quantityOnHand: 3, damagedQty: 1, reservedQty: 0, incomingQty: 2, minReorderLevel: 5,
    averageCost: 6.5,
  };

  test('levels upsert stamps NOW() server-side and refreshes qty/damaged/reorder/cost', () => {
    assert.match(STOCK_UPSERT_LEVELS_SQL, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, NOW\(\)\)/);
    assert.match(STOCK_UPSERT_LEVELS_SQL, /quantity_on_hand = EXCLUDED\.quantity_on_hand/);
    assert.match(STOCK_UPSERT_LEVELS_SQL, /damaged_qty = EXCLUDED\.damaged_qty/);
    assert.match(STOCK_UPSERT_LEVELS_SQL, /min_reorder_level = EXCLUDED\.min_reorder_level/);
    assert.match(STOCK_UPSERT_LEVELS_SQL, /average_cost = EXCLUDED\.average_cost/);
    assert.equal(maxPlaceholder(STOCK_UPSERT_LEVELS_SQL), 9);
    assert.deepEqual(stockUpsertLevelsParams({ ...stk, minReorderLevel: undefined }), [
      'stk-wh001-p1', 'p1', 'WH001', 3, 1, 0, 2, 5, 6.5,
    ]);
  });

  test('reorder upsert only refreshes min_reorder_level on conflict', () => {
    assert.match(STOCK_UPSERT_REORDER_SQL, /ON CONFLICT \(id\) DO UPDATE SET min_reorder_level = \$8$/);
    assert.equal(maxPlaceholder(STOCK_UPSERT_REORDER_SQL), 8);
    assert.deepEqual(stockUpsertReorderParams(stk), [
      'stk-wh001-p1', 'p1', 'WH001', 3, 1, 0, 2, 5,
    ]);
  });

  test('reconcile upsert sets the absolute counted quantity and carries average cost on excess', () => {
    assert.match(STOCK_RECONCILE_UPSERT_SQL, /quantity_on_hand = EXCLUDED\.quantity_on_hand/);
    assert.match(STOCK_RECONCILE_UPSERT_SQL, /EXCLUDED\.quantity_on_hand > inventory_stock\.quantity_on_hand/);
    assert.match(STOCK_RECONCILE_UPSERT_SQL, /THEN EXCLUDED\.average_cost/);
    assert.equal(maxPlaceholder(STOCK_RECONCILE_UPSERT_SQL), 8);
    assert.deepEqual(stockReconcileUpsertParams(stk), [
      'stk-wh001-p1', 'p1', 'WH001', 3, 1, 0, 2, 6.5,
    ]);
  });
});

describe('transaction-log inserts', () => {
  test('NOW()-stamped insert is the misc.repo canonical text (single source)', () => {
    assert.equal(TXN_INSERT_NOW_SQL, MISC_PULLOUT_TXN_SQL);
    assert.equal(TXN_INSERT_NOW_SQL, miscPulloutTxnParams(baseTxn).length >= 13 ? TXN_INSERT_NOW_SQL : TXN_INSERT_NOW_SQL);
    assert.match(TXN_INSERT_NOW_SQL, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, \$11, \$12, NOW\(\), \$13\)/);
  });

  test('idempotent 14-bind insert binds timestamp_ad explicitly', () => {
    assert.equal(maxPlaceholder(TXN_INSERT_ON_CONFLICT_SQL), 14);
    // No conflict target: transaction_logs is partitioned by timestamp_ad (A7),
    // so the primary key is (id, timestamp_ad) and no unique index on id alone
    // exists. An unqualified DO NOTHING still suppresses the duplicate retry.
    assert.match(TXN_INSERT_ON_CONFLICT_SQL, /ON CONFLICT DO NOTHING$/);
    assert.deepEqual(txnInsertOnConflictParams(baseTxn), [
      'txn-1', 'TXN-12345', 'p1', 'SKU-1', 'ONU', 'WH001', 'DAMAGE',
      4, -1, 3, 3500, 'OP-1', '2026-09-22T00:00:00.000Z', '2083-04-22 BS',
    ]);
  });
});

describe('damage-record inserts (manual adjustment + audit shortage)', () => {
  test('adjustment insert defaults status IDENTIFIED and takes 13 binds', () => {
    assert.match(DAMAGE_RECORD_ADJUSTMENT_SQL, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, 'IDENTIFIED', 0, 'GL-5120 \(Loss on Inventory Scrap & Write-off\)', 0, \$11, \$12, FALSE, \$13\)/);
    assert.equal(maxPlaceholder(DAMAGE_RECORD_ADJUSTMENT_SQL), 13);
    assert.deepEqual(
      damageAdjustmentParams({
        id: 'dmr-1', damageReference: 'DMR-1', productId: 'p1', branchId: 'WH001',
        quantityDamaged: 2, unitCost: 10, totalCost: 20, damageDateAD: '2026-09-22',
        damageDateBS: '2083-04-22 BS', damageReason: 'OTHER', approvedBy: 'a', notes: 'n', createdBy: 'c',
      }),
      ['dmr-1', 'DMR-1', 'p1', 'WH001', 2, 10, 20, '2026-09-22', '2083-04-22 BS', 'OTHER', 'a', 'n', 'c']
    );
  });

  test('audit-shortage insert pins reason OTHER and takes 12 binds', () => {
    assert.match(DAMAGE_RECORD_AUDIT_SHORTAGE_SQL, /\$9, 'OTHER', 'IDENTIFIED', 0,/);
    assert.equal(maxPlaceholder(DAMAGE_RECORD_AUDIT_SHORTAGE_SQL), 12);
    assert.deepEqual(
      damageAuditShortageParams({
        id: 'dmr-a', damageReference: 'AUDIT-1', productId: 'p1', branchId: 'B',
        quantityDamaged: 1, unitCost: 5, totalCost: 5, damageDateAD: 'd', damageDateBS: 'bs',
        approvedBy: 'aud', notes: 'n', createdBy: 'c',
      }),
      ['dmr-a', 'AUDIT-1', 'p1', 'B', 1, 5, 5, 'd', 'bs', 'aud', 'n', 'c']
    );
  });

  test('reversal cancel updates both reference and id, skipping already-cancelled rows', () => {
    assert.match(DAMAGE_RECORD_CANCEL_SQL, /WHERE \(damage_reference = \$1 OR id = \$2\) AND status <> 'CANCELLED'/);
    assert.match(DAMAGE_RECORD_CANCEL_SQL, /notes = COALESCE\(notes, ''\) \|\| ' \| REVERSED \(' \|\| \$3 \|\| '\) by ' \|\| \$4/);
  });
});

describe('fixed assets', () => {
  test('buildAssetListQuery orders by created_at DESC and filters branches', () => {
    const { sql, params } = buildAssetListQuery('WH001');
    assert.match(sql, / FROM fixed_assets WHERE branch_id = \$1 ORDER BY created_at DESC$/);
    assert.deepEqual(params, ['WH001']);
    assert.ok(!buildAssetListQuery('ALL').sql.includes(' WHERE '));
  });

  test('upsert passes 40 binds and refreshes the documented columns on conflict', () => {
    assert.equal(maxPlaceholder(ASSET_UPSERT_SQL), 40);
    for (const col of ['tag_number', 'name', 'acquisition_cost', 'net_book_value', 'status', 'placed_in_service_date_ad', 'assigned_type', 'assigned_employee_id', 'assigned_work_order_id', 'assignment_date_ad']) {
      assert.ok(ASSET_UPSERT_SQL.includes(`${col} = EXCLUDED.${col}`), `missing conflict update for ${col}`);
    }
    // accumulated_depreciation is intentionally NOT refreshed on conflict.
    assert.ok(!ASSET_UPSERT_SQL.includes('accumulated_depreciation = EXCLUDED'));
    // One positional bind per column, and every employee/work-order bind
    // defaults to NULL — never `undefined` (which pg would send untyped).
    const params = assetUpsertParams({ id: 'a1', tagNumber: 'T-1', name: 'N', category: 'IT', branchId: 'WH001' });
    assert.equal(params.length, 40);
    assert.deepEqual(params.slice(0, 5), ['a1', 'T-1', 'N', 'IT', 'WH001']);
    assert.ok(params.slice(23).every((value) => value === null), 'assignment binds default to NULL');
  });

  test('assignment update persists status plus every assignment field, id-scoped', () => {
    assert.match(ASSET_SET_ASSIGNMENT_SQL, /^UPDATE fixed_assets SET/);
    for (const col of ['status', 'assigned_type', 'assigned_customer_id', 'assigned_customer_name', 'assigned_location_id', 'assigned_location_name', 'assigned_employee_id', 'assigned_employee_name', 'assigned_work_order_id', 'assignment_date_ad', 'assignment_date_bs', 'assignment_notes']) {
      assert.ok(ASSET_SET_ASSIGNMENT_SQL.includes(`${col} = `), `assignment SQL missing ${col}`);
    }
    // The employee columns are parameters now: a status PATCH that carries a
    // dispatch must persist it instead of erasing a live custody.
    assert.ok(ASSET_SET_ASSIGNMENT_SQL.includes('WHERE id = $13'));
    assert.ok(!/assigned_employee_id = NULL/.test(ASSET_SET_ASSIGNMENT_SQL));
  });
});

describe('stock operations', () => {
  test('list query also surfaces operations destined for the branch warehouse', () => {
    const { sql, params } = buildStockOperationListQuery('BR02');
    assert.match(sql, / WHERE branch_id = \$1 OR destination_warehouse_id = \$1 ORDER BY created_at DESC$/);
    assert.deepEqual(params, ['BR02']);
    assert.ok(!buildStockOperationListQuery('ALL').sql.includes(' WHERE '));
  });

  test('paged WHERE builder filters type, status (NULL=LOGGED), dates and searches items JSONB', () => {
    const { sql, params } = buildStockOperationPagedQuery({
      branchId: 'WH001',
      type: 'CONSUMABLE_ISSUE',
      status: 'LOGGED',
      query: 'splitter',
      dateFromAD: '2026-09-01',
      dateToAD: '2026-09-30',
    }, { page: 2, pageSize: 25 });
    assert.match(sql, /WHERE 1=1 AND \(branch_id = \$1 OR destination_warehouse_id = \$1\) AND type = \$2 AND COALESCE\(status, 'LOGGED'\) = \$3/);
    assert.match(sql, /AND search_text LIKE \$4/);
    assert.ok(!sql.includes('items::text'), 'the search must use the generated projection, not a per-column OR');
    assert.match(sql, /AND date_ad >= \$5::date AND date_ad <= \$6::date/);
    assert.match(sql, / ORDER BY created_at DESC LIMIT 25 OFFSET 25$/);
    assert.deepEqual(params, ['WH001', 'CONSUMABLE_ISSUE', 'LOGGED', '%splitter%', '2026-09-01', '2026-09-30']);
    const plain = buildStockOperationPagedQuery({});
    assert.match(plain.sql, /LIMIT 10000$/);
    const clamped = buildStockOperationPagedQuery({}, { page: 0, pageSize: 9999 });
    assert.match(clamped.sql, /LIMIT 500 OFFSET 0$/);
  });

  test('count and status-count queries reuse the same filter fragment', () => {
    const opts = { branchId: 'WH001', type: 'CONSUMABLE_ISSUE', status: 'CANCELLED' };
    const count = buildStockOperationCountQuery(opts);
    assert.match(count.sql, /^SELECT COUNT\(\*\)::int AS count FROM stock_operations WHERE 1=1 AND \(branch_id = \$1 OR destination_warehouse_id = \$1\) AND type = \$2 AND COALESCE\(status, 'LOGGED'\) = \$3$/);
    assert.deepEqual(count.params, ['WH001', 'CONSUMABLE_ISSUE', 'CANCELLED']);
    const statusCount = buildStockOperationStatusCountQuery(opts);
    assert.match(statusCount.sql, /FROM stock_operations WHERE 1=1 AND \(branch_id = \$1 OR destination_warehouse_id = \$1\) AND type = \$2 AND COALESCE\(status, 'LOGGED'\) = \$3 GROUP BY status$/);
    assert.deepEqual(statusCount.params, ['WH001', 'CONSUMABLE_ISSUE', 'CANCELLED']);

    // The consumables register's numbered footer reports "of N" as the sum of
    // these status counts, so the cursor page, the counts and the paged total
    // must filter ONE population — otherwise the footer promises rows the
    // cursor walk never reaches.
    const fullOpts = {
      branchId: 'WH001',
      type: 'CONSUMABLE_ISSUE',
      status: 'CANCELLED',
      query: '  tech  ',
      dateFromAD: '2026-09-01',
      dateToAD: '2026-09-30',
    };
    const keysetPage = buildStockOperationKeysetQuery(fullOpts, undefined, 20);
    const fullStatusCount = buildStockOperationStatusCountQuery(fullOpts);
    const fragment = fullStatusCount.sql.slice(
      fullStatusCount.sql.indexOf(' WHERE 1=1'),
      fullStatusCount.sql.indexOf(' GROUP BY status')
    );
    assert.ok(
      keysetPage.sql.includes(fragment),
      'the cursor page filters exactly the population its status counts were computed over'
    );
    assert.deepEqual(
      keysetPage.params,
      fullStatusCount.params,
      'the page and its status counts bind the same branch/type/status/search/date parameters'
    );
    const pagedTotal = buildStockOperationCountQuery(fullOpts);
    assert.equal(pagedTotal.sql.slice(pagedTotal.sql.indexOf(' WHERE 1=1')), fragment);
    assert.deepEqual(pagedTotal.params, fullStatusCount.params);
    // A cursor only appends its anchor after that shared fragment.
    const cursored = buildStockOperationKeysetQuery(fullOpts, ['2026-09-10T00:00:00Z', 'op-9'], 20);
    assert.ok(cursored.sql.includes(fragment + ' AND (created_at, id) <'));
  });

  test('insert takes 22 binds and upserts only status + items on conflict', () => {
    // 20 columns plus the person-directed issue's employee_id and custody_group_id.
    assert.equal(maxPlaceholder(STOCK_OPERATION_INSERT_SQL), 22);
    // SCALE-3: the table is partitioned by date_ad, so the conflict target must
    // carry the partition key. Same id + same date still updates in place; the
    // registry (not a unique column) is what keeps reference_number global.
    assert.match(
      STOCK_OPERATION_INSERT_SQL,
      /ON CONFLICT \(id, date_ad\) DO UPDATE SET\s*\n\s*status = EXCLUDED\.status,\s*\n\s*items = EXCLUDED\.items;/
    );
    const params = stockOperationInsertParams(
      { id: 'op-1', referenceNumber: 'DMG-1', branchName: 'HQ', destinationWarehouseId: 'WH001', destinationWarehouseName: 'HQ', dateAD: '2026-09-22', dateBS: '2083-04-22 BS', fiscalYear: '2083-84', status: 'LOGGED' },
      'DAMAGE', 500, '[]'
    );
    assert.equal(params[2], 'DAMAGE');
    assert.equal(params[4], null, 'employee_id sits beside the technician name');
    assert.equal(params[5], null, 'custody_group_id follows the employee');
    assert.equal(params[14], 500);
    assert.equal(params[21], '[]');
  });

  test('apply variants guard on availability and stamp last_updated', () => {
    for (const sql of [STOCK_DAMAGE_APPLY_SQL, STOCK_RELEASE_DAMAGED_SQL, STOCK_CONSUME_QOH_SQL, STOCK_REVERSE_DAMAGE_SQL]) {
      assert.match(sql, /AND (quantity_on_hand|damaged_qty) >= \$1;/);
      assert.match(sql, /last_updated = CURRENT_TIMESTAMP/);
      assert.equal(maxPlaceholder(sql), 3);
    }
    assert.match(STOCK_DAMAGE_APPLY_SQL, /quantity_on_hand = quantity_on_hand - \$1, damaged_qty = damaged_qty \+ \$1/);
    assert.match(STOCK_REVERSE_DAMAGE_SQL, /quantity_on_hand = quantity_on_hand \+ \$1, damaged_qty = damaged_qty - \$1/);
  });

  test('cancel stamps updated_by/updated_at; receive locks the row FOR UPDATE', () => {
    assert.match(STOCK_OPERATION_CANCEL_SQL, /SET status = 'CANCELLED', updated_by = \$1, updated_at = CURRENT_TIMESTAMP WHERE id = \$2;/);
    assert.match(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL, / WHERE id = \$1 FOR UPDATE$/);
    assert.ok(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL.includes('"destinationWarehouseId"'));
    assert.equal(STOCK_OPERATION_SET_STATUS_SQL, 'UPDATE stock_operations SET status = $1 WHERE id = $2');
  });

  test('receive upsert settles incoming units keyed on (product, branch) and reweights cost', () => {
    assert.match(PULLOUT_RECEIVE_STOCK_SQL, /ON CONFLICT \(product_id, branch_id\) DO UPDATE SET\s*\n\s*average_cost = CASE/);
    assert.match(PULLOUT_RECEIVE_STOCK_SQL, /quantity_on_hand = inventory_stock\.quantity_on_hand \+ \$4/);
    assert.equal(maxPlaceholder(PULLOUT_RECEIVE_STOCK_SQL), 5);
    assert.deepEqual(
      pulloutReceiveStockParams('WH001', { productId: 'p9', quantity: '2' }, 75),
      ['stk-wh001-p9', 'p9', 'WH001', 2, 75]
    );
    assert.equal(pulloutReceiveStockParams('WH001', { productId: 'p9' })[3], 1);
    assert.equal(pulloutReceiveStockParams('WH001', { productId: 'p9' })[4], 0);
  });
});

describe('customer devices (CPE)', () => {
  test('the search expression is the one the global trigram index covers', () => {
    for (const col of ['customer_code', 'customer_name', 'product_name', 'device_serial', 'pon_serial', 'mac_address', 'contact_phone']) {
      assert.ok(CDR_SEARCH_TEXT_SQL.includes(`COALESCE(${col}, '')`), `missing ${col}`);
    }
  });

  test('the register page is filtered, ordered and clamped', () => {
    const { sql, params } = buildCustomerDevicePageQuery(
      { branchScope: ['BR1', 'BR2'], query: 'onu', status: ['RENTAL', 'ACTIVE'], productName: 'ONU 2.4G' },
      2,
      25
    );
    assert.match(sql, / WHERE branch_id = ANY\(\$1\)/);
    assert.ok(sql.includes(`${CDR_SEARCH_TEXT_SQL} LIKE $2`));
    assert.match(sql, /AND status = ANY\(\$3\)/);
    assert.match(sql, /AND product_name = \$4/);
    assert.match(sql, / LIMIT 25 OFFSET 25$/);
    assert.deepEqual(params, [['BR1', 'BR2'], '%onu%', ['RENTAL', 'ACTIVE'], 'ONU 2.4G']);
  });

  test('unknown statuses and bad dates are dropped rather than injected', () => {
    const { sql, params } = buildCustomerDevicePageQuery({ status: "ACTIVE' OR 1=1 --", issuedFrom: 'not-a-date' }, 1, 15);
    // Inspect the WHERE, not the SELECT list (issued_date_ad is a column).
    const where = sql.slice(sql.indexOf(' WHERE '), sql.indexOf(' ORDER BY '));
    assert.ok(!where.includes('status ='));
    assert.ok(!where.includes('issued_date_ad'));
    assert.deepEqual(params, []);
  });

  test('an empty branchScope yields no rows instead of the national register', () => {
    const { sql } = buildCustomerDevicePageQuery({ branchScope: [] }, 1, 15);
    assert.match(sql, / WHERE FALSE/);
  });

  test('the expanded-customer read is an exact attribution, not a substring search', () => {
    const { sql, params } = buildCustomerDevicePageQuery({ branchId: 'BR1', customerId: 'CUS-1' }, 1, 15);
    assert.match(sql, /AND \(customer_code = \$2 OR customer_id = \$3\)/);
    assert.deepEqual(params, ['BR1', 'CUS-1', 'CUS-1']);

    const ignored = buildCustomerDevicePageQuery({ customerId: { evil: true } }, 1, 15);
    // The row query now carries a coverage subquery with its own WHERE, so the
    // assertion targets the filter itself: nothing was bound and no customer
    // predicate was added for a non-string id.
    assert.ok(!ignored.sql.includes('customer_code =') && !ignored.sql.includes('customer_id ='));
    assert.deepEqual(ignored.params, [], 'a non-string customerId must not reach the WHERE');
  });

  test('the overview groups counts by status under the search filters, not the status filter', () => {
    const { sql, params } = buildCustomerDeviceOverviewQuery({ branchId: 'BR1', query: 'x', status: 'RENTAL' });
    assert.match(sql, /GROUP BY status/);
    assert.ok(!sql.includes('status ='));
    assert.deepEqual(params, ['BR1', '%x%']);
  });

  test('the export is capped so truncation can be reported', () => {
    const { sql } = buildCustomerDeviceExportQuery({ branchId: 'BR1' });
    assert.ok(sql.includes(`LIMIT ${CUSTOMER_DEVICE_EXPORT_MAX + 1}`));
    assert.match(sql, / ORDER BY created_at DESC, id DESC/);
  });

  test('the page footer count uses the same WHERE as the rows', () => {
    const opts = { branchId: 'BR1', query: 'sh', status: 'RENTAL' };
    const page = buildCustomerDevicePageQuery(opts, 1, 15);
    const count = buildCustomerDeviceCountQuery(opts);
    assert.deepEqual(count.params, page.params);
    assert.match(count.sql, /SELECT COUNT\(\*\)::int AS count FROM customer_device_records/);
  });

  test('duplicate probe is case/trim-insensitive, covers normalized MAC, and excludes the record itself', () => {
    assert.match(CDR_DUPLICATE_CHECK_SQL, /WHERE id <> \$1 AND \(/);
    assert.match(CDR_DUPLICATE_CHECK_SQL, /UPPER\(TRIM\(device_serial\)\) = \$2/);
    assert.match(CDR_DUPLICATE_CHECK_SQL, /UPPER\(TRIM\(pon_serial\)\) = \$3/);
    // MAC conflict must be detected by the SAME canonical key as the unique
    // index's comparison (hex only), and an empty MAC must never match.
    assert.match(CDR_DUPLICATE_CHECK_SQL, /\$4 <> '' AND \(/);
    assert.match(CDR_DUPLICATE_CHECK_SQL, /UPPER\(TRIM\(COALESCE\(mac_address, ''\)\)\) = UPPER\(TRIM\(\$4\)\)/);
    assert.match(CDR_DUPLICATE_CHECK_SQL, /\$4 ~ '\^\[0-9A-F\]\{12\}\$' AND\s+regexp_replace\(UPPER\(COALESCE\(mac_address, ''\)\), '\[\^0-9A-F\]', '', 'g'\) = \$4/);
    assert.match(CDR_DUPLICATE_CHECK_SQL, /LIMIT 1$/);
  });

  test('narrow lookup omits contact/address columns; status update is narrow', () => {
    assert.match(CDR_FIND_NARROW_SQL, / FROM customer_device_records WHERE id = \$1$/);
    assert.ok(!CDR_FIND_NARROW_SQL.includes('contact_phone'));
    assert.equal(CDR_UPDATE_STATUS_SQL, 'UPDATE customer_device_records SET status = $1 WHERE id = $2');
  });

  test('shared insert builder fills 16 columns with documented defaults', () => {
    const rec = {
      id: 'cust-1', customerId: 'CUS-1', customerName: 'Ram', customerCode: 'CUS-1',
      branchId: 'BR01', productName: 'ONU', deviceSerial: 'SN1', status: 'RENTAL',
      issuedDateAD: '2026-09-22', issuedDateBS: '2083-04-22 BS',
    } as any;
    assert.deepEqual(customerDeviceInsertParams(rec), [
      'cust-1', 'CUS-1', 'Ram', 'CUS-1', '', '', 'BR01', 'ONU', 'SN1', 'SN1', null,
      'RENTAL', '2026-09-22', '2083-04-22 BS', null, '',
    ]);
    assert.equal(maxPlaceholder(CDR_UPSERT_SQL), 16);
    assert.equal(maxPlaceholder(CDR_EXCHANGE_INSERT_SQL), 16);
    assert.match(CDR_UPSERT_SQL, /ON CONFLICT \(id\) DO UPDATE SET\s*\n\s*status = EXCLUDED\.status,\s*\n\s*branch_id = EXCLUDED\.branch_id,\s*\n\s*notes = EXCLUDED\.notes;/);
    assert.ok(!CDR_EXCHANGE_INSERT_SQL.includes('ON CONFLICT'));
  });

  test('assignment stock update returns the new quantity and guards availability', () => {
    assert.match(CDR_ASSIGNMENT_STOCK_SQL, /quantity_on_hand >= \$4\s*\n\s*RETURNING quantity_on_hand/);
    assert.deepEqual(cdrAssignmentStockParams(1, 'p1', 'WH001', 1), [1, 'p1', 'WH001', 1]);
    assert.deepEqual(cdrAssignmentStockParams(-1, 'p1', 'WH001', 0), [-1, 'p1', 'WH001', 0]);
  });

  test('serial probe reads the row status case-insensitively — one row per serial decides insert vs re-activate', () => {
    // customer_device_records is unique per serial
    // (uq_customer_device_device_serial), so a deployment must know whether
    // this serial has no row yet (insert) or a closed one to re-activate.
    assert.match(CDR_SERIAL_ROW_SQL, /SELECT id, status FROM customer_device_records/);
    assert.match(CDR_SERIAL_ROW_SQL, /WHERE lower\(trim\(device_serial\)\) = lower\(trim\(\$1\)\)/);
    assert.equal(maxPlaceholder(CDR_SERIAL_ROW_SQL), 1);
    assert.match(CDR_SERIAL_ROW_SQL, /LIMIT 1$/);
  });

  test('re-deploy updates the serial-keyed row in place instead of inserting a duplicate', () => {
    // A plain INSERT for an already-registered serial violates the partial
    // unique index and rolls back the whole deployment transaction (stock
    // deduction + ledger row + serial flip). The re-activation keeps the row
    // id and refreshes every rented-device field.
    for (const col of ['customer_id = $2', 'customer_name = $3', 'status = $11', 'issued_date_ad = $12', 'notes = $15']) {
      assert.ok(CDR_REDEPLOY_BY_SERIAL_SQL.includes(col), `re-deploy SQL must set ${col}`);
    }
    assert.match(CDR_REDEPLOY_BY_SERIAL_SQL, /WHERE lower\(trim\(device_serial\)\) = lower\(trim\(\$1\)\)/);
    assert.match(CDR_REDEPLOY_BY_SERIAL_SQL, /updated_at = CURRENT_TIMESTAMP/);
    assert.match(CDR_REDEPLOY_BY_SERIAL_SQL, /RETURNING id, status$/);
    assert.equal(maxPlaceholder(CDR_REDEPLOY_BY_SERIAL_SQL), 15);
    // No id write: the register row keeps its identity (audit references).
    assert.ok(!/SET[\s\S]*?\bid = \$/.test(CDR_REDEPLOY_BY_SERIAL_SQL));
    assert.deepEqual(
      cdrRedeployParams({
        id: 'cdr-asset-1', customerId: 'CUS-1', customerName: 'Ram', customerCode: 'CUS-1',
        branchId: 'BR01', productName: 'ONU', deviceSerial: 'SN1', ponSerial: 'PON1',
        macAddress: 'AA:BB', status: 'RENTAL', issuedDateAD: '2026-10-13', issuedDateBS: '2083-06-27 BS',
        notes: '[RENTAL CPE ASSET - Tag: FA-1] redeployed',
      } as any),
      ['SN1', 'CUS-1', 'Ram', 'CUS-1', '', '', 'BR01', 'ONU', 'PON1', 'AA:BB', 'RENTAL', '2026-10-13', '2083-06-27 BS', null, '[RENTAL CPE ASSET - Tag: FA-1] redeployed']
    );
    // Serial is $1 (the match key) while the insert builder writes it at $9.
    assert.equal(customerDeviceInsertParams({ id: 'x', deviceSerial: 'SN1', ponSerial: 'PON1' } as any)[8], 'SN1');
  });

  test('deploy customer lookup accepts either the primary key or the customer code', () => {
    assert.match(CUSTOMER_FOR_CDR_INSERT_SQL, /SELECT customer_id, customer_name, contact_number, address/);
    assert.match(CUSTOMER_FOR_CDR_INSERT_SQL, /FROM customer_records WHERE id = \$1 OR customer_id = \$1 LIMIT 1/);
    assert.equal(maxPlaceholder(CUSTOMER_FOR_CDR_INSERT_SQL), 1);
  });

  test('damaged-return credit shares the release param shape and returns the damaged balance', () => {
    // Exchange → DAMAGE routes the old unit into the damaged pool instead of
    // quantity_on_hand, keeping the two buckets separate.
    assert.match(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, /INSERT INTO inventory_stock \(id, product_id, branch_id, damaged_qty\)/);
    assert.match(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, /damaged_qty = inventory_stock\.damaged_qty \+ \$1/);
    assert.match(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, /ON CONFLICT \(product_id, branch_id\) DO UPDATE SET/);
    assert.match(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, /RETURNING damaged_qty$/);
    assert.equal(maxPlaceholder(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL), 4);
    assert.ok(!CDR_ASSIGNMENT_DAMAGED_RETURN_SQL.includes('quantity_on_hand'));
    // The damaged pool carries no value, so it keeps the four-param shape.
    // The usable release adds the recorded issue cost as $5 so quantity and
    // value return together, and both still share $1/$2/$3/$4 ordering.
    assert.deepEqual(cdrAssignmentReturnParams(1, 'p1', 'WH001'), [1, 'p1', 'WH001', 'stk-wh001-p1', 0]);
    assert.deepEqual(cdrAssignmentReturnParams(1, 'p1', 'WH001', 120), [1, 'p1', 'WH001', 'stk-wh001-p1', 120]);
    assert.match(CDR_ASSIGNMENT_STOCK_RETURN_SQL, /VALUES \(\$4, \$2, \$3, \$1, \$5\)/);
    assert.match(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, /VALUES \(\$4, \$2, \$3, \$1\)/);
  });

  test('customer counter upserts GREATEST(0, count + delta) on customer_id conflict', () => {
    assert.match(CDR_CUSTOMER_COUNT_UPSERT_SQL, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, 'ACTIVE', \$8\)/);
    assert.match(CDR_CUSTOMER_COUNT_UPSERT_SQL, /ON CONFLICT \(customer_id\) DO UPDATE SET\s*\n\s*assigned_devices_count = GREATEST\(0, customer_records\.assigned_devices_count \+ \$8\);/);
    assert.deepEqual(
      customerCountUpsertParams({
        id: 'CUS-1', customerId: 'CUS-1', customerName: 'Ram', username: 'ram',
        contactPhone: '9800000000', branchId: 'WH001', installationAddress: 'Nepal', countDelta: 1,
      }),
      ['CUS-1', 'CUS-1', 'Ram', 'ram', '9800000000', 'WH001', 'Nepal', 1]
    );
  });
});

describe('serial lookup (three-statement resolution)', () => {
  test('builds three statements sharing one param list: register, assignments, assets', () => {
    const { params, serialLogSql, customerDeviceSql, fixedAssetSql } = buildSerialLookupSql('SN-1', []);
    assert.deepEqual(params, ['SN-1']);
    assert.match(serialLogSql, /FROM serial_log[\s\S]*LIMIT 1$/);
    assert.match(customerDeviceSql, /FROM customer_device_records[\s\S]*LIMIT 1$/);
    assert.match(fixedAssetSql, /FROM fixed_assets[\s\S]*WHERE lower\(trim\(tag_number\)\) = lower\(trim\(\$1\)\)\s*\n\s*LIMIT 1$/);
    for (const sql of [serialLogSql, customerDeviceSql]) {
      assert.match(sql, /lower\(trim\(device_serial\)\) = lower\(trim\(\$1\)\)[\s\S]*lower\(trim\(pon_serial\)\) = lower\(trim\(\$1\)\)[\s\S]*lower\(trim\(mac_address\)\) = lower\(trim\(\$1\)\)/);
    }
  });

  test('every lookup source selects the branch name for the conflict panel', () => {
    const { serialLogSql, customerDeviceSql, fixedAssetSql } = buildSerialLookupSql('SN-1', []);
    assert.match(serialLogSql, /\(SELECT b\.name FROM branches b WHERE b\.id = serial_log\.branch_id\) AS "branchName"/);
    assert.match(customerDeviceSql, /\(SELECT b\.name FROM branches b WHERE b\.id = customer_device_records\.branch_id\) AS "branchName"/);
    assert.match(fixedAssetSql, /\(SELECT b\.name FROM branches b WHERE b\.id = fixed_assets\.branch_id\) AS "branchName"/);
  });

  test('excluded values add lower(trim()) NOT-IN clauses from $2 onward', () => {
    const { params, serialLogSql, fixedAssetSql } = buildSerialLookupSql('SN-1', ['OLD-A', 'OLD-B']);
    assert.deepEqual(params, ['SN-1', 'OLD-A', 'OLD-B']);
    assert.match(serialLogSql, /AND NOT \(\s*lower\(trim\(device_serial\)\) IN \(lower\(trim\(\$2\)\), lower\(trim\(\$3\)\)\) OR\s*lower\(trim\(pon_serial\)\) IN \(lower\(trim\(\$2\)\), lower\(trim\(\$3\)\)\) OR\s*lower\(trim\(mac_address\)\) IN \(lower\(trim\(\$2\)\), lower\(trim\(\$3\)\)\)\)/);
    // Assets only carry tag_number, so the exclusion clause is tag-only.
    assert.match(fixedAssetSql, /AND NOT \(lower\(trim\(tag_number\)\) IN \(lower\(trim\(\$2\)\), lower\(trim\(\$3\)\)\)\)/);
    assert.ok(!fixedAssetSql.includes('pon_serial'));
  });
});

describe('serial log register', () => {
  test('rows select branchName and search matches the branch name or code', () => {
    assert.match(SERIAL_LOG_SELECT_PREFIX, /\(SELECT b\.name FROM branches b WHERE b\.id = serial_log\.branch_id\) AS "branchName"/);
    const { sql, params } = buildSerialLogQuery({ query: 'pokhara' });
    assert.match(sql, /EXISTS \(SELECT 1 FROM branches b WHERE b\.id = serial_log\.branch_id AND \(LOWER\(b\.name\) LIKE \$1 OR LOWER\(b\.code\) LIKE \$1\)\)/);
    assert.deepEqual(params, ['%pokhara%']);
  });

  test('branch scope emits an IN-list; global branch emits equality; status/query follow', () => {
    const { sql, params } = buildSerialLogQuery({
      branchScope: ['WH001', 'BR01'],
      status: 'DAMAGED',
      query: 'onu',
    });
    assert.match(sql, /WHERE 1=1 AND branch_id IN \(\$1, \$2\) AND status = \$3 AND \(LOWER\(device_serial\) LIKE \$4/);
    assert.match(sql, / ORDER BY created_at DESC LIMIT 10000$/);
    assert.deepEqual(params, ['WH001', 'BR01', 'DAMAGED', '%onu%']);
  });

  test('global admin branch filter lands at $1 with no scope list', () => {
    const { sql, params } = buildSerialLogQuery({ globalBranchId: 'WH001' });
    assert.match(sql, /WHERE 1=1 AND branch_id = \$1 ORDER BY created_at DESC LIMIT 10000$/);
    assert.deepEqual(params, ['WH001']);
  });

  test('ALL filters and non-string queries are ignored', () => {
    const { sql, params } = buildSerialLogQuery({ globalBranchId: 'ALL', status: 'ALL', query: 42 as unknown as string });
    assert.match(sql, /WHERE 1=1 ORDER BY created_at DESC LIMIT 10000$/);
    assert.deepEqual(params, []);
  });

  test('date bounds filter the latest-activity day inclusively; malformed dates are ignored', () => {
    const { sql, params } = buildSerialLogQuery({ dateFromAD: '2026-09-01', dateToAD: '2026-09-30' });
    assert.match(sql, /COALESCE\(updated_at::date, created_at::date\) >= \$1::date/);
    assert.match(sql, /COALESCE\(updated_at::date, created_at::date\) <= \$2::date/);
    assert.deepEqual(params, ['2026-09-01', '2026-09-30']);
    const bad = buildSerialLogQuery({ dateFromAD: '09/01/2026', dateToAD: 42 as unknown as string });
    assert.ok(!bad.sql.includes('::date'));
    assert.deepEqual(bad.params, []);
  });

  test('paging appends clamped LIMIT/OFFSET after the ORDER BY', () => {
    const { sql } = buildSerialLogQuery({ globalBranchId: 'ALL' }, { page: 3, pageSize: 20 });
    assert.match(sql, / ORDER BY created_at DESC LIMIT 20 OFFSET 40$/);
    const big = buildSerialLogQuery({}, { page: 0, pageSize: 9999 });
    assert.match(big.sql, /LIMIT 500 OFFSET 0$/);
    const plain = buildSerialLogQuery({});
    assert.match(plain.sql, /LIMIT 10000$/);
  });

  test('count and status-count queries reuse the same filter fragment', () => {
    const opts = { branchScope: ['WH001'], status: 'DAMAGED' };
    const count = buildSerialLogCountQuery(opts);
    assert.match(count.sql, /^SELECT COUNT\(\*\)::int AS count FROM serial_log WHERE 1=1 AND branch_id IN \(\$1\) AND status = \$2$/);
    assert.deepEqual(count.params, ['WH001', 'DAMAGED']);
    const statusCount = buildSerialLogStatusCountQuery(opts);
    assert.match(statusCount.sql, /^SELECT status, COUNT\(\*\)::int AS count FROM serial_log WHERE 1=1 AND branch_id IN \(\$1\) AND status = \$2 GROUP BY status$/);
    assert.deepEqual(statusCount.params, ['WH001', 'DAMAGED']);

    // The serial register's numbered footer reports "of N" as the sum of these
    // per-status counts, so the cursor page and its counts must filter ONE
    // population. If a filter were added to only one query the footer would
    // promise rows the cursor walk never reaches.
    const fullOpts = {
      branchScope: ['WH001'],
      status: 'DAMAGED',
      query: '  huawei  ',
      dateFromAD: '2026-09-01',
      dateToAD: '2026-09-30',
    };
    const keysetPage = buildSerialLogKeysetQuery(fullOpts, undefined, 20);
    const fullStatusCount = buildSerialLogStatusCountQuery(fullOpts);
    const fragment = fullStatusCount.sql.slice(
      fullStatusCount.sql.indexOf(' WHERE 1=1'),
      fullStatusCount.sql.indexOf(' GROUP BY status')
    );
    assert.ok(
      keysetPage.sql.includes(fragment),
      'the cursor page filters exactly the population its status counts were computed over'
    );
    assert.deepEqual(
      keysetPage.params,
      fullStatusCount.params,
      'the page and its status counts bind the same branch/status/search/date parameters'
    );
    // The paged total is the same fragment too, so the summed counts and
    // totalItems agree by construction rather than by coincidence.
    const pagedTotal = buildSerialLogCountQuery(fullOpts);
    assert.equal(pagedTotal.sql.slice(pagedTotal.sql.indexOf(' WHERE 1=1')), fragment);
    assert.deepEqual(pagedTotal.params, fullStatusCount.params);
    // A cursor only appends its anchor after that shared fragment, so paging
    // further never changes who is counted.
    const cursored = buildSerialLogKeysetQuery(fullOpts, ['2026-09-10T00:00:00Z', 's9'], 20);
    assert.ok(cursored.sql.includes(fragment + ' AND (created_at, id) <'));
  });

  test('upsert probe matches lower(trim(device_serial)) and carries the row status for the purchase decision', () => {
    assert.equal(
      SERIAL_LOG_FIND_BY_DEVICE_SQL,
      'SELECT id, status, history_json FROM serial_log WHERE lower(trim(device_serial)) = lower(trim($1))'
    );
  });

  // Slice 1 of the serial-register plan (docs/serial-register-audit.md): the
  // purchase invoice is the only writer of brand-new registers, so these are
  // the statements that keep a duplicate PON/MAC out and let a deleted bill
  // take its still-in-stock rows with it.
  test('PON and MAC owner probes exclude the serial being received', () => {
    assert.match(SERIAL_LOG_PON_OWNER_SQL, /lower\(trim\(COALESCE\(pon_serial, ''\)\)\) = lower\(trim\(\$1\)\)/);
    assert.match(SERIAL_LOG_PON_OWNER_SQL, /lower\(trim\(device_serial\)\) <> lower\(trim\(\$2\)\)/);
    assert.match(SERIAL_LOG_MAC_OWNER_SQL, /lower\(trim\(COALESCE\(mac_address, ''\)\)\) = lower\(trim\(\$1\)\)/);
    assert.match(SERIAL_LOG_MAC_OWNER_SQL, /lower\(trim\(device_serial\)\) <> lower\(trim\(\$2\)\)/);
  });

  test('purchase deletion keys on the bill\u2019s own serials, never on rewritten source_* columns', () => {
    // A sale/deploy rewrites source_type + source_id on the very row the bill
    // created, so provenance must come from the bill's serials instead.
    //
    // Matching is case/whitespace-insensitive on BOTH sides: an unnest + a
    // normalized element comparison, not `col = ANY($1)` — the latter compares
    // a lowercased column to a raw, still-uppercase array element and so never
    // matches the bill's real serials (caught by the live purchase test, which
    // the old shape-only assertion could not see).
    for (const sql of [SERIAL_LOG_DELETE_BY_INVOICE_SERIALS_SQL, SERIAL_LOG_MOVED_BY_INVOICE_SERIALS_SQL]) {
      assert.match(sql, /EXISTS \(SELECT 1 FROM unnest\(\$1::text\[\]\) AS inv\(serial\)/);
      assert.match(sql, /lower\(trim\(inv\.serial\)\) = lower\(trim\(serial_log\.device_serial\)\)/);
      assert.doesNotMatch(sql, /ANY\(\$1::text\[\]\)/, 'must normalize each array element, not the raw array');
      assert.doesNotMatch(sql, /source_type/);
    }
    assert.match(SERIAL_LOG_DELETE_BY_INVOICE_SERIALS_SQL, /WHERE status = 'IN_STOCK'/);
    assert.match(SERIAL_LOG_MOVED_BY_INVOICE_SERIALS_SQL, /WHERE status <> 'IN_STOCK'/);
    assert.match(SERIAL_LOG_MOVED_BY_INVOICE_SERIALS_SQL, /LIMIT 1/);
  });

  test('update COALESCEs optional columns and takes 13 binds with id last', () => {
    assert.match(SERIAL_LOG_UPDATE_SQL, /pon_serial = COALESCE\(\$1, pon_serial\)/);
    assert.match(SERIAL_LOG_UPDATE_SQL, /history_json = \$11, updated_at = \$12 WHERE id = \$13/);
    assert.deepEqual(
      serialLogUpdateParams({
        ponSerial: null, macAddress: 'AA', productId: null, productName: null,
        branchId: null, customerId: null, customerName: null, status: 'IN_STOCK',
        sourceType: 'PURCHASE', sourceId: null, historyJson: '[]', updatedAt: 'now', id: 'sl-1',
      }),
      [null, 'AA', null, null, null, null, null, 'IN_STOCK', 'PURCHASE', null, '[]', 'now', 'sl-1']
    );
  });

  test('insert writes 15 binds with is_demo pinned FALSE and a race-safe conflict clause', () => {
    assert.match(SERIAL_LOG_INSERT_SQL, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, \$11, \$12, \$13, \$14, \$15, FALSE\) ON CONFLICT DO NOTHING/);
    assert.deepEqual(
      serialLogInsertParams({
        id: 'sl-1', deviceSerial: 'SN', ponSerial: null, macAddress: null, productId: null,
        productName: null, branchId: null, customerId: null, customerName: null,
        status: 'IN_STOCK', sourceType: 'PURCHASE', sourceId: null, historyJson: '[]', timestamp: 'now',
      }),
      ['sl-1', 'SN', null, null, null, null, null, null, null, 'IN_STOCK', 'PURCHASE', null, '[]', 'now', 'now']
    );
  });

  test('deploy flip records the asset customer attribution ($6/$7) with COALESCE-safe binds', () => {
    // The asset created by deployFromStock carries assignedCustomerId/Name;
    // the flip must write them onto the register row so the Serial Log
    // Register and the Customer Device Serials page agree. COALESCE keeps
    // location/POP deployments (null customer) from wiping attribution.
    assert.match(SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL, /customer_id = COALESCE\(\$6, customer_id\)/);
    assert.match(SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL, /customer_name = COALESCE\(\$7, customer_name\)/);
    assert.match(SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL, /WHERE id = \$5/);
    assert.equal(maxPlaceholder(SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL), 7);
  });

  test('unassign flip clears the customer attribution it previously wrote', () => {
    // IN_STOCK clears attribution (same semantics as SERIAL_LOG_SYNC_ON_CDR_SQL
    // on IN_STOCK), so an unassigned unit never lingers as a customer device.
    assert.match(SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL, /status = 'IN_STOCK'/);
    assert.match(SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL, /customer_id = NULL, customer_name = NULL/);
    assert.match(SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL, /status IN \('POP_LOCATION_ASSIGNED', 'CUSTOMER_ASSIGNED'\)/);
  });
});

describe('batched reversal builders', () => {
  test('STOCK_REVERSE_DAMAGE_BATCH_SQL restores from damaged_qty via unnest and guards per row', () => {
    assert.match(STOCK_REVERSE_DAMAGE_BATCH_SQL, /unnest\(\$1::text\[\], \$2::numeric\[\], \$3::text\[\]\)/);
    assert.match(STOCK_REVERSE_DAMAGE_BATCH_SQL, /damaged_qty = s\.damaged_qty - d\.qty/);
    assert.match(STOCK_REVERSE_DAMAGE_BATCH_SQL, /s\.damaged_qty >= d\.qty/);
    assert.match(STOCK_REVERSE_DAMAGE_BATCH_SQL, /quantity_on_hand = s\.quantity_on_hand \+ d\.qty/);
  });

  test('stockReverseDamageBatchParams builds parallel arrays with branchId broadcast', () => {
    const params = stockReverseDamageBatchParams(
      [{ productId: 'p1', quantity: 2 }, { productId: 'p2', quantity: 5 }],
      'BR1'
    );
    assert.deepEqual(params, [['p1', 'p2'], [2, 5], ['BR1', 'BR1']]);
  });

  test('STOCK_RETURN_QOH_BATCH_SQL returns qty without touching damaged_qty', () => {
    assert.match(STOCK_RETURN_QOH_BATCH_SQL, /quantity_on_hand = s\.quantity_on_hand \+ d\.qty/);
    assert.doesNotMatch(STOCK_RETURN_QOH_BATCH_SQL, /damaged_qty/);
    // Same param shape as the damage batch
    assert.deepEqual(
      stockReturnQohBatchParams([{ productId: 'p9', quantity: 3 }], 'BR2'),
      [['p9'], [3], ['BR2']]
    );
  });

  test('DAMAGE_RECORD_CANCEL_BATCH_SQL cancels by reference OR id arrays and appends the reversal note', () => {
    assert.match(DAMAGE_RECORD_CANCEL_BATCH_SQL, /damage_reference = ANY\(\$1::text\[\]\) OR id = ANY\(\$2::text\[\]\)/);
    assert.match(DAMAGE_RECORD_CANCEL_BATCH_SQL, /status <> 'CANCELLED'/);
    assert.match(DAMAGE_RECORD_CANCEL_BATCH_SQL, /' \|\| \$3 \|\| '\) by ' \|\| \$4/);
    assert.deepEqual(
      damageRecordCancelBatchParams(['DMR-1', 'DMR-2'], ['dmr-op-1', 'dmr-op-2'], 'wrong qty', 'admin@example.com'),
      [['DMR-1', 'DMR-2'], ['dmr-op-1', 'dmr-op-2'], 'wrong qty', 'admin@example.com']
    );
  });

  test('buildTxnMultiRowInsertSql emits one values clause per row with sequential binds and ON CONFLICT', () => {
    const sql = buildTxnMultiRowInsertSql(3);
    assert.match(sql, /ON CONFLICT DO NOTHING/);
    assert.match(sql, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7, \$8, \$9, \$10, \$11, \$12, \$13, \$14\)/);
    // Last row ends at bind 14 * 3 = 42
    assert.match(sql, /\$29, \$30, \$31, \$32, \$33, \$34, \$35, \$36, \$37, \$38, \$39, \$40, \$41, \$42\)/);
    assert.equal(buildTxnMultiRowInsertSql(0), '');
  });

  test('flattenTxnParams flattens per-row param arrays in order', () => {
    const txn = {
      id: 't1', transactionNumber: 'TN', productId: 'p', productSku: 's', productName: 'n',
      branchId: 'b', changeType: 'CONSUMABLE_ISSUE', quantityBefore: 0, quantityChanged: 1,
      quantityAfter: 1, unitCost: 2, referenceDocId: 'ref', timestampAD: 'ad', timestampBS: 'bs',
    } as any;
    const flattened = flattenTxnParams([txnInsertOnConflictParams(txn), txnInsertOnConflictParams(txn)]);
    assert.equal(flattened.length, 28);
    assert.equal(flattened[0], 't1');
    assert.equal(flattened[14], 't1');
  });
});

describe('C3 stock row locking (mirror step 4)', () => {
  test('STOCK_LOCK_FOR_UPDATE_SQL is a SELECT … FOR UPDATE over unnest product/branch pairs', () => {
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /SELECT s\.product_id/);
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /FROM inventory_stock s/);
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /JOIN targets t ON t\.productId = s\.product_id AND t\.branchId = s\.branch_id/);
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /unnest\(\$1::text\[\], \$2::text\[\]\)/);
    // Row-level lock is the whole point of C3
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /FOR UPDATE/);
    // Deterministic acquisition order prevents deadlocks
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /ORDER BY s\.product_id/);
    // Returns the truth the re-verification needs
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /quantity_on_hand, s\.damaged_qty, s\.reserved_qty/);
    // Finding 6: the transfer legs read the dispatch value from the SAME locked
    // rows, so a batched lock replaces the per-line lock plus cost query.
    assert.match(STOCK_LOCK_FOR_UPDATE_SQL, /s\.average_cost::numeric AS average_cost/);
  });

  test('stockLockForUpdateParams deduplicates products and broadcasts the branch', () => {
    const params = stockLockForUpdateParams(
      [{ productId: 'p1' }, { productId: 'p2' }, { productId: 'p1' }] as Array<{ productId: string }>,
      'WH001'
    );
    assert.deepEqual(params, [['p1', 'p2'], ['WH001', 'WH001']]);
  });

  test('stockLockForUpdateParams filters empty product ids', () => {
    const params = stockLockForUpdateParams(
      [{ productId: 'p1' }, { productId: '' }, { productId: undefined }] as any,
      'BR9'
    );
    assert.deepEqual(params, [['p1'], ['BR9']]);
  });

  test('the transfer legs take their locks in one ordered statement, not per line', () => {
    // Finding 6: a per-line `FOR UPDATE` in ITEM order is what let two dispatches
    // carrying the same products in opposite orders deadlock. The guards pin the
    // replacement, so a later edit cannot quietly reintroduce the loop.
    for (const file of [
      'server/src/controllers/shipments.controller.ts',
      'server/src/controllers/misc.controller.ts',
    ]) {
      const source = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      assert.doesNotMatch(source, /SHIPMENT_STOCK_LOCK_SQL/, `${file} must not lock one line at a time`);
      assert.match(source, /lockStockForUpdate\(/, `${file} must use the batched, product_id-ordered lock`);
    }
  });
});
