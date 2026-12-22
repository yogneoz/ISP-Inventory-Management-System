/**
 * Scheduled accounting health check — pure alert contract.
 *
 * The scheduled workflow runs `scripts/check_accounting_health.ts` daily against
 * the production ledger. These tests pin the parts that must not rot without a
 * database:
 *   1. a control-account mismatch or owed outbox row becomes an incident and
 *      produces an alert text naming the amount/count;
 *   2. a healthy result sends no alert (the script only calls attemptAlert for
 *      incidents);
 *   3. postAlert sends JSON `{ text }` and rejects a non-2xx webhook answer.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildAlertPayload,
  formatHealthReport,
  postAlert,
  type AccountingHealthResult,
} from '../scripts/check_accounting_health';

function healthyResult(): AccountingHealthResult {
  return {
    checkedAt: '2026-12-23T05:17:00.000Z',
    asOf: '2026-12-22',
    controlAgreement: {
      asOf: '2026-12-22',
      scopes: [{ label: 'company', branchId: null, rows: [], mismatches: [] }],
      mismatches: [],
      checkedAccounts: 3,
    },
    outbox: { owed: 0, failed: 0, parked: 0 },
    healthy: true,
    incidents: [],
  };
}

function failingResult(): AccountingHealthResult {
  const mismatch = {
    accountId: 'ar',
    code: '1200',
    name: 'Accounts Receivable',
    subledgerType: 'CUSTOMER',
    branchId: 'BR-A',
    glBalance: 1100,
    subledgerBalance: 1000,
    difference: 100,
    status: 'DIFFERENCE' as const,
  };
  return {
    checkedAt: '2026-12-23T05:17:00.000Z',
    asOf: '2026-12-22',
    controlAgreement: {
      asOf: '2026-12-22',
      scopes: [{ label: 'BR-A', branchId: 'BR-A', rows: [mismatch], mismatches: [mismatch] }],
      mismatches: [mismatch],
      checkedAccounts: 3,
    },
    outbox: { owed: 2, failed: 1, parked: 1 },
    healthy: false,
    incidents: [
      'Control account 1200 Accounts Receivable (branch BR-A) differs by 100.00 (GL 1100.00 vs subledger 1000.00)',
      'Accounting outbox has 2 owed row(s): 1 failed, 1 parked at 10 attempts',
    ],
  };
}

describe('accounting health alert contract', () => {
  test('a failing result builds one alert text with the mismatch, the outbox counts and the action', () => {
    const payload = buildAlertPayload(failingResult());
    assert.match(payload.text, /Accounting health check FAILED/);
    assert.match(payload.text, /as of 2026-12-22/);
    assert.match(payload.text, /Control account 1200 Accounts Receivable \(branch BR-A\) differs by 100\.00/);
    assert.match(payload.text, /Outbox: 2 owed, 1 failed, 1 parked at 10 attempts/);
    assert.match(payload.text, /Posting Rules/);
    assert.deepEqual(payload.incidents, failingResult().incidents);
  });

  test('a healthy result reports pass and has no incidents', () => {
    const result = healthyResult();
    assert.equal(result.healthy, true);
    assert.equal(result.incidents.length, 0);
    assert.match(formatHealthReport(result), /Accounting health check passed\./);
    assert.match(formatHealthReport(result), /accounting outbox is empty/);
  });

  test('the failing report names both the control mismatch and the outbox backlog', () => {
    const text = formatHealthReport(failingResult());
    assert.match(text, /FAIL branch BR-A: control account 1200 Accounts Receivable/);
    assert.match(text, /FAIL accounting outbox: 2 owed, 1 failed, 1 parked at 10 attempts/);
    assert.match(text, /failed with 2 incident\(s\)/);
  });

  test('postAlert sends JSON text to the webhook and rejects a non-2xx answer', async () => {
    const received: Array<{ body: any; method: string | undefined }> = [];
    let status = 200;
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        received.push({ body: JSON.parse(raw), method: req.method });
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const url = `http://127.0.0.1:${port}/hook`;
    try {
      await postAlert(url, buildAlertPayload(failingResult()));
      assert.equal(received.length, 1);
      assert.equal(received[0].method, 'POST');
      assert.match(received[0].body.text, /Accounting health check FAILED/);

      status = 500;
      await assert.rejects(() => postAlert(url, { text: 'again' }), /HTTP 500/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
