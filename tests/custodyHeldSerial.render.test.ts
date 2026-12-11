/**
 * Held serials on the two custody screens.
 *
 * PROVES, by mounting the real components against the payload the real route
 * returns (`/api/employee-stock` with `device_serials`, pinned against a real
 * Express app and PostgreSQL in tests/serialGateHttp.test.ts), that:
 *   1. "My stock / Equipment held" shows the serial under a serial-tracked
 *      product and adds nothing to a quantity-only row;
 *   2. "Who holds what" shows the same serial and every row keeps its cell
 *      count, so two kinds of row stay aligned.
 *
 * The two holdings below are one serial-tracked product and one quantity-only
 * product in the exact JSON shape the repository sends: every row carries
 * `device_serials`, empty when the product has no serials.
 */
import { afterEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as h } from 'react';
import { mountTree } from './harness/mount';
import { EmployeeStockPanel } from '../client/src/features/inventory/EmployeeStockPanel';
import { EquipmentCustody } from '../client/src/features/inventory/EquipmentCustody';
import type { EmployeeStockHolding } from '../client/src/services/api';
import type { User } from '../client/src/types';

const MANAGER = {
  id: 'u-1',
  name: 'Branch Manager',
  email: 'manager@example.com',
  role: 'SUPER_ADMIN',
  branchId: 'br-1',
} as User;

const HOLDINGS: EmployeeStockHolding[] = [
  {
    employee_id: 'emp-1',
    employee_code: 'E-001',
    employee_name: 'Sita Rai',
    product_id: 'prod-onu',
    product_code: 'ONU-100',
    product_name: 'GPON ONU',
    branch_id: 'br-1',
    branch_name: 'Kathmandu',
    quantity: 2,
    updated_at: '2026-12-01T10:00:00.000Z',
    device_serials: ['ONU-0001', 'ONU-0002'],
  },
  {
    employee_id: 'emp-1',
    employee_code: 'E-001',
    employee_name: 'Sita Rai',
    product_id: 'prod-patch',
    product_code: 'PC-200',
    product_name: 'Patch cord',
    branch_id: 'br-1',
    branch_name: 'Kathmandu',
    quantity: 5,
    updated_at: '2026-12-02T10:00:00.000Z',
    device_serials: [],
  },
];

const json = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });

/** Answers every read the two screens make, and refuses anything else loudly. */
function stubApi(): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: any) => {
    const url = String(typeof input === 'string' ? input : input?.url ?? '');
    calls.push(url);
    if (url.includes('/api/employee-stock/movements')) return json([]);
    if (url.includes('/api/employee-stock/assets')) return json([]);
    if (url.includes('/api/employee-stock/employees')) return json([]);
    if (url.includes('/api/employee-stock/tieout')) return json({ rows: [], detectors: {} });
    if (url.includes('/api/employee-stock/departments')) return json([]);
    if (url.includes('/api/employee-stock')) return json(HOLDINGS);
    if (url.includes('/api/products')) return json([]);
    throw new Error(`unexpected request in this render test: ${url}`);
  }) as typeof fetch;
  return calls;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Flushes the loads the effects started (act() makes React commit them). */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** The holding row whose text names this product. */
function rowFor(container: HTMLElement, product: string): HTMLTableRowElement {
  const row = Array.from(container.querySelectorAll('tbody tr')).find((candidate) =>
    (candidate.textContent || '').includes(product)
  );
  assert.ok(row, `a row for ${product} is on screen`);
  return row as HTMLTableRowElement;
}

describe('held serials on the custody screens', () => {
  test('"My stock" names the serial of a serialised unit and leaves a quantity-only row unchanged', async () => {
    const calls = stubApi();
    const tree = mountTree(
      h(EmployeeStockPanel, { employeeId: 'emp-1', employeeName: 'Sita Rai', currentUser: MANAGER })
    );
    try {
      await settle();
      assert.ok(
        calls.some((url) => url.includes('/api/employee-stock?employeeId=emp-1')),
        'the panel read the holdings route'
      );

      const serialRow = rowFor(tree.container, 'GPON ONU');
      const serialCell = serialRow.cells[0];
      assert.match(serialCell.textContent || '', /ONU-0001, ONU-0002/, 'the held serials are on the row');
      assert.equal(serialCell.children.length, 3, 'product, product code and the serial line');

      const plainRow = rowFor(tree.container, 'Patch cord');
      const plainCell = plainRow.cells[0];
      assert.equal(plainCell.textContent, 'Patch cordPC-200', 'a quantity-only row shows only product and code');
      assert.equal(plainCell.children.length, 2, 'no serial line is added');
      assert.equal(plainRow.cells.length, 4, 'the row keeps its four cells');
    } finally {
      tree.unmount();
    }
  });

  test('"Who holds what" shows the same serial and keeps every row aligned', async () => {
    stubApi();
    const tree = mountTree(h(EquipmentCustody, { currentUser: MANAGER, products: [] }));
    try {
      await settle();

      const serialRow = rowFor(tree.container, 'GPON ONU');
      const serialCell = serialRow.cells[1];
      assert.match(serialCell.textContent || '', /ONU-0001, ONU-0002/, 'the held serials are on the row');
      assert.equal(serialCell.querySelectorAll('span').length, 2, 'product code and serial');

      const plainRow = rowFor(tree.container, 'Patch cord');
      const plainCell = plainRow.cells[1];
      assert.equal(plainCell.querySelectorAll('span').length, 1, 'only the product code, no serial line');
      assert.equal(plainCell.textContent, 'Patch cordPC-200');
      assert.equal(plainRow.cells.length, 6, 'the row keeps its six cells');
      assert.equal(serialRow.cells.length, 6, 'both kinds of row stay aligned');
    } finally {
      tree.unmount();
    }
  });
});
