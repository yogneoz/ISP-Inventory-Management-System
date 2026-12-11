/**
 * Serial movements record who made them.
 *
 * The register's drill-down prints "Action By: …" from the movement's own
 * history entry. That means the entry has to carry the actor, and it must
 * carry it on every path that moves a serial — a sale, a custody move, a damage
 * write-off and a stock operation — not only on a deployment.
 *
 * The actor comes from the request (services/serialActor.ts). These tests run
 * each builder inside a request context and then outside one, because outside a
 * request there is nobody to name and the entry must stay silent rather than
 * borrow a name from somewhere else.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runWithSerialActor, serialActor, serialActorOf } from '../server/src/services/serialActor';
import { custodyHistoryEntry } from '../server/src/services/serialCustody.service';
import { buildQuarantineHistoryEntry } from '../server/src/services/damage.service';
import { operationHistoryEntry } from '../server/src/services/serialOperationLifecycle.service';

const op = {
  id: 'sop-1',
  type: 'PULLOUT',
  branchId: 'br-1',
  referenceNumber: 'PO-2083-0001',
  dateAD: '2026-12-11',
} as any;

function entries(json: string | any): any[] {
  return typeof json === 'string' ? JSON.parse(json) : [json];
}

test('a custody move records the person who issued or returned the unit', () => {
  for (const status of ['IN_CUSTODY', 'IN_STOCK', 'CUSTOMER_ASSIGNED']) {
    const [entry] = entries(
      runWithSerialActor('Sita Rai', () =>
        custodyHistoryEntry(status, 'WORK_ORDER', 'wo-1', '2026-12-11', 'Moved on work order WO-1')
      )
    );
    assert.equal(entry.status, status);
    assert.equal(entry.by, 'Sita Rai');
  }
});

test('a damage write-off records who marked the unit damaged', () => {
  const entry = runWithSerialActor('Ram Shrestha', () => buildQuarantineHistoryEntry(op)) as any;
  assert.equal(entry.status, 'DAMAGED');
  assert.equal(entry.sourceType, 'DAMAGE');
  assert.equal(entry.by, 'Ram Shrestha');
});

test('a stock operation records who posted it', () => {
  const [entry] = entries(
    runWithSerialActor('Ram Shrestha', () =>
      operationHistoryEntry('IN_TRANSIT', op, '2026-12-11', 'Issued by stock operation PO-2083-0001 (PULLOUT)')
    )
  );
  assert.equal(entry.status, 'IN_TRANSIT');
  assert.equal(entry.sourceType, 'STOCK_OP');
  assert.equal(entry.by, 'Ram Shrestha');
});

test('outside a request no movement invents an actor', () => {
  assert.equal(serialActor(), undefined);
  const [custody] = entries(custodyHistoryEntry('IN_CUSTODY', 'WORK_ORDER', 'wo-1', '2026-12-11', 'Issued'));
  const damage = buildQuarantineHistoryEntry(op) as any;
  const [operation] = entries(operationHistoryEntry('IN_TRANSIT', op, '2026-12-11', 'Issued'));
  for (const entry of [custody, damage, operation]) {
    assert.equal('by' in entry, false, `${entry.status} recorded an actor with no request`);
  }
});

test('a blank principal records no actor and the label falls back to the email', () => {
  runWithSerialActor('   ', () => {
    const [entry] = entries(custodyHistoryEntry('IN_CUSTODY', 'WORK_ORDER', 'wo-1', '2026-12-11', 'Issued'));
    assert.equal('by' in entry, false);
  });
  assert.equal(serialActorOf({ name: '  ', email: 'sita@example.com' }), 'sita@example.com');
  assert.equal(serialActorOf({ name: 'Sita Rai', email: 'sita@example.com' }), 'Sita Rai');
  assert.equal(serialActorOf(null), undefined);
});
