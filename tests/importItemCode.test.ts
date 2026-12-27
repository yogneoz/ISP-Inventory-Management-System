/**
 * The CSV stock import never invents an item code.
 *
 * The screen used to fill a missing code with `INV-######` (Math.random) and a
 * missing barcode with a fabricated `890…` EAN, so an import could inject codes
 * that exist nowhere in the vendor's catalogue. Both now stay blank: the server
 * allocates the item code from `item_code_seq` with the product group's prefix
 * (the same generator the product form reaches), and a blank barcode is stored
 * as NULL. This render test drives the real component: a CSV row without a code
 * must reach `onCreateProduct` with empty `sku`/`barcode`.
 */
import { test, describe, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React, { act, createElement } from 'react';
import { mountTree } from './harness/mount';
import { DialogProvider } from '../client/src/components/common/DialogProvider';
import { ImportStock } from '../client/src/features/inventory/ImportStock';
import { BootstrapDataProvider } from '../client/src/contexts/AppProviders';
import { api } from '../client/src/services/api';
import { setProductGroups } from '../client/src/utils/productGroupBehavior';
import { setDefaultTaxRate } from '../client/src/utils/taxConfig';

const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

describe('CSV import and the item-code generator', () => {
  const real = {
    getCategories: api.getCategories,
    getUoms: api.getUoms,
    getProducts: api.getProducts,
    getProductGroups: api.getProductGroups,
  };

  beforeEach(() => {
    setDefaultTaxRate(13);
    setProductGroups([
      {
        id: 'pg-product',
        code: 'PRODUCT_ITEM',
        name: 'Product Item',
        behavior: 'STOCK_ITEM',
        sortOrder: 10,
        active: true,
        isSystem: true,
      },
    ] as any);
    api.getCategories = async () => [{ id: 'c1', name: 'Routers', code: 'RTR' }] as any;
    api.getUoms = async () => [{ id: 'u1', name: 'Pieces', symbol: 'Pcs', type: 'Count', isBaseUnit: true }] as any;
    api.getProducts = async () => [] as any;
    api.getProductGroups = async () => [] as any;
  });

  afterEach(() => {
    api.getCategories = real.getCategories;
    api.getUoms = real.getUoms;
    api.getProducts = real.getProducts;
    api.getProductGroups = real.getProductGroups;
    setProductGroups(undefined);
  });

  test('a row with no item code and no barcode sends blanks for the server to fill', async () => {
    // This DOM harness has no FileReader; the component's upload path needs one
    // to read the CSV text. A minimal stand-in keeps the test on the real
    // component instead of re-implementing its parsing.
    const originalFileReader = (globalThis as any).FileReader;
    (globalThis as any).FileReader = class {
      onload: ((event: any) => void) | null = null;
      result: string | null = null;
      readAsText(file: any) {
        void Promise.resolve(file.text()).then((text: string) => {
          this.result = text;
          this.onload?.({ target: { result: text } });
        });
      }
    };

    const created: any[] = [];
    const tree = mountTree(
      createElement(
        DialogProvider as any,
        null,
        createElement(
          BootstrapDataProvider,
          {
            initial: {
              branches: [{ id: 'WH001', code: 'WH001', name: 'Main Warehouse' }] as any,
              products: [],
              stock: [],
            },
          },
          createElement(ImportStock, {
            onCreateProduct: async (product: any) => {
              created.push(product);
            },
          } as any)
        )
      )
    );

    try {
      const csv = [
        'SKU,Barcode,ProductName,ProductGroup,Category,Unit,CostPrice,SellingPrice,TaxRate,MinReorder,TargetBranch,InitialQty',
        ',,Fiber ONU Model X,Product Item,Routers,Pcs,1000,1200,13,5,ALL,10',
      ].join('\n');

      const input = tree.container.querySelector('input[type="file"]') as HTMLInputElement | null;
      assert.ok(input, 'the import screen must offer a file input');
      const file = new File([csv], 'stock.csv', { type: 'text/csv' });
      Object.defineProperty(input, 'files', { value: [file], configurable: true });

      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      for (let tick = 0; tick < 6 && !/auto/.test(tree.container.textContent || ''); tick += 1) {
        await settle();
      }

      assert.match(
        tree.container.textContent || '',
        /auto/,
        'the preview must say the code is assigned on save, not show an invented one'
      );

      const button = [...tree.container.querySelectorAll('button')].find((node) =>
        /Execute Smart Import/.test(node.textContent || '')
      );
      assert.ok(button, 'the import action must be available once a row is valid');
      await act(async () => {
        button!.click();
      });
      await settle();

      assert.equal(created.length, 1, 'the valid row must be submitted exactly once');
      assert.equal(created[0].sku, '', 'the import must leave the item code blank for the generator');
      assert.equal(created[0].barcode, '', 'the import must not fabricate a barcode');
      assert.equal(created[0].productGroup, 'Product Item');
    } finally {
      tree.unmount();
      (globalThis as any).FileReader = originalFileReader;
    }
  });

  test('a padding twin in the CSV is recognised as the existing item, not a new one', async () => {
    const originalFileReader = (globalThis as any).FileReader;
    (globalThis as any).FileReader = class {
      onload: ((event: any) => void) | null = null;
      result: string | null = null;
      readAsText(file: any) {
        void Promise.resolve(file.text()).then((text: string) => {
          this.result = text;
          this.onload?.({ target: { result: text } });
        });
      }
    };

    const created: any[] = [];
    const updated: Array<{ id: string; product: any }> = [];
    const tree = mountTree(
      createElement(
        DialogProvider as any,
        null,
        createElement(
          BootstrapDataProvider,
          {
            initial: {
              branches: [{ id: 'WH001', code: 'WH001', name: 'Main Warehouse' }] as any,
              products: [
                {
                  id: 'prod-existing',
                  sku: 'ITM-000007',
                  name: 'Existing ONU',
                  category: 'Routers',
                  productGroup: 'Product Item',
                  unit: 'Pcs',
                  costPrice: 1000,
                  sellingPrice: 1200,
                  taxRate: 13,
                  minReorderLevel: 5,
                } as any,
              ],
              stock: [],
            },
          },
          createElement(ImportStock, {
            onCreateProduct: async (product: any) => {
              created.push(product);
            },
            onUpdateProduct: async (id: string, product: any) => {
              updated.push({ id, product });
            },
          } as any)
        )
      )
    );

    try {
      const csv = [
        'SKU,Barcode,ProductName,ProductGroup,Category,Unit,CostPrice,SellingPrice,TaxRate,MinReorder,TargetBranch,InitialQty',
        ' itm-7 ,,Fiber ONU Model X,Product Item,Routers,Pcs,1000,1200,13,5,ALL,10',
      ].join('\n');

      const input = tree.container.querySelector('input[type="file"]') as HTMLInputElement | null;
      assert.ok(input, 'the import screen must offer a file input');
      const file = new File([csv], 'stock.csv', { type: 'text/csv' });
      Object.defineProperty(input, 'files', { value: [file], configurable: true });

      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      for (let tick = 0; tick < 6 && !/ITM-7/.test(tree.container.textContent || ''); tick += 1) {
        await settle();
      }

      assert.match(
        tree.container.textContent || '',
        /Existing item code detected/,
        'the preview must match padded and unpadded codes as the same item'
      );

      const button = [...tree.container.querySelectorAll('button')].find((node) =>
        /Execute Smart Import/.test(node.textContent || '')
      );
      assert.ok(button, 'the import action must be available once a row is valid');
      await act(async () => {
        button!.click();
      });
      await settle();

      assert.equal(created.length, 0, 'a twin of an existing code must not be created again');
      assert.equal(updated.length, 1, 'the row must update the existing product');
      assert.equal(updated[0].id, 'prod-existing');
      assert.equal(updated[0].product.sku, 'ITM-7', 'the submitted code is trim+upper');
    } finally {
      tree.unmount();
      (globalThis as any).FileReader = originalFileReader;
    }
  });
});
