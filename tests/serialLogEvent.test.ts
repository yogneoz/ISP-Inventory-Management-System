/**
 * Serial Log Register drill-down — which movement says what.
 *
 * The register row carries the customer, the POP site and the deployment
 * remarks once. The drill-down lists the movements, so every line must decide
 * whether those facts belong to it: a customer only on the assignment or sale
 * that handed the unit over, a POP site only on the POP installation, remarks
 * only on a deployment, and an actor only when the movement recorded one (the
 * register shows nothing rather than naming the wrong person).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SerialLog, SerialLogEntry } from '../client/src/types';
import {
  eventPutUnitAtPop,
  eventPutUnitWithCustomer,
  serialLogEventUse,
} from '../client/src/utils/serialLogEvent';

const device: Pick<SerialLog, 'customerName' | 'popLocationName' | 'remarks'> = {
  customerName: 'Kathmandu Customer 02',
  popLocationName: 'Kathmandu (Head Office) — POP Server Room',
  remarks: 'POP rack A, U12 — uplink to the core switch.',
};

function event(over: Partial<SerialLogEntry> = {}): SerialLogEntry {
  return { status: 'IN_STOCK', sourceType: 'PURCHASE', dateAD: '2025-08-05', ...over };
}

test('a sale names the customer and never claims the POP site', () => {
  const sale = serialLogEventUse(event({ status: 'SOLD', sourceType: 'SALE', dateAD: '2025-11-15' }), device);
  assert.equal(sale.customer, 'Kathmandu Customer 02');
  assert.equal(sale.popLocationName, undefined);

  // A customer deployment writes the ASSET status into the entry.
  const deployed = serialLogEventUse(
    event({ status: 'ASSIGNED_TO_CUSTOMER', sourceType: 'FIXED_ASSET' }),
    device
  );
  assert.equal(deployed.customer, 'Kathmandu Customer 02');
  assert.equal(deployed.popLocationName, undefined);
});

test('a POP installation names the site and carries the deployment remarks', () => {
  // The deploy writes the asset status (ASSIGNED_TO_LOCATION); a later custody
  // or repair move can carry the serial status. Both name the same site.
  for (const status of ['POP_LOCATION_ASSIGNED', 'ASSIGNED_TO_LOCATION']) {
    const use = serialLogEventUse(event({ status, sourceType: 'FIXED_ASSET' }), device);
    assert.equal(use.popLocationName, 'Kathmandu (Head Office) — POP Server Room');
    assert.equal(use.remarks, 'POP rack A, U12 — uplink to the core switch.');
    assert.equal(use.customer, undefined);
  }
});

test('a purchase or a shelf move shows none of the usage facts', () => {
  for (const entry of [event(), event({ status: 'RETURNED', sourceType: 'RETURN' })]) {
    const use = serialLogEventUse(entry, device);
    assert.deepEqual(use, { customer: undefined, popLocationName: undefined, remarks: undefined, by: undefined });
  }
  assert.equal(eventPutUnitWithCustomer(event()), false);
  assert.equal(eventPutUnitAtPop(event()), false);
});

test('the actor shows only when the movement recorded one', () => {
  assert.equal(serialLogEventUse(event({ status: 'SOLD', sourceType: 'SALE' }), device).by, undefined);
  assert.equal(serialLogEventUse(event({ status: 'SOLD', sourceType: 'SALE', by: 'sita.rai' }), device).by, 'sita.rai');
  assert.equal(serialLogEventUse(event({ status: 'SOLD', sourceType: 'SALE', by: '   ' }), device).by, undefined);
});
