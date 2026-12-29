/**
 * My Stock — the employee's own custody panel.
 *
 * The screen must send both direct Issue and direct Return through the shared
 * employee-stock routes so the server records them in the custody log, branch
 * stock and Stock Movement Ledger together. The issue and return paths are the
 * same ones Equipment Custody uses; this test pins the self-service screen's
 * side of that contract.
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { mountTree } from './harness/mount';
import { MyStock } from '../client/src/features/hr/MyStock';
import { api } from '../client/src/services/api';

const user = {
  id: 'my-stock-user',
  email: 'my-stock@example.com',
  name: 'My Stock Holder',
  role: 'BRANCH_MANAGER',
  branchId: 'b1',
} as any;

const PRODUCTS = [
  {
    id: 'p1',
    sku: 'SKU-1',
    name: 'Fiber router',
    category: 'Devices',
    productGroup: 'Product Item',
    trackingType: 'QUANTITY_ONLY',
    requiresSerialTracking: false,
    costPrice: 50,
  },
];

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const chooseValue = (root: HTMLElement, elementId: string, value: string) => {
  const select = root.querySelector(`#${elementId}`) as HTMLSelectElement | null;
  assert.ok(select, `expected the #${elementId} select`);
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!;
    setter.call(select, value);
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
};

const clickButton = (root: HTMLElement, text: string) => {
  const button = [...root.querySelectorAll('button')].find((el) => el.textContent?.trim() === text);
  assert.ok(button, `expected a "${text}" button`);
  act(() => {
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  });
};

describe('My Stock screen', () => {
  let mounted: ReturnType<typeof mountTree> | null = null;
  const real = {
    profile: api.getMyHrProfile,
    holdings: api.getEmployeeStockHoldings,
    movements: api.getEmployeeStockMovements,
    assets: api.getEmployeeStockAssets,
    products: api.getProducts,
    record: api.recordEmployeeStockMovement,
  };

  beforeEach(() => {
    api.getMyHrProfile = (async () => ({ id: 'e1', name: 'Self Holder' })) as any;
    api.getEmployeeStockHoldings = (async () => [
      {
        employee_id: 'e1',
        employee_code: 'EMP-1',
        employee_name: 'Self Holder',
        product_id: 'p1',
        product_code: 'SKU-1',
        product_name: 'Fiber router',
        branch_id: 'b1',
        branch_name: 'Kathmandu',
        quantity: 2,
        updated_at: '2026-12-01T10:00:00.000Z',
        device_serials: [],
      },
    ]) as any;
    api.getEmployeeStockMovements = (async () => []) as any;
    api.getEmployeeStockAssets = (async () => []) as any;
    api.getProducts = (async () => PRODUCTS) as any;
    api.recordEmployeeStockMovement = (async () => ({ id: 'm1', quantity: 1, product_name: 'Fiber router' })) as any;
  });

  afterEach(() => {
    mounted?.unmount();
    mounted = null;
    api.getMyHrProfile = real.profile;
    api.getEmployeeStockHoldings = real.holdings;
    api.getEmployeeStockMovements = real.movements;
    api.getEmployeeStockAssets = real.assets;
    api.getProducts = real.products;
    api.recordEmployeeStockMovement = real.record;
  });

  test('direct issue and return use the shared employee-stock routes', async () => {
    const calls: any[] = [];
    api.recordEmployeeStockMovement = (async (action: any, input: any) => {
      calls.push({ action, input });
      return { id: `m-${action}`, quantity: input.quantity, product_name: 'Fiber router' };
    }) as any;

    mounted = mountTree(createElement(MyStock, { currentUser: user }));
    await settle();
    await settle();
    assert.match(mounted.container.textContent || '', /Fiber router/, 'the holding loaded first');

    chooseValue(mounted.container, 'stock-product-e1', 'p1');
    clickButton(mounted.container, 'Save');
    await settle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].action, 'issue', 'Issue calls POST /api/employee-stock/issue');
    assert.deepEqual(
      {
        employeeId: calls[0].input.employeeId,
        productId: calls[0].input.productId,
        quantity: calls[0].input.quantity,
      },
      { employeeId: 'e1', productId: 'p1', quantity: 1 }
    );

    chooseValue(mounted.container, 'stock-action-e1', 'return');
    chooseValue(mounted.container, 'stock-product-e1', 'p1');
    clickButton(mounted.container, 'Save');
    await settle();

    assert.equal(calls.length, 2);
    assert.equal(calls[1].action, 'return', 'Return calls POST /api/employee-stock/return');
    assert.deepEqual(
      {
        employeeId: calls[1].input.employeeId,
        productId: calls[1].input.productId,
        quantity: calls[1].input.quantity,
      },
      { employeeId: 'e1', productId: 'p1', quantity: 1 }
    );
    assert.match(
      mounted.container.textContent || '',
      /Return to branch — 1 × Fiber router/,
      'a stored return must confirm itself'
    );
  });
});
