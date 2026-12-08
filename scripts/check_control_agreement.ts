/**
 * R4 (docs/erp-invariant-review-2026-11-29.md) — control-account agreement as
 * a check that runs outside a test.
 *
 * The invariant: for every control account (AR, AP, payroll payables, TDS/SSF,
 * employee advances and loans, lenders), the account balance equals the sum of
 * its party subledger entries. The write path already refuses a line that would
 * break it (`accounting.service.ts` requires the matching subledger type, the
 * active book and the party). What was missing was something that could be
 * asked the question after the fact: a posting path written later, a restore,
 * or a data repair could drift and every per-module test would still pass.
 *
 * This script asks it of the same rule the Control Account Agreement report
 * uses — `CONTROL_AGREEMENT_ROWS_SQL` is imported, not copied — over the whole
 * history rather than "as of today":
 *
 *   as of = GREATEST(latest POSTED journal date, latest subledger entry date)
 *
 * so a journal dated in the future is inside the window and the answer cannot
 * change just because the clock moved past midnight. Both sides are scoped the
 * same way: company-wide (`branch = NULL`) and then once per branch that has
 * any control-account activity, because a company-wide total can hide a branch
 * whose GL and subledger are both wrong in opposite directions.
 *
 *   npm run check:control-agreement             # human report; exit 1 on drift
 *   npm run check:control-agreement -- --json
 *   npm run check:control-agreement -- --as-of 2026-11-30
 *
 * Exit codes: 0 every control account agrees, 1 at least one disagrees,
 * 2 the check could not run (no database, bad argument).
 *
 * What it is not: a lock. It observes the committed ledger; it cannot stop a
 * posting that is in flight while it reads.
 */
import { testDatabaseConnectionString } from './dbTarget.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';
import { CONTROL_AGREEMENT_ROWS_SQL } from '../server/src/models/accounting.repo';

dotenv.config({ quiet: true });

/** Sub-cent differences are rounding, not drift; the report uses the same rule. */
const TOLERANCE = 0.005;

export interface Queryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

export interface ControlAgreementRow {
  accountId: string;
  code: string;
  name: string;
  subledgerType: string;
  /** The scope this row was read at: NULL is the company-wide sum. */
  branchId: string | null;
  glBalance: number;
  subledgerBalance: number;
  difference: number;
  status: 'RECONCILED' | 'DIFFERENCE';
}

export interface ControlAgreementScope {
  /** `company` or the branch id. */
  label: string;
  /** NULL for the company-wide sum. */
  branchId: string | null;
  rows: ControlAgreementRow[];
  mismatches: ControlAgreementRow[];
}

export interface ControlAgreementReport {
  asOf: string;
  scopes: ControlAgreementScope[];
  /** Every mismatching (scope, account) pair, flattened. */
  mismatches: ControlAgreementRow[];
  checkedAccounts: number;
}

/** The date both sides are compared at: the end of the recorded history. */
export const CONTROL_AGREEMENT_AS_OF_SQL = `SELECT GREATEST(
  (SELECT max(journal_date_ad) FROM gl_journals WHERE status = 'POSTED'),
  (SELECT max(entry_date_ad) FROM gl_subledger_entries)
)::text AS "asOf"`;

/**
 * Branches that carry control-account activity on either side. A branch whose
 * GL and subledger are both empty cannot drift, so it needs no row.
 */
export const CONTROL_AGREEMENT_BRANCHES_SQL = `SELECT DISTINCT l.branch_id AS "branchId"
FROM gl_journal_lines l
JOIN gl_accounts a ON a.id = l.account_id
WHERE a.is_control = TRUE
UNION
SELECT DISTINCT s.branch_id
FROM gl_subledger_entries s
JOIN gl_accounts a ON a.id = s.account_id
WHERE a.is_control = TRUE
ORDER BY 1`;

const money = (value: unknown): number => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) / 100 : 0;
};

export async function resolveControlAgreementAsOf(client: Queryable): Promise<string> {
  const { rows } = await client.query(CONTROL_AGREEMENT_AS_OF_SQL);
  const asOf = rows[0]?.asOf;
  if (asOf) return String(asOf);
  // An empty database has no history to compare at; CURRENT_DATE keeps the
  // report meaningful (every control account is 0 = 0) instead of failing.
  const today = await client.query('SELECT CURRENT_DATE::text AS today');
  return String(today.rows[0]?.today);
}

