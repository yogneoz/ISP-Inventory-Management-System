/**
 * R2 (docs/erp-invariant-review-2026-11-29.md) — a worker that misses one Redis
 * message must not enforce the previous RBAC answer until it restarts.
 *
 * C2 proved the live fan-out: a committed write announces itself, and every
 * other worker re-reads the three RBAC tables. What that cannot survive is
 * delivery loss — pub/sub has no replay and no persistence, so a message
 * published while a worker's subscriber was reconnecting is simply gone, and
 * nothing else ever re-read the tables.
 *
 * PROVES, against a real PostgreSQL (a throwaway database, so the fixtures are
 * the suite's own) and the real production functions:
 *
 *   1. the committed epoch moves with a committed write and does NOT move with a
 *      rolled-back one — the bump runs inside the writer's transaction;
 *   2. a worker that never receives the message keeps enforcing the old matrix,
 *      and `reconcilePermissionEpoch` notices the committed epoch is ahead and
 *      reloads the answer (the negative control is step 2 itself);
 *   3. the production poll does that with no message and no reconnect;
 *   4. a worker already at the committed epoch does not re-read the tables.
 *
 * The write in cases 2 and 3 goes through `persistPermissionMatrix`, the same
 * service the controller calls, and publishes NOTHING: that is the lost message,
 * not a stubbed fan-out.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase } from './fixtures/throwawayDatabase';
import {
  reconcilePermissionEpoch,
  startReferenceCacheInvalidation,
  stopReferenceCacheInvalidation,
} from '../server/src/state/cacheInvalidation';
import { permissionMatrix, userPermissionOverrides } from '../server/src/state/runtimeState';
import {
  effectivePermission,
  getPermissionsVersion,
} from '../server/src/services/permissionOverrides.service';
import { persistPermissionMatrix } from '../server/src/services/permissionMatrix.service';
import { MemorySharedStore, configureSharedStore } from '../server/src/state/sharedStore';

dotenv.config();

const TEST_DB = 'inventory_permission_epoch_test';
const USER = 'pe-accountant';
const ROLE = 'ACCOUNTANT';
const OP = 'gl-manage';

let pool: pg.Pool | null = null;
let adminPool: pg.Pool | null = null;
let ready = false;
let runner: (sql: string) => Promise<{ rows: any[] }>;

try {
  if (testDatabaseConnectionString()) {
    const db = await createThrowawayDatabase(testDatabaseConnectionString(), TEST_DB);
    pool = db.pool;
    adminPool = db.adminPool;
    runner = (sql) => pool!.query(sql);

    await pool.query(
      `INSERT INTO users (id, email, password, name, role, status)
       VALUES ($1, 'pe-accountant@example.com', 'x', 'Epoch Accountant', $2, 'active')`,
      [USER, ROLE]
    );
    // The role's own answer is "not allowed"; the exception layer is what moves.
    await pool.query(
      `INSERT INTO permission_matrix (operation_id, role, allowed) VALUES ($1, $2, FALSE)`,
      [OP, ROLE]
    );
    ready = true;
  }
} catch (error: any) {
  console.error('permissionEpoch fixture setup failed:', error?.message || error);
  ready = false;
  pool = null;
}

const skipNoDb = !ready && 'needs a reachable PostgreSQL (permission-epoch fixture)';

const waitFor = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('condition was not met within the timeout');
};

async function readEpoch(): Promise<number> {
  const row = (await pool!.query('SELECT epoch FROM permission_epoch WHERE id = TRUE')).rows[0];
  return Number(row.epoch);
}

/** Put the table back to the role's own (denied) answer without touching the code under test. */
async function resetMatrix(allowed: boolean): Promise<void> {
  await pool!.query('UPDATE permission_matrix SET allowed = $1 WHERE operation_id = $2 AND role = $3', [
    allowed,
    OP,
    ROLE,
  ]);
}

/** The answer `requirePermission` would reach, from this worker's bindings. */
function allowedNow(): boolean {
  return effectivePermission({ id: USER, role: ROLE }, OP, permissionMatrix, userPermissionOverrides);
}

