/**
 * Item codes — one generator, one uniqueness rule, one editable field.
 *
 * The product master used to mint `SKU-${Date.now()}` for a blank code (and the
 * CSV import minted `INV-######`), compared duplicates case-insensitively only
 * in its in-memory cache, and locked the field in the form while the API happily
 * changed it. These tests drive the real routes and read the stored rows, so
 * every part of the replacement is proven against PostgreSQL:
 *
 *   1. a blank code is allocated from `item_code_seq` with the product group's
 *      prefix (CON-000012, ITM-000013) and two saves never share a number;
 *   2. `sku` is normalised to trim+upper on write and a case/whitespace twin is
 *      a 400 through the API (the database index is the backstop, tested in
 *      itemCodeMigration.test.ts);
 *   3. the code is editable and the rename is audited under the existing
 *      UPDATE_PRODUCT_SKU event;
 *   4. barcode is optional, stored as NULL when blank, and never copied from
 *      the code.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';
import { setCategories, setUomList } from '../server/src/state/runtimeState';
import {
  itemCodePrefix,
  formatItemCode,
  normaliseItemCode,
  itemCodeComparisonKey,
} from '../server/src/services/itemCode.service';
import { ensureReferenceData } from './fixtures/referenceData';
import { purgeAuditLogs } from './support/purgeAuditLogs';

dotenv.config();

let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 4, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (requirePostgres gate)';

const UOM = { id: 'itmc-uom', name: 'ITMC Pieces', symbol: 'ITMC-PCS' };
const CATEGORY = 'ITMC Item Code Category';
const CATEGORY_ID = 'itmc-cat';

const SUPER = {
  id: 'itmc-super',
  email: 'itmc-super@example.com',
  name: 'ITMC Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
};
const token = issueAuthToken(SUPER as any);

describe('item-code generator (pure)', () => {
  test('a curated group name gets a curated prefix', () => {
    assert.equal(itemCodePrefix('Product Item', 'STOCK_ITEM'), 'ITM');
    assert.equal(itemCodePrefix('Consumable Item', 'CONSUMABLE'), 'CON');
    assert.equal(itemCodePrefix('Fixed Asset', 'FIXED_ASSET'), 'AST');
    assert.equal(itemCodePrefix('CPE', 'STOCK_ITEM'), 'CPE');
    assert.equal(itemCodePrefix('Materials', 'STOCK_ITEM'), 'MAT');
  });

  test('an operator-defined group still gets a deterministic prefix', () => {
    assert.equal(itemCodePrefix('Fiber Terminals', 'STOCK_ITEM'), 'FT');
    assert.equal(itemCodePrefix('Splice Trays', 'CONSUMABLE'), 'ST');
    assert.equal(itemCodePrefix('', 'FIXED_ASSET'), 'AST', 'falls back to the behaviour');
    assert.equal(itemCodePrefix(null, null), 'ITM', 'falls back to the stock default');
  });

  test('codes are PREFIX-NNNNNN and grow past six digits', () => {
    assert.equal(formatItemCode('CPE', 123), 'CPE-000123');
    assert.equal(formatItemCode('MAT', 456), 'MAT-000456');
    assert.equal(formatItemCode('ITM', 1234567), 'ITM-1234567');
  });

  test('normalisation is trim+upper, the index expression', () => {
    assert.equal(normaliseItemCode('  adp001 '), 'ADP001');
    assert.equal(normaliseItemCode(undefined), '');
    assert.equal(normaliseItemCode(null), '');
  });

  test('the twin key pads a numeric tail and leaves other codes alone', () => {
    assert.equal(itemCodeComparisonKey(' cpe-7 '), 'CPE-000007');
    assert.equal(itemCodeComparisonKey('CPE-000007'), 'CPE-000007');
    assert.equal(itemCodeComparisonKey('CPE-1234567'), 'CPE-1234567', 'past six digits, no padding');
    assert.equal(itemCodeComparisonKey('ADP-SC'), 'ADP-SC', 'non-numeric tail is untouched');
    assert.equal(itemCodeComparisonKey('INV-2024-001'), 'INV-2024-000001', 'only the last segment is numeric');
  });
});

describe('item codes (real HTTP + PostgreSQL)', { skip: skipNoDb }, () => {
  let port = 0;
  let close: (() => Promise<void>) | null = null;

  before(async () => {
    await ensureReferenceData(pool!);
    await purgeAuditLogs(pool!, "DELETE FROM audit_logs WHERE details LIKE '%ITMC%'");
    await pool!.query(
      "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE category = $1)",
      [CATEGORY]
    );
    await pool!.query('DELETE FROM products WHERE category = $1', [CATEGORY]);
    await pool!.query("DELETE FROM categories WHERE id = $1 OR code LIKE 'ITMC%'", [CATEGORY_ID]);
    await pool!.query(
      'INSERT INTO categories (id, name, code, description, is_special_tracked) VALUES ($1, $2, $3, $4, FALSE)',
      [CATEGORY_ID, CATEGORY, 'ITMC', 'item-code fixture']
    );
    setCategories([
      { id: CATEGORY_ID, name: CATEGORY, code: 'ITMC', description: 'item-code fixture', isSpecialTracked: false },
    ] as any);

    await pool!.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
    await pool!.query(
      "INSERT INTO uom (id, name, symbol, type, is_base_unit) VALUES ($1, $2, $3, 'Count', TRUE)",
      [UOM.id, UOM.name, UOM.symbol]
    );
    setUomList([{ ...UOM, type: 'Count', isBaseUnit: true }] as any);

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    close = () =>
      new Promise<void>((done) => {
        (server as any).closeAllConnections?.();
        server.close(() => done());
      });
  });

  after(async () => {
    if (close) await close();
    setCategories([]);
    if (pool) {
      await pool.query(
        "DELETE FROM inventory_stock WHERE product_id IN (SELECT id FROM products WHERE category = $1)",
        [CATEGORY]
      );
      await pool.query('DELETE FROM products WHERE category = $1', [CATEGORY]);
      await pool.query("DELETE FROM categories WHERE id = $1 OR code LIKE 'ITMC%'", [CATEGORY_ID]);
      await pool.query('DELETE FROM uom WHERE symbol = $1', [UOM.symbol]);
      await purgeAuditLogs(pool, "DELETE FROM audit_logs WHERE details LIKE '%ITMC%'");
      await pool.end();
    }
  });

  async function request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) {
    const res = await fetch('http://127.0.0.1:' + port + path, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json: any = null;
    try {
      json = await res.json();
    } catch {
      /* a non-JSON body is itself a finding */
    }
    return { status: res.status, json };
  }

  const productBody = (overrides: Record<string, unknown> = {}) => ({
    name: 'ITMC Product',
    category: CATEGORY,
    unit: UOM.symbol,
    productGroup: 'Product Item',
    costPrice: 100,
    sellingPrice: 150,
    taxRate: 13,
    minReorderLevel: 0,
    ...overrides,
  });

  async function stored(id: string) {
    const { rows } = await pool!.query(
      'SELECT id, sku, barcode FROM products WHERE id = $1',
      [id]
    );
    return rows[0];
  }

  test('a blank code is allocated from the sequence with the group prefix', async () => {
    const first = await request(
      'POST',
      '/api/products',
      productBody({ name: 'ITMC Consumable One', productGroup: 'Consumable Item' })
    );
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.match(first.json.sku, /^CON-\d{6}$/, `blank create must be group-prefixed, got ${first.json.sku}`);

    const second = await request('POST', '/api/products', productBody({ name: 'ITMC Consumable Two', productGroup: 'Consumable Item' }));
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.match(second.json.sku, /^CON-\d{6}$/);
    assert.notEqual(second.json.sku, first.json.sku, 'two saves must never receive the same number');
    assert.ok(
      Number(second.json.sku.split('-')[1]) > Number(first.json.sku.split('-')[1]),
      'the sequence must advance'
    );

    const fromStockGroup = await request('POST', '/api/products', productBody({ name: 'ITMC Stock One', productGroup: 'Product Item' }));
    assert.equal(fromStockGroup.status, 201, JSON.stringify(fromStockGroup.json));
    assert.match(fromStockGroup.json.sku, /^ITM-\d{6}$/, 'the prefix follows the product group');

    const row = await stored(fromStockGroup.json.id);
    assert.equal(row.sku, fromStockGroup.json.sku, 'the allocated code must be the stored code');
  });

  test('the code is normalised on write and the API refuses a case/whitespace twin', async () => {
    const created = await request('POST', '/api/products', productBody({ name: 'ITMC Normalised', sku: '  itmc-lower 01 ' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.sku, 'ITMC-LOWER 01', 'stored value is trim+upper');
    assert.equal((await stored(created.json.id)).sku, 'ITMC-LOWER 01');

    const upperTwin = await request('POST', '/api/products', productBody({ name: 'ITMC Twin Upper', sku: 'ITMC-LOWER 01' }));
    assert.equal(upperTwin.status, 400, JSON.stringify(upperTwin.json));
    assert.equal(upperTwin.json.field, 'sku');

    const lowerTwin = await request('POST', '/api/products', productBody({ name: 'ITMC Twin Lower', sku: 'itmc-lower 01' }));
    assert.equal(lowerTwin.status, 400, JSON.stringify(lowerTwin.json));
    assert.equal(lowerTwin.json.field, 'sku');
  });

  test('a leading-zero variant of an existing code is refused as the same code', async () => {
    const created = await request('POST', '/api/products', productBody({ name: 'ITMC Padded Code', sku: 'ITM-000042' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal((await stored(created.json.id)).sku, 'ITM-000042');

    const unpadded = await request('POST', '/api/products', productBody({ name: 'ITMC Unpadded Twin', sku: ' itm-42 ' }));
    assert.equal(unpadded.status, 400, JSON.stringify(unpadded.json));
    assert.equal(unpadded.json.field, 'sku');

    // A rename onto the same number is refused too, so the twin cannot sneak in
    // through the edit form after both rows exist.
    const other = await request('POST', '/api/products', productBody({ name: 'ITMC Rename Onto Twin', sku: 'ITM-000099' }));
    assert.equal(other.status, 201, JSON.stringify(other.json));
    const renamed = await request('PUT', `/api/products/${other.json.id}`, { sku: 'itm-42' });
    assert.equal(renamed.status, 400, JSON.stringify(renamed.json));
    assert.equal(renamed.json.field, 'sku');
    assert.equal((await stored(other.json.id)).sku, 'ITM-000099', 'the refused rename left the stored code alone');
  });

  test('barcode is optional, stored as NULL, and never copied from the code', async () => {
    const created = await request('POST', '/api/products', productBody({ name: 'ITMC No Barcode' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.barcode, null, 'a blank barcode is NULL, not the item code');
    assert.equal((await stored(created.json.id)).barcode, null);

    const withBarcode = await request(
      'POST',
      '/api/products',
      productBody({ name: 'ITMC Vendor Barcode', barcode: '890102938104' })
    );
    assert.equal(withBarcode.status, 201, JSON.stringify(withBarcode.json));
    assert.equal(withBarcode.json.barcode, '890102938104');
    assert.notEqual(withBarcode.json.barcode, withBarcode.json.sku);

    // Clearing it on edit returns the column to NULL rather than to the code.
    const cleared = await request('PUT', `/api/products/${withBarcode.json.id}`, { barcode: '' });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.json));
    assert.equal((await stored(withBarcode.json.id)).barcode, null);
    assert.equal((await stored(withBarcode.json.id)).sku, withBarcode.json.sku, 'clearing the barcode cannot touch the code');
  });

  test('the item code is editable and the rename is audited', async () => {
    const created = await request('POST', '/api/products', productBody({ name: 'ITMC Rename Me', sku: 'ITMC-OLD' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));

    const renamed = await request('PUT', `/api/products/${created.json.id}`, { sku: 'itmc-new' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.equal(renamed.json.sku, 'ITMC-NEW');
    assert.equal((await stored(created.json.id)).sku, 'ITMC-NEW');

    const { rows } = await pool!.query(
      "SELECT details FROM audit_logs WHERE action = 'UPDATE_PRODUCT_SKU' AND details LIKE '%ITMC-NEW%'"
    );
    assert.ok(rows.length >= 1, 'the existing SKU-updated audit event must record the rename');

    const clash = await request('PUT', `/api/products/${created.json.id}`, { sku: 'ITMC-LOWER 01' });
    assert.equal(clash.status, 400, JSON.stringify(clash.json));
    assert.equal(clash.json.field, 'sku');

    const blank = await request('PUT', `/api/products/${created.json.id}`, { sku: '' });
    assert.equal(blank.status, 200, JSON.stringify(blank.json));
    assert.equal(blank.json.sku, 'ITMC-NEW', 'a blank value on edit keeps the stored code');
  });

  test('a refused SKU update restores the in-memory product list', async () => {
    const created = await request('POST', '/api/products', productBody({ name: 'ITMC Cache Guard', sku: 'ITMC-CACHE-KEEP' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));

    // A row the server cache never loaded: direct SQL, so the API's pre-check
    // cannot see it and the database is the one that refuses the rename.
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, $4, 'Product Item')`,
      ['itmc-direct-row', 'ITMC-CACHE-TAKEN', 'ITMC Direct Row', CATEGORY]
    );
    const refused = await request('PUT', `/api/products/${created.json.id}`, { sku: 'ITMC-CACHE-TAKEN' });
    assert.equal(refused.status, 400, JSON.stringify(refused.json));
    assert.equal(refused.json.field, 'sku');

    const runtime = await import('../server/src/state/runtimeState');
    const cached = runtime.products.find((p: any) => p.id === created.json.id);
    assert.equal(cached?.sku, 'ITMC-CACHE-KEEP', 'the rejected code must not stay in the cache');
  });

  test('a generated code taken between the check and the insert is retried, not refused', async () => {
    // Block the next sequence number with a direct row the cache does not know,
    // so the generator picks it, the insert hits the unique index, and the
    // create must allocate the following number instead of returning 400.
    const { rows } = await pool!.query("SELECT nextval('item_code_seq') AS value");
    const blockedNumber = Number(rows[0].value) + 1;
    const blockedCode = `ITM-${String(blockedNumber).padStart(6, '0')}`;
    await pool!.query(
      `INSERT INTO products (id, sku, name, category, product_group) VALUES ($1, $2, $3, $4, 'Product Item')`,
      ['itmc-blocker', blockedCode, 'ITMC Blocker Row', CATEGORY]
    );

    const created = await request('POST', '/api/products', productBody({ name: 'ITMC Retry Create', productGroup: 'Product Item' }));
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.match(created.json.sku, /^ITM-\d{6}$/);
    assert.notEqual(created.json.sku, blockedCode, 'the taken number must be skipped');
    assert.ok(
      Number(created.json.sku.split('-')[1]) > blockedNumber,
      'the retry allocates the next sequence number'
    );
    assert.equal((await stored(created.json.id)).sku, created.json.sku);
  });
});
