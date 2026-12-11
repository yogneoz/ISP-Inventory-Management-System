/**
 * Serial Log Register — the "in use" lines.
 *
 * A serial that a deployment put in service must show which customer, which POP
 * location and what remarks the operator typed when the unit went out. The
 * first two are on serial_log only partly (the customer is), so the register
 * merges the fixed-asset deployment row into the page it already has. These
 * tests pin the display rules without a database:
 *
 * - a deployed serial gains the POP location and the remarks;
 * - the register's own customer name wins over the deployment fallback (a sale
 *   names its customer on the invoice, and that attribution must not be
 *   replaced by the last deployment that carried the serial);
 * - a serial with no deployment comes back untouched — every shelf unit would
 *   otherwise grow an empty "POP:" line;
 * - one lookup per page, matched case- and space-insensitively.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attachSerialUsage,
  mergeSerialUsage,
  type SerialLogUsageExecutor,
  type SerialUsageFields,
} from '../server/src/services/serialLogUsage.service';

/** A register row as the merge sees it: an identity plus the usage fields. */
type RegisterRow = SerialUsageFields & { id: string; deviceSerial: string };

function usage(over: Record<string, unknown> = {}) {
  return {
    serialKey: 'sn-a',
    usageCustomerName: 'Pokhara Customer 03',
    popLocationName: 'Pokhara Branch — POP Server Room',
    remarks: 'Installed on the second floor, port 4',
    ...over,
  };
}

test('a deployed serial carries its customer, POP location and remarks', () => {
  const [row] = mergeSerialUsage<RegisterRow>([{ id: 'sl-1', deviceSerial: 'SN-A' }], [usage()]);
  assert.equal(row.customerName, 'Pokhara Customer 03');
  assert.equal(row.popLocationName, 'Pokhara Branch — POP Server Room');
  assert.equal(row.remarks, 'Installed on the second floor, port 4');
});

test("the register's own customer name wins over the deployment fallback", () => {
  const [row] = mergeSerialUsage<RegisterRow>(
    [{ id: 'sl-2', deviceSerial: 'SN-A', customerName: 'Sold-to Customer' }],
    [usage()]
  );
  assert.equal(row.customerName, 'Sold-to Customer', 'the sale attribution is not overwritten');
  assert.equal(row.popLocationName, 'Pokhara Branch — POP Server Room', 'the location still lands');
});

test('a serial with no deployment comes back untouched', () => {
  const row: RegisterRow = { id: 'sl-3', deviceSerial: 'SN-B' };
  const [out] = mergeSerialUsage<RegisterRow>([row], [usage()]);
  assert.deepEqual(out, row);
  assert.equal('popLocationName' in out, false, 'no phantom usage line on a shelf unit');
  assert.equal('remarks' in out, false);
});

test('one lookup per page, matched case- and space-insensitively', async () => {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query: SerialLogUsageExecutor = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [usage({ serialKey: 'sn-a' })] };
  };

  const rows = await attachSerialUsage<RegisterRow>(
    [
      { id: 'sl-1', deviceSerial: '  sn-A ' },
      { id: 'sl-2', deviceSerial: '' },
    ],
    query
  );

  assert.equal(calls.length, 1, 'a page costs one lookup, whatever its size');
  assert.deepEqual(calls[0].params, [['sn-a']], 'blank serials are dropped and the rest are normalised');
  assert.match(calls[0].sql, /fixed_assets/, 'the usage lines come from the deployment register');
  assert.match(
    calls[0].sql,
    /customer_device_records/,
    'a CPE installed without a fixed asset still supplies the remarks'
  );
  assert.equal(rows[0].popLocationName, 'Pokhara Branch — POP Server Room');
  assert.equal(rows[1].popLocationName, undefined);

  await attachSerialUsage([], query);
  assert.equal(calls.length, 1, 'an empty page issues no query');
});
