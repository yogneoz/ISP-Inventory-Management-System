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

describe('consumables register period window (source)', () => {
  const source = fs.readFileSync(PANEL, 'utf8');

  test('the register opens on the shared register window, not an open-ended range', () => {
    assert.match(
      source,
      /import \{ useRegisterPeriodFilter \} from '\.\.\/\.\.\/\.\.\/hooks\/useRegisterPeriodFilter';/,
      'the panel must open on the shared register window hook'
    );
    assert.match(source, /const period = useRegisterPeriodFilter\(\);/, 'the register owns one resolved window');
    assert.match(source, /<PeriodRangeField[\s\S]*?onApply=\{period\.applyPeriod\}/, 'the typed range applies as the window');
    assert.match(source, /<BsPeriodPicker/, 'the register must offer the BS month/quarter presets');
    assert.doesNotMatch(
      source,
      /usePeriodRangeFilter/,
      'no register may call the old open-ended range hook directly (docs/dual-date-reporting-plan.md §8)'
    );
  });

  test('the range is never seeded empty', () => {
    assert.doesNotMatch(
      source,
      /usePeriodRangeFilter\(\{ from: '', to: '' \}\)/,
      "an empty initial range is the unbounded request the server refuses"
    );
    assert.match(
      source,
      /const hasPeriod = Boolean\(period\.selection \|\| \(period\.from && period\.to\)\);/,
      'a window is a BS preset or both typed bounds'
    );
  });

  test('the window follows the header fiscal year and a BS preset', () => {
    assert.match(
      source,
      /period\.selection\s*\n?\s*\? periodSelectionParams\(period\.selection\)/,
      'a BS preset travels as its canonical selector'
    );
    assert.match(source, /period\.selectBsPeriod/, 'the picker applies a BS period');
  });

  test('no request is sent before a bounded window exists', () => {
    assert.match(
      source,
      /enabled: !period\.scopePending && hasPeriod,/,
      'the first fetch must wait for the header year and a bounded window'
    );
  });

  test('clearing the filters returns to the year window, not to an unbounded read', () => {
    assert.doesNotMatch(
      source,
      /period\.reset\(\)/,
      'reset() clears both bounds, which is the SCOPE_REQUIRED shape under an ALL header'
    );
    assert.doesNotMatch(source, /issueRange\.reset\(\)/);
    assert.match(source, /period\.clearToFiscalYear\(\)/, 'clearing filters returns to the header year window');
  });

  test('the register reads its own window path and names the window and its rule', () => {
    assert.match(source, /api\.fetchConsumablesRegister\(/, 'the paged read goes through /api/consumables/register');
    assert.match(source, /api\.fetchConsumablesRegisterExport\(/, 'the CSV walk goes through the same window path');
    assert.doesNotMatch(
      source,
      /api\.getStockOperations\(/,
      'the register must not read the periodless stock-operations list'
    );
    assert.match(source, /Window: \$\{consumableRegisterWindowLabel \|\| 'not resolved'\}/);
    assert.match(source, /status is read as of its last day/);
    assert.match(source, /consumableRegisterCounts\.logged/, 'the Logged KPI reads the server as-of count');
    assert.match(source, /consumableRegisterCounts\.reversed/, 'the Reversed KPI reads the server as-of count');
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

  test('the register window endpoint answers with the resolved window and counts', async (t) => {
    if (!dbReachable) return t.skip('database not reachable');
    const res = await get(`/api/consumables/register?from=${FROM}&to=${TO}&limit=20`);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(Array.isArray(res.json?.items), 'a keyset envelope carries items');
    assert.equal(res.json?.hasMore, false);
    assert.ok(
      res.json.items.some((row: any) => row.id === OP_ID),
      'the fixture inside the window is on the first page'
    );
    assert.ok(res.json?.counts && typeof res.json.counts.total === 'number');
    assert.equal(res.json.counts.total, 1, 'the window counts only the fixture inside it');
    assert.equal(res.json.window.fromAd, FROM);
    assert.equal(res.json.window.toAd, TO);
    const bare = await get('/api/consumables/register?limit=20');
    assert.equal(bare.status, 400, 'a periodless register read is refused');
    assert.equal(bare.json?.code, 'EMPTY_WINDOW');
  });

  test('a branch-scoped read stays valid without a date bound', async (t) => {
    if (!dbReachable) return t.skip('database not reachable');
    const res = await get(`/api/stock-operations?type=CONSUMABLE_ISSUE&limit=20&branchId=${BRANCH}`);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.json?.items));
  });
});