export async function controlAgreementRows(
  client: Queryable,
  asOf: string,
  branchId: string | null
): Promise<ControlAgreementRow[]> {
  const { rows } = await client.query(CONTROL_AGREEMENT_ROWS_SQL, [asOf, branchId]);
  return rows.map((row) => {
    const glBalance = money(row.glBalance);
    const subledgerBalance = money(row.subledgerBalance);
    const difference = money(glBalance - subledgerBalance);
    return {
      accountId: String(row.accountId),
      code: String(row.code),
      name: String(row.name),
      subledgerType: String(row.subledgerType || 'NONE'),
      branchId,
      glBalance,
      subledgerBalance,
      difference,
      status: Math.abs(difference) < TOLERANCE ? ('RECONCILED' as const) : ('DIFFERENCE' as const),
    };
  });
}

export async function controlAgreementReport(
  client: Queryable,
  options: { asOf?: string | null } = {}
): Promise<ControlAgreementReport> {
  const asOf = options.asOf || (await resolveControlAgreementAsOf(client));
  const branches = (await client.query(CONTROL_AGREEMENT_BRANCHES_SQL)).rows.map((row) => String(row.branchId));

  const scopes: ControlAgreementScope[] = [];
  const companyRows = await controlAgreementRows(client, asOf, null);
  scopes.push({
    label: 'company',
    branchId: null,
    rows: companyRows,
    mismatches: companyRows.filter((row) => row.status === 'DIFFERENCE'),
  });
  for (const branchId of branches) {
    const rows = await controlAgreementRows(client, asOf, branchId);
    scopes.push({
      label: branchId,
      branchId,
      rows,
      mismatches: rows.filter((row) => row.status === 'DIFFERENCE'),
    });
  }

  return {
    asOf,
    scopes,
    mismatches: scopes.flatMap((scope) => scope.mismatches),
    checkedAccounts: companyRows.length,
  };
}

export function controlAgreementExitCode(report: ControlAgreementReport): number {
  return report.mismatches.length === 0 ? 0 : 1;
}

/** One line per scope that agrees; one line per drifted (scope, account). */
export function formatControlAgreementReport(report: ControlAgreementReport): string {
  const lines: string[] = [];
  for (const scope of report.scopes) {
    const where = scope.branchId === null ? 'company-wide' : `branch ${scope.branchId}`;
    if (scope.mismatches.length === 0) {
      lines.push(
        `OK   ${where}: ${scope.rows.length} control account${scope.rows.length === 1 ? '' : 's'} agree as of ${report.asOf}`
      );
      continue;
    }
    for (const row of scope.mismatches) {
      lines.push(
        `FAIL ${where}: control account ${row.code} ${row.name} — GL ${row.glBalance.toFixed(2)} ≠ ` +
          `subledger ${row.subledgerBalance.toFixed(2)} (delta ${row.difference.toFixed(2)})`
      );
    }
  }
  lines.push(
    report.mismatches.length === 0
      ? `Control accounts agree (${report.checkedAccounts} checked as of ${report.asOf}).`
      : `${report.mismatches.length} control-account mismatch${report.mismatches.length === 1 ? '' : 'es'} as of ${report.asOf}.`
  );
  return lines.join('\n');
}

interface Options {
  json: boolean;
  asOf: string | null;
  done?: boolean;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { json: false, asOf: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--as-of') {
      const value = argv[++i] || '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new Error('--as-of requires a date in YYYY-MM-DD form');
      }
      options.asOf = value;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: npm run check:control-agreement -- [--json] [--as-of YYYY-MM-DD]\n' +
          'Exit 0 when every control account equals its party subledger, 1 on drift, 2 when it cannot run.\n'
      );
      options.done = true;
      return options;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`check:control-agreement: ${(error as Error).message}\n`);
    return 2;
  }
  if (options.done) return 0;

  const connectionString = testDatabaseConnectionString();
  if (!connectionString) {
    process.stderr.write('check:control-agreement: DATABASE_URL is not set, so there is no ledger to check.\n');
    return 2;
  }

  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    const report = await controlAgreementReport(client, { asOf: options.asOf });
    process.stdout.write(
      options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatControlAgreementReport(report)}\n`
    );
    return controlAgreementExitCode(report);
  } catch (error) {
    process.stderr.write(`check:control-agreement: ${(error as Error).message}\n`);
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