/** A worker subscribed to a bus that will deliver nothing. */
async function startWorker(epochPollMs: number): Promise<void> {
  configureSharedStore(new MemorySharedStore('redis'));
  const started = await startReferenceCacheInvalidation({
    store: new MemorySharedStore('redis'),
    origin: 'worker-b',
    query: runner,
    epochPollMs,
  });
  assert.equal(started, true, 'a Redis-mode worker must subscribe');
  // The first check is what hydrates a fresh worker against the committed row.
  assert.equal(await reconcilePermissionEpoch(runner), true, 'a fresh worker reads the committed state');
}

/**
 * The real write path, committed for real, with no announcement: worker A's own
 * publish is local to worker A, and worker B's subscriber never hears anything.
 */
async function writeWithoutMessage(allowed: boolean): Promise<void> {
  await persistPermissionMatrix(
    { [OP]: { [ROLE]: allowed } },
    {
      runInTransaction: async (fn) => {
        const client = await pool!.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      publish: () => undefined,
    }
  );
}

beforeEach(() => {
  stopReferenceCacheInvalidation();
});

afterEach(() => {
  stopReferenceCacheInvalidation();
  configureSharedStore(new MemorySharedStore());
});

after(async () => {
  if (pool) await pool.end().catch(() => undefined);
  await dropThrowawayDatabase(adminPool, TEST_DB);
});

describe('permission epoch resync (R2)', { skip: skipNoDb }, () => {
  test('the epoch moves with a committed write and not with a rolled-back one', async () => {
    await resetMatrix(false);
    const before = await readEpoch();

    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE permission_matrix SET allowed = TRUE WHERE operation_id = $1 AND role = $2', [
        OP,
        ROLE,
      ]);
      // Uncommitted work must be invisible to another worker, epoch included.
      assert.equal(await readEpoch(), before, 'an uncommitted write must not be visible elsewhere');
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    assert.equal(await readEpoch(), before, 'a rolled-back write must not bump the epoch');

    await writeWithoutMessage(true);
    assert.ok(
      (await readEpoch()) > before,
      'the committed replace bumps the epoch in the same transaction as the rows'
    );
  });

  test('a worker that never receives the message stays stale until the epoch check catches it up', async () => {
    await resetMatrix(false);
    await startWorker(0);
    assert.equal(allowedNow(), false, 'the worker hydrates the committed answer');
    const epochBefore = await readEpoch();

    await writeWithoutMessage(true);
    assert.ok((await readEpoch()) > epochBefore, 'the write committed and moved the epoch');

    // The negative control: this is the defect R2 names. The write is committed
    // and the worker still enforces the old answer, because the message it would
    // have needed was never delivered.
    assert.equal(
      allowedNow(),
      false,
      'without the epoch check the worker keeps enforcing the pre-write matrix'
    );

    const versionBefore = getPermissionsVersion();
    assert.equal(
      await reconcilePermissionEpoch(runner),
      true,
      'the epoch check must reload a worker whose applied epoch is behind'
    );
    assert.equal(allowedNow(), true, 'the worker must enforce the committed grant after catching up');
    assert.ok(getPermissionsVersion() > versionBefore, 'catching up is a permission change for clients');
  });

  test('the poll applies a committed change with no message and no reconnect', async () => {
    await resetMatrix(false);
    await startWorker(25);
    assert.equal(allowedNow(), false, 'the worker starts on the committed answer');

    await writeWithoutMessage(true);
    await waitFor(() => allowedNow() === true, 4000);
  });

  test('a worker already at the committed epoch does not re-read the tables', async () => {
    await resetMatrix(false);
    await startWorker(0);

    let reads = 0;
    const counting = async (sql: string) => {
      reads += 1;
      return pool!.query(sql);
    };
    assert.equal(await reconcilePermissionEpoch(counting), false, 'nothing moved, nothing to apply');
    assert.equal(reads, 1, 'only the epoch row was read; the three RBAC tables were left alone');
  });
});
