import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildConsumablesExportRows, consumablesExportColumns } from '../client/src/utils/consumablesExport';

test('consumables CSV rows carry the resolved window and the status as the window end reads it', () => {
  const rows = buildConsumablesExportRows(
    [
      {
        id: 'c1',
        referenceNumber: 'CRP-001',
        dateAD: '2026-08-12',
        dateBS: '2083-04-27',
        branchId: 'BR1',
        technicianName: 'Tech A',
        workOrderRef: 'WO-9',
        items: [{}, {}] as any,
        totalValue: 450,
        status: 'CANCELLED',
        reason: 'Returned',
      } as any,
    ],
    'BS 2083-04 (2026-08-01 to 2026-08-31)'
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].window, 'BS 2083-04 (2026-08-01 to 2026-08-31)');
  assert.equal(rows[0].status, 'CANCELLED');
  assert.equal(rows[0].itemCount, 2);
  assert.equal(rows[0].technician, 'Tech A');
  assert.equal(rows[0].workOrder, 'WO-9');
  assert.equal(rows[0].reason, 'Returned');
});

test('consumables CSV columns include a Window column and default missing fields safely', () => {
  const columns = consumablesExportColumns();
  assert.ok(columns.some((col) => col.key === 'window' && col.label === 'Window'), 'the CSV must carry a Window column');
  assert.equal(columns[columns.length - 1].key, 'window');
  const [row] = buildConsumablesExportRows([{ referenceNumber: 'CRP-002', dateAD: '2026-08-12', dateBS: '2083-04-27', branchId: 'BR1' } as any]);
  assert.equal(row.status, 'LOGGED');
  assert.equal(row.technician, '');
  assert.equal(row.workOrder, '');
  assert.equal(row.itemCount, 0);
  assert.equal(row.window, '');
});
