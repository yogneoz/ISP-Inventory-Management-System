/**
 * The consumables register opens on a servable window.
 *
 * The register lives under an "All Branches" header by default, and
 * `GET /api/stock-operations` refuses a large-table read that carries neither a
 * branch nor a bounded range (`SCOPE_REQUIRED`). The panel used to seed its
 * issue-date range with `{ from: '', to: '' }`, so the very first request was
 * exactly the refused shape: a 400 on load and an error card instead of the
 * register.
 *
 * Two halves pin the fix:
 *
 *   1. SOURCE — the panel seeds the range from `useFiscalYearScope()` (the
 *      header's fiscal year), follows a header year change, and does not clear
 *      the range to nothing when filters are cleared.
 *   2. REQUEST — against a real server: the unbounded first load is
 *      SCOPE_REQUIRED, and the seeded first load (an ALL-branch read carrying
 *      the year window) answers 200 with a keyset envelope.
 *
 * Source pins need no database; the request half skips when PG is unreachable.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import pg from 'pg';
import dotenv from 'dotenv';
import { createApp, registerAllRoutes } from '../server/src/app';
import { issueAuthToken } from '../server/src/middleware/auth';

dotenv.config();

const PANEL = 'client/src/features/inventory/stockops/ConsumablesRegisterPanel.tsx';

// Probed at module scope: `describe` callbacks are synchronous.
let pool: pg.Pool | null = null;
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    pool = new pg.Pool({ connectionString: testDatabaseConnectionString() ?? undefined, max: 3, connectionTimeoutMillis: 2000 });
    await pool.query('SELECT 1');
    dbReachable = true;
  }
} catch {
  dbReachable = false;
  pool = null;
}

describe('consumables register period seed (source)', () => {
  const source = fs.readFileSync(PANEL, 'utf8');

  test('the issue-date range is seeded from the header fiscal year', () => {
    assert.match(
      source,
      /import \{ useFiscalYearScope \} from '\.\.\/\.\.\/\.\.\/hooks\/useFiscalYearScope';/,
      'the panel must read the header fiscal year'
    );
    assert.match(
      source,
      /const issueRange = usePeriodRangeFilter\(\{\s*from: fiscalYear\.defaultFrom,\s*to: fiscalYear\.defaultTo,\s*\}\);/,
      'the initial range must be the header year window, not empty strings'
    );
  });

  test('the range is never seeded empty', () => {
    assert.doesNotMatch(
      source,
      /usePeriodRangeFilter\(\{ from: '', to: '' \}\)/,
      "an empty initial range is the unbounded request the server refuses"
    );
  });

  test('the range follows the window once the header resolves it', () => {
    // The fiscal-year id arrives before its window, so an id-only effect would
    // adopt the empty window and keep the unbounded request.
    assert.match(source, /seededIssueWindow/, 'the panel must remember the window it seeded');
    assert.match(
      source,
      /applyIssueRange\(next\)/,
      'a resolved or changed window must be adopted by the range'
    );
  });

  test('no request is sent before a bounded window exists', () => {
    // The gate must read the APPLIED range: the header window resolves one
    // commit before the seeded range lands, and a window-based gate let the
    // pager fire in that gap with an empty range (the 400 being fixed here).
    assert.match(
      source,
      /const issueScopeReady = Boolean\(consumableRegisterDateFrom && consumableRegisterDateTo\);/,
      'the register must know whether its applied range is servable'
    );
    assert.match(
      source,
      /enabled: issueScopeReady,/,
      'the first fetch must not run without both bounds -- that read is SCOPE_REQUIRED'
    );
  });

  test('clearing the filters returns to the year window, not to an unbounded read', () => {
    assert.doesNotMatch(
      source,
      /issueRange\.reset\(\)/,
      'reset() clears both bounds, which is the SCOPE_REQUIRED shape under an ALL header'
    );
  });
});

describe('consumables register initial load (request)', () => {
  const BRANCH = 'crps-br';
  const OP_ID = 'crps-op-000';
  const FROM = '2026-02-01';
  const TO = '2026-02-28';

  const USER = {
    id: 'crps-super', email: 'crps-super@example.com', name: 'CRPS Super',
    role: 'SUPER_ADMIN', branchId: BRANCH,
    allowedBranchIds: [BRANCH], canSwitchUser: false,
  } as any;

  let port = 0;
  let close: (() => Promise<void>) | null = null;
  const token = issueAuthToken(USER);

  const get = (path: string) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path, method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        (res) => {
          let body = '';
          res.on('data', (chunk) => { body += chunk; });
          res.on('end', () => {
            let json: any = null;
            try { json = JSON.parse(body); } catch { json = body; }
            resolve({ status: res.statusCode || 0, json });
          });
        }
      );
      req.on('error', reject);
      req.end();
    });

  async function cleanup(db: pg.Pool) {
    await db.query('DELETE FROM stock_operations WHERE id LIKE $1', ['crps-op-%']);
    await db.query('DELETE FROM branches WHERE id = $1', [BRANCH]);
  }

  before(async () => {
    if (!dbReachable || !pool) return;
    await cleanup(pool);
    await pool.query(
      "INSERT INTO branches (id, code, name, location) VALUES ($1, 'CRPS', 'CRPS Branch', 'Test')",
      [BRANCH]
    );
    await pool.query(
      `INSERT INTO stock_operations
         (id, reference_number, type, branch_id, quantity_changed, reason, date_ad, date_bs, status, created_at)
       VALUES ($1, 'CRPS-OP-0', 'CONSUMABLE_ISSUE', $2, -1, 'CRPS fixture', $3, '2082-10-18', 'LOGGED', $4)`,
      [OP_ID, BRANCH, FROM, new Date('2026-02-10T10:00:00.000Z')]
    );

    const app = createApp();
    registerAllRoutes(app);
    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        port = (server.address() as any).port;
        close = () => new Promise<void>((done) => server.close(() => done()));
        resolve();
      });
    });
  });

  after(async () => {
    if (close) await close();
    if (pool) {
      await cleanup(pool);
      await pool.end();
    }
  });

  test('the unbounded first load is refused with SCOPE_REQUIRED', async (t) => {
    if (!dbReachable) return t.skip('database not reachable');
    const res = await get('/api/stock-operations?type=CONSUMABLE_ISSUE&limit=20');
    assert.equal(res.status, 400, 'an ALL-branch read with no date bound must not be served');
    assert.equal(res.json?.code, 'SCOPE_REQUIRED');
  });

  test('the seeded first load (header year window, no branch) answers 200', async (t) => {
    if (!dbReachable) return t.skip('database not reachable');
    const res = await get(
      `/api/stock-operations?type=CONSUMABLE_ISSUE&limit=20&dateFromAD=${FROM}&dateToAD=${TO}`
    );
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(Array.isArray(res.json?.items), 'a keyset envelope carries items');
    assert.equal(res.json?.hasMore, false);
    assert.ok(
      res.json.items.some((row: any) => row.id === OP_ID),
      'the fixture inside the window is on the first page'
    );
    assert.ok(res.json?.statusCounts && typeof res.json.statusCounts === 'object');
  });

  test('a branch-scoped read stays valid without a date bound', async (t) => {
    if (!dbReachable) return t.skip('database not reachable');
    const res = await get(`/api/stock-operations?type=CONSUMABLE_ISSUE&limit=20&branchId=${BRANCH}`);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json?.items));
  });
});
