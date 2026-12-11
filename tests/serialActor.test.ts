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
import {
  buildQuarantineHistoryEntry,
  buildQuarantineReversalHistoryEntry,
} from '../server/src/services/damage.service';
import { operationHistoryEntry } from '../server/src/services/serialOperationLifecycle.service';
import { purchaseRegisterHistoryEntry } from '../server/src/services/serialRegister.service';
import {
  salesInvoiceCancelHistoryEntry,
  salesReturnCancelHistoryEntry,
  salesReturnHistoryEntry,
} from '../server/src/services/serialSalesHistory.service';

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

test('a goods receipt records who received the units', () => {
  const inv = { id: 'pinv-1', invoiceNumber: 'PI-2083-0001' };
  const inside = runWithSerialActor('Sita Rai', () => purchaseRegisterHistoryEntry(inv, '2026-12-11'));
  assert.equal(inside.by, 'Sita Rai');
  assert.equal(inside.status, 'IN_STOCK');
  assert.equal(inside.sourceType, 'PURCHASE');

  const outside = purchaseRegisterHistoryEntry(inv, '2026-12-11');
  assert.equal('by' in outside, false);
});

test('a sales return and its cancellation record who posted them', () => {
  const ret = {
    id: 'sret-1',
    returnNumber: 'SR-2083-0001',
    returnDateAD: '2026-12-11',
    invoiceNumber: 'INV-2083-0001',
  };
  const invoice = { id: 'si-1', invoiceNumber: 'INV-2083-0001' };

  const inside = runWithSerialActor('Ram Shrestha', () => [
    salesReturnHistoryEntry(ret),
    salesInvoiceCancelHistoryEntry(invoice, '2026-12-11', 'wrong customer'),
    salesReturnCancelHistoryEntry(ret, '2026-12-12'),
  ]);
  assert.deepEqual(inside.map((entry) => entry.by), ['Ram Shrestha', 'Ram Shrestha', 'Ram Shrestha']);
  assert.deepEqual(
    inside.map((entry) => [entry.status, entry.sourceType]),
    [
      ['IN_STOCK', 'SALES_RETURN'],
      ['IN_STOCK', 'SALES_INVOICE_CANCELLED'],
      ['SOLD', 'SALES_RETURN_CANCELLED'],
    ]
  );

  // Outside a request the same builders name nobody, and the key is absent so
  // the register has nothing to print.
  const outside = [
    salesReturnHistoryEntry(ret),
    salesInvoiceCancelHistoryEntry(invoice, '2026-12-11', null),
    salesReturnCancelHistoryEntry(ret, '2026-12-12'),
  ];
  for (const entry of outside) {
    assert.equal('by' in entry, false, `${entry.sourceType} recorded an actor with no request`);
  }
});

test('a damage reversal records who put the units back', () => {
  const inside = runWithSerialActor('Ram Shrestha', () =>
    buildQuarantineReversalHistoryEntry({ id: 'sop-1' }, 'Restored — damage reversed', '2026-12-12')
  );
  assert.equal(inside.status, 'IN_STOCK');
  assert.equal(inside.sourceType, 'DAMAGE_REVERSED');
  assert.equal(inside.by, 'Ram Shrestha');

  const outside = buildQuarantineReversalHistoryEntry({ id: 'sop-1' }, 'Restored', '2026-12-12');
  assert.equal('by' in outside, false);
});
