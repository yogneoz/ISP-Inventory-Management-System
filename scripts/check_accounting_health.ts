/**
 * Scheduled production accounting health check.
 *
 * Runs the two read-only accounting guards that today live only in screens and
 * CLI commands:
 *   1. control-account agreement (GL balance equals the party subledger, per
 *      control account, company-wide and per branch);
 *   2. accounting outbox backlog (owed rows, failed rows, and parked rows at
 *      the 10-attempt cap).
 *
 * Any mismatch or any owed outbox row is an incident. On an incident the script
 * posts a JSON alert to ALERT_WEBHOOK_URL (Slack-compatible incoming webhook or
 * any endpoint that accepts `{ "text": ... }`) and exits 1. A check that cannot
 * run exits 2 and also tries to alert. A healthy ledger and empty outbox exit 0
 * with no alert.
 *
 *   npm run check:accounting-health
 *   npm run check:accounting-health -- --json
 *   npm run check:accounting-health -- --as-of 2026-12-31 --no-alert
 *
 * Environment:
 *   DATABASE_URL        the ledger database to read (required)
 *   ALERT_WEBHOOK_URL   webhook for failure alerts (required to notify anyone)
 *
 * Exit codes: 0 healthy, 1 incidents found, 2 the check could not run.
 */
import { testDatabaseConnectionString } from './dbTarget.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  controlAgreementReport,
  formatControlAgreementReport,
  type ControlAgreementReport,
  type Queryable,
} from './check_control_agreement';
import { OUTBOX_MONITOR_COUNTS_SQL } from '../server/src/models/accountingOutbox.repo';

dotenv.config({ quiet: true });

export interface OutboxHealth {
  owed: number;
  failed: number;
  parked: number;
}

export interface AccountingHealthResult {
  checkedAt: string;
  asOf: string;
  controlAgreement: ControlAgreementReport;
  outbox: OutboxHealth;
  healthy: boolean;
  incidents: string[];
}

export interface AlertPayload {
  text: string;
  incidents: string[];
  asOf: string;
  checkedAt: string;
}

/** Read the control-account agreement and outbox counts and classify health. */
export async function collectAccountingHealth(
  client: Queryable,
  options: { asOf?: string | null; now?: Date } = {}
): Promise<AccountingHealthResult> {
  const report = await controlAgreementReport(client, { asOf: options.asOf || null });
  const counts = (await client.query(OUTBOX_MONITOR_COUNTS_SQL, [null])).rows[0] || {};
  const outbox: OutboxHealth = {
    owed: Number(counts.owed || 0),
    failed: Number(counts.failed || 0),
    parked: Number(counts.parked || 0),
  };
  const incidents: string[] = [];
  for (const mismatch of report.mismatches) {
    const scope = mismatch.branchId === null ? 'company-wide' : `branch ${mismatch.branchId}`;
    incidents.push(
      `Control account ${mismatch.code} ${mismatch.name} (${scope}) differs by ${mismatch.difference.toFixed(2)} ` +
        `(GL ${mismatch.glBalance.toFixed(2)} vs subledger ${mismatch.subledgerBalance.toFixed(2)})`
    );
  }
  if (outbox.owed > 0) {
    incidents.push(
      `Accounting outbox has ${outbox.owed} owed row(s): ${outbox.failed} failed, ${outbox.parked} parked at 10 attempts`
    );
  }
  return {
    checkedAt: (options.now || new Date()).toISOString(),
    asOf: report.asOf,
    controlAgreement: report,
    outbox,
    healthy: incidents.length === 0,
    incidents,
  };
}

