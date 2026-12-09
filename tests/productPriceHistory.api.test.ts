/**
 * Product price history API — real Express app against a throwaway PostgreSQL.
 *
 * The history is written by the same PUT that changes the product, so this
 * suite exercises the real path rather than a repository helper:
 *
 *   1. WRITE — changing both prices records one row per field with the old and
 *      new value and the signed-in account.
 *   2. NO NOISE — saving an unchanged price records nothing.
 *   3. ONE FIELD — changing only the selling price adds one row, not two.
 *   4. READ — newest first, 404 for an unknown product, 401 signed out.
 */
import { testDatabaseConnectionString, pointDatabaseAt } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';

dotenv.config();

const TEST_DB = 'inventory_price_history_test';
const PRODUCT_ID = 'pp-prod';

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

const SUPER = {
  id: 'pp-super',
  email: 'pp-super@example.com',
  name: 'PP Super',
  role: 'SUPER_ADMIN',
  branchId: 'ALL',
  allowedBranchIds: [],
  canSwitchUser: false,
} as const;

const PRODUCT = {
  id: PRODUCT_ID,
  sku: 'PP-1',
  name: 'PP Test Item',
  category: 'Test',
  productGroup: 'PP Group',
  unit: 'Pcs',
  costPrice: 100,
  sellingPrice: 150,
  taxRate: 13,
  minReorderLevel: 1,
  requiresSerialTracking: false,
  trackingType: 'QUANTITY_ONLY',
  status: 'ACTIVE',
  vendorWarrantyMonths: 12,
  sellerWarrantyMonths: 6,
};

describe('product price history API (real HTTP + throwaway PostgreSQL)', { skip: skipNoDb }, () => {
  let throwaway: ThrowawayDatabase | null = null;
  let port = 0;
  let closeServer: (() => Promise<void>) | null = null;
  let token = '';

  async function request(method: 'GET' | 'PUT', pathName: string, body?: unknown, auth = true) {
    const res = await fetch('http://127.0.0.1:' + port + pathName, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(auth ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json: any = null;
    try { json = await res.json(); } catch { /* a non-JSON body is itself a finding */ }
    return { status: res.status, json };
  }

  const updateProduct = (body: unknown) => request('PUT', `/api/products/${PRODUCT_ID}`, body);
  const history = (id = PRODUCT_ID, auth = true) =>
    request('GET', `/api/products/${id}/price-history`, undefined, auth);

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base) return;
    throwaway = await createThrowawayDatabase(base, TEST_DB);
    pointDatabaseAt(throwaway.url);

    await throwaway.pool.query(
      `INSERT INTO product_groups (id, code, name, behavior, sort_order, active, is_system)
       VALUES ('pp-pg', 'PPPG', 'PP Group', 'STOCK_ITEM', 10, TRUE, FALSE)`
    );
    await throwaway.pool.query(
      `INSERT INTO products (id, sku, name, category, product_group, unit, cost_price, selling_price, tax_rate)
       VALUES ($1, 'PP-1', 'PP Test Item', 'Test', 'PP Group', 'Pcs', 100, 150, 13)`,
      [PRODUCT_ID]
    );

    const { createApp, registerAllRoutes, setProducts, setProductGroups, setCategories } = await import('../server/src/app');
    const { realPoolInstance, ensurePostgresConnection } = await import('../server/db');
    realPoolInstance?.on?.('error', () => undefined);
    assert.equal(await ensurePostgresConnection(), true, 'the throwaway database must be reachable');

    // The product master update path edits the in-memory catalogue as well as
    // the row, so the fixture product must exist in both.
    setProducts([{ ...PRODUCT } as any]);
    setProductGroups([
      { id: 'pp-pg', code: 'PPPG', name: 'PP Group', behavior: 'STOCK_ITEM', active: true, sortOrder: 10, isSystem: false } as any,
    ]);
    setCategories([{ id: 'pp-cat', name: 'Test' } as any]);

    const { issueAuthToken } = await import('../server/src/middleware/auth');
    const { setPermissionMatrix } = await import('../server/src/state/runtimeState');
    const { DEFAULT_PERMISSIONS_MATRIX } = await import('../client/src/utils/permissionMatrixData');
    token = issueAuthToken(SUPER as any);
    setPermissionMatrix(JSON.parse(JSON.stringify(DEFAULT_PERMISSIONS_MATRIX)));

    const app = createApp();
    registerAllRoutes(app);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
    closeServer = () => new Promise<void>((done) => {
      (server as any).closeAllConnections?.();
      server.close(() => done());
    });
  });

  after(async () => {
    if (closeServer) await closeServer();
    try {
      const db = await import('../server/db');
      if (db.realPoolInstance) await db.realPoolInstance.end();
    } catch {
      /* best effort */
    }
    if (throwaway) {
      await throwaway.pool.end().catch(() => undefined);
      await dropThrowawayDatabase(throwaway.adminPool, TEST_DB);
    }
  });

  test('a price change records one row per field with both values and the actor', async () => {
    const empty = await history();
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.deepEqual(empty.json, []);

    const res = await updateProduct({ ...PRODUCT, costPrice: 120, sellingPrice: 180 });
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const rows = (await history()).json;
    assert.equal(rows.length, 2);
    const byField = Object.fromEntries(rows.map((row: any) => [row.field, row]));
    assert.equal(byField.COST_PRICE.oldValue, 100);
    assert.equal(byField.COST_PRICE.newValue, 120);
    assert.equal(byField.SELLING_PRICE.oldValue, 150);
    assert.equal(byField.SELLING_PRICE.newValue, 180);
    assert.ok(rows.every((row: any) => row.changedBy === SUPER.email));
    assert.ok(rows.every((row: any) => typeof row.changedAt === 'string'));
  });

  test('saving an unchanged price records nothing', async () => {
    const before = (await history()).json.length;
    const res = await updateProduct({ ...PRODUCT, costPrice: 120, sellingPrice: 180 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await history()).json.length, before);
  });

  test('changing only one price records only that field', async () => {
    const res = await updateProduct({ ...PRODUCT, costPrice: 120, sellingPrice: 190 });
    assert.equal(res.status, 200, JSON.stringify(res.json));

    const rows = (await history()).json;
    assert.equal(rows.length, 3);
    // Newest first, and only the selling price moved this time.
    assert.equal(rows[0].field, 'SELLING_PRICE');
    assert.equal(rows[0].oldValue, 180);
    assert.equal(rows[0].newValue, 190);
  });

  test('an unknown product is a 404 and a signed-out read is a 401', async () => {
    assert.equal((await history('pp-missing')).status, 404);
    assert.equal((await request('PUT', '/api/products/pp-missing', PRODUCT)).status, 404);
    assert.equal((await history(PRODUCT_ID, false)).status, 401);
  });
});
