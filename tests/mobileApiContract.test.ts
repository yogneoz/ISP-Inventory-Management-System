/**
 * The phone calls only the routes the contract documents.
 *
 * `mobile-expo/src/api.ts` is the whole network surface of the app, and it is
 * the one place the app can name an endpoint the server does not serve — the
 * root `check:contract-parity` gate compares `docs/contracts/*.md` with the
 * registered routes, but nothing compared the phone with the document. A
 * renamed or dropped route therefore surfaced as `404` on a handset, in a
 * build nobody here can run.
 *
 * The comparison is on the path with every segment parameter normalised
 * (`:id`, `:kind` and `${encodeURIComponent(id)}` all become `:p`), because the
 * contract names the parameter and the client names the variable. Methods are
 * not compared: `call()` picks GET or POST from whether a body is present, so a
 * method read off the literal would be a guess.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OfflineQueue, type QueueStorage, type QueuedAction, isRetryableError } from '../mobile-expo/src/offlineQueue';

const API = readFileSync('mobile-expo/src/api.ts', 'utf8');
const CONTRACT = readFileSync('docs/contracts/mobile-v1.md', 'utf8');

/** `/api/v1/leaves/requests/${id}/cancel` -> `/api/v1/leaves/requests/:p/cancel`. */
function normalize(route: string): string {
  return route
    .replace(/\$\{[^}]*\}/g, ':p')
    .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ':p')
    .replace(/[?#].*$/, '');
}

/** Route literals the client passes to `call()`: quoted and template strings. */
function clientRoutes(source: string): string[] {
  const routes = new Set<string>();
  for (const match of source.matchAll(/['`](\/api\/v1\/[A-Za-z][^'`\n]*)['`]/g)) {
    routes.add(match[1]);
  }
  return [...routes];
}

/** The `## Routes` table: `POST /api/v1/auth/login | req: ... | res: ...`. */
function documentedRoutes(markdown: string): string[] {
  const section = markdown.split(/^## Routes$/m)[1] ?? '';
  const table = section.split(/\n## /)[0];
  const routes = new Set<string>();
  for (const line of table.split(/\r?\n/)) {
    const match = line.match(/^(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/v1\/\S+)\s*\|/);
    if (match) routes.add(match[1]);
  }
  return [...routes];
}

describe('mobile contract — the app invents no endpoint', () => {
  const called = clientRoutes(API);
  const documented = new Set(documentedRoutes(CONTRACT).map(normalize));

  test('both sides were read', () => {
    assert.ok(called.length >= 20, `expected the client's routes, found ${called.length}`);
    assert.ok(documented.size >= 25, `expected the contract's route table, found ${documented.size}`);
  });

  test('every route the app calls is in docs/contracts/mobile-v1.md', () => {
    const undocumented = called.filter((route) => !documented.has(normalize(route)));
    assert.deepEqual(undocumented, [], 'document the route (and add it to the server) or call a documented one');
  });

  test('the base URL is the only host the app knows', () => {
    // A second hard-coded host would bypass EXPO_PUBLIC_API_BASE and talk to
    // whatever machine was last used for a demo.
    const hosts = [...API.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((match) => match[0]);
    assert.deepEqual(hosts, ['http://10.10.2.50:3000'], 'the only literal URL is the documented fallback');
  });
});


describe('mobile offline queue — captured actions survive a weak signal', () => {
  function memoryStorage(): QueueStorage {
    let actions: QueuedAction[] = [];
    return {
      async load() {
        return actions;
      },
      async save(next) {
        actions = next;
      },
    };
  }

  test('a network failure keeps the action and retries with the same idempotency key', async () => {
    const storage = memoryStorage();
    const queue = new OfflineQueue(storage);
    const record = await queue.enqueue('CLAIM', {
      claimId: 'hr-claim-1',
      category: 'TRAVEL',
      amount: 250,
      description: 'Taxi to site',
      idempotencyKey: 'claim-dev-1',
    });
    assert.equal(record.idempotencyKey, 'claim-dev-1');
    assert.deepEqual(await queue.count(), 1);

    const failed = await queue.flush(async () => {
      throw Object.assign(new Error('Cannot reach the portal'), { status: 0, code: 'NETWORK' });
    });
    assert.equal(failed.remaining.length, 1, 'a network error must never drop the captured claim');
    assert.equal(failed.remaining[0].attempts, 1);
    assert.match(failed.remaining[0].lastError || '', /Cannot reach/);
    assert.equal(failed.summary.kept, 1);

    let sentBody: any = null;
    const synced = await queue.flush(async (batch) => {
      sentBody = batch;
      return {
        results: batch.map((item) => ({
          clientId: item.clientId,
          kind: item.kind,
          status: 'ACCEPTED' as const,
          code: null,
          message: null,
          retryable: false,
          result: { claimId: 'hr-claim-1', status: 'PENDING' },
        })),
      };
    });
    assert.equal(synced.remaining.length, 0);
    assert.equal(synced.summary.accepted, 1);
    assert.equal(sentBody.length, 1);
    assert.equal(sentBody[0].idempotencyKey, 'claim-dev-1');
    assert.equal(sentBody[0].payload.claimId, 'hr-claim-1');
    assert.equal(sentBody[0].kind, 'CLAIM');
  });

  test('per-item results retire accepted/flagged/held/non-retryable and keep retryable rejections', async () => {
    const storage = memoryStorage();
    const queue = new OfflineQueue(storage);
    await queue.enqueue('PUNCH', { action: 'CLOCK_IN', idempotencyKey: 'punch-1' });
    await queue.enqueue('PUNCH', { action: 'CLOCK_OUT', idempotencyKey: 'punch-2' });
    await queue.enqueue('CLAIM', { claimId: 'c-1', idempotencyKey: 'claim-1' });
    await queue.enqueue('WORK_ORDER_COMPLETE', { workOrderId: 'wo-1', idempotencyKey: 'job-1' });

    const flushed = await queue.flush(async (batch) => ({
      results: [
        { clientId: batch[0].clientId, kind: 'PUNCH', status: 'FLAGGED' as const, retryable: false, result: {} },
        { clientId: batch[1].clientId, kind: 'PUNCH', status: 'HELD' as const, retryable: false, result: {} },
        { clientId: batch[2].clientId, kind: 'CLAIM', status: 'REJECTED' as const, retryable: false, message: 'Needs a positive amount.' },
        { clientId: batch[3].clientId, kind: 'WORK_ORDER_COMPLETE', status: 'REJECTED' as const, retryable: true, message: 'Temporary outage' },
      ],
    }));
    assert.equal(flushed.summary.flagged, 1);
    assert.equal(flushed.summary.held, 1);
    assert.equal(flushed.summary.rejected, 2);
    assert.equal(flushed.remaining.length, 1, 'only the retryable rejection stays queued');
    assert.equal(flushed.remaining[0].kind, 'WORK_ORDER_COMPLETE');
    assert.equal(flushed.remaining[0].idempotencyKey, 'job-1');
    assert.equal(flushed.summary.kept, 1);
  });

  test('a batch is capped at 50 actions and a missing result is kept, not dropped', async () => {
    const storage = memoryStorage();
    const queue = new OfflineQueue(storage);
    for (let i = 0; i < 55; i += 1) await queue.enqueue('PUNCH', { action: 'CLOCK_IN', idempotencyKey: `p-${i}` });

    let sent = 0;
    const flushed = await queue.flush(async (batch) => {
      sent = batch.length;
      return {
        results: batch.slice(0, 49).map((item) => ({
          clientId: item.clientId,
          kind: item.kind,
          status: 'ACCEPTED' as const,
          retryable: false,
          result: {},
        })),
      };
    });
    assert.equal(sent, 50, 'the server accepts at most 50 actions per push');
    assert.equal(flushed.remaining.length, 6, '49 accepted + one missing result kept + 5 not yet sent');
    assert.equal(flushed.summary.accepted, 49);
    assert.equal(flushed.summary.kept, 1);
    assert.match(flushed.summary.error || '', /did not return a result/i);
  });

  test('only network and 5xx failures are treated as retryable', () => {
    assert.equal(isRetryableError({ status: 0, code: 'NETWORK' }), true);
    assert.equal(isRetryableError({ status: 503 }), true);
    assert.equal(isRetryableError({ status: 401, code: 'UNAUTHORIZED' }), false);
    assert.equal(isRetryableError({ status: 400, code: 'VALIDATION_ERROR' }), false);
    assert.equal(isRetryableError(new Error('Location is off.')), false);
  });
});