export function buildAlertPayload(result: AccountingHealthResult): AlertPayload {
  const lines = [
    'Accounting health check FAILED',
    `Checked: ${result.checkedAt} (ledger as of ${result.asOf})`,
    `Control accounts: ${result.controlAgreement.mismatches.length} mismatch(es)`,
    `Outbox: ${result.outbox.owed} owed, ${result.outbox.failed} failed, ${result.outbox.parked} parked at 10 attempts`,
    ...result.incidents.map((incident) => `- ${incident}`),
    'Action: open Finance -> Posting Rules for the outbox, and run npm run check:control-agreement for the full control report.',
  ];
  return {
    text: lines.join('\n'),
    incidents: result.incidents,
    asOf: result.asOf,
    checkedAt: result.checkedAt,
  };
}

/** POST one JSON payload to the alert webhook. */
export async function postAlert(
  webhookUrl: string,
  payload: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<void> {
  const response = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).slice(0, 300);
    throw new Error(`alert webhook answered HTTP ${response.status}${body ? `: ${body}` : ''}`);
  }
}

export function formatHealthReport(result: AccountingHealthResult): string {
  const lines = [formatControlAgreementReport(result.controlAgreement)];
  lines.push(
    result.outbox.owed === 0
      ? `OK   accounting outbox is empty (0 owed, ${result.outbox.failed} failed, ${result.outbox.parked} parked)`
      : `FAIL accounting outbox: ${result.outbox.owed} owed, ${result.outbox.failed} failed, ${result.outbox.parked} parked at 10 attempts`
  );
  lines.push(
    result.healthy
      ? 'Accounting health check passed.'
      : `Accounting health check failed with ${result.incidents.length} incident(s).`
  );
  return lines.join('\n');
}

interface Options {
  json: boolean;
  asOf: string | null;
  noAlert: boolean;
  done?: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { json: false, asOf: null, noAlert: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--no-alert') options.noAlert = true;
    else if (arg === '--as-of') {
      const value = argv[++i] || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new Error('--as-of requires a date in YYYY-MM-DD form');
      }
      options.asOf = value;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: npm run check:accounting-health -- [--json] [--as-of YYYY-MM-DD] [--no-alert]\n' +
          'Exit 0 when control accounts agree and the outbox is empty, 1 on an incident, 2 when it cannot run.\n'
      );
      options.done = true;
      return options;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function attemptAlert(
  webhookUrl: string | null,
  payload: unknown,
  noAlert: boolean,
  label: string
): Promise<void> {
  if (noAlert) return;
  if (!webhookUrl) {
    process.stderr.write(`check:accounting-health: ALERT_WEBHOOK_URL is not set; no alert was sent for ${label}.\n`);
    return;
  }
  try {
    await postAlert(webhookUrl, payload);
    process.stdout.write('Alert sent to ALERT_WEBHOOK_URL.\n');
  } catch (error) {
    process.stderr.write(`check:accounting-health: alert delivery failed: ${(error as Error).message}\n`);
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`check:accounting-health: ${(error as Error).message}\n`);
    return 2;
  }
  if (options.done) return 0;

  const webhookUrl = (process.env.ALERT_WEBHOOK_URL || '').trim() || null;
  const connectionString = testDatabaseConnectionString();
  if (!connectionString) {
    const message = 'DATABASE_URL is not set, so there is no ledger to check.';
    process.stderr.write(`check:accounting-health: ${message}\n`);
    await attemptAlert(webhookUrl, { text: `Accounting health check could not run: ${message}` }, options.noAlert, 'a configuration error');
    return 2;
  }

  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    const result = await collectAccountingHealth(client, { asOf: options.asOf });
    process.stdout.write(
      options.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatHealthReport(result)}\n`
    );
    if (result.healthy) return 0;
    await attemptAlert(webhookUrl, buildAlertPayload(result), options.noAlert, 'the failed check');
    return 1;
  } catch (error) {
    const message = (error as Error).message;
    process.stderr.write(`check:accounting-health: ${message}\n`);
    await attemptAlert(
      webhookUrl,
      { text: `Accounting health check could not run: ${message}` },
      options.noAlert,
      'the check error'
    );
    return 2;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main().then((code) => {
    process.exitCode = code;
  });
}
