/**
 * Database-exclusive suites — the ones whose subject IS the database, not rows.
 *
 * Every test file runs in its own process and several run at once against ONE
 * database (a shard owns a database, not a file). That is safe for a suite that
 * keeps to the rows it created. It is not safe for a suite that acts on the
 * database as a whole, because a neighbour is doing the same:
 *
 *   - a backup/restore drill counts the live tables and compares the dump
 *     against them, so a neighbour inserting or deleting a single row between
 *     the two reads turns a green drill into
 *     `[restore:verify] MISMATCH: table audit_logs: expected 59 rows, found 72`;
 *   - closing a ledger period for a key a neighbour also posts into fails that
 *     neighbour's posting with "Accounting period 2026-12 is closed. Reopen it
 *     before posting." — the period row and the fiscal year are shared state;
 *   - TRUNCATE of a shared table takes a lock that deadlocks with a neighbour's
 *     journal cleanup, and the API reports the victim as a 500 "The database
 *     refused this change".
 *
 * Node's --test-concurrency applies to a whole invocation, so exclusivity cannot
 * be expressed for one file inside a run: the runner starts these files first,
 * one at a time, and only begins the parallel phase once they are done. A shard
 * therefore has a serial head and a parallel body, and no neighbouring process
 * exists while a global-scope suite runs.
 *
 * This list is not a preference — it is the set of suites that do one of the
 * GLOBAL_SCOPE_OPERATIONS below. tests/dbExclusive.guard.test.ts scans tests/
 * for those operations and fails when a file is missing here, so a new suite
 * cannot quietly re-introduce the collision.
 */
export const DB_EXCLUSIVE_FILES = [
  'tests/acc5OrganisationBoundary.api.test.ts', // closes a period, then reopens it
  'tests/accounting.api.test.ts', // closes and reopens a ledger period
  'tests/backupScript.test.ts', // dumps the live database and counts its rows
  'tests/budgetVariance.api.test.ts', // closes the periods it compares
  'tests/cashFlowForecast.api.test.ts', // closes a period before forecasting
  'tests/disasterRecoveryRunbook.test.ts', // runs the runbook's live-database steps
  'tests/fixedAssetAccounting.api.test.ts', // balance reads deadlock with a neighbour's partition DDL
  'tests/inventoryCoverage.api.test.ts', // closes a period to prove coverage stops
  'tests/lenders.api.test.ts', // closes and reopens a ledger period
  'tests/payrollAccounting.api.test.ts', // closes a period around the payroll run
  'tests/readModels.test.ts', // truncates a shared table, closes a fiscal year
  'tests/recurringClose.api.test.ts', // creates, closes and reopens shared periods
  'tests/restoreDrill.test.ts', // restores a dump and verifies the live counts
  'tests/restoreScript.test.ts', // dumps the live database, restores, compares rows
  'tests/setupGuard.test.ts', // refuses a live database without --yes
  'tests/stockAccounting.api.test.ts', // closes and reopens a ledger period
  'tests/vatReturn.api.test.ts', // closes a period to file a VAT return, then reopens it
];

/**
 * The operations that make a suite database-exclusive, as source patterns.
 * Deliberately narrow: each one is an operation a neighbour observes, not merely
 * a mention of a shared table.
 */
export const GLOBAL_SCOPE_OPERATIONS = [
  {
    name: 'dumps, restores or verifies the live database',
    pattern: /scripts[\\/](?:backup|restore)\.sh|\bpg_dump\b|\bpg_restore\b/,
  },
  {
    name: 'truncates a shared table',
    pattern: /TRUNCATE\s+(?!t['"])/,
  },
  {
    name: 'closes or reopens a ledger period',
    pattern: /\/api\/accounting\/periods[^\n]*\/(?:close|reopen)|periods\/\$\{[^}]*\}\/(?:close|reopen)/,
  },
  {
    name: 'flips a fiscal year open, closed or current',
    pattern: /UPDATE\s+fiscal_years\s+SET\s+is_(?:closed|current)/i,
  },
];

/**
 * Test files that perform a global-scope operation without being listed.
 * Returns `[{ file, operations }]` for the guard to report.
 */
export function findUnclassifiedGlobalScopeFiles(root, readDir, readFile) {
  const listed = new Set(DB_EXCLUSIVE_FILES);
  const unclassified = [];
  for (const name of readDir(root)) {
    if (!name.endsWith('.test.ts')) continue;
    const file = `tests/${name}`;
    const source = readFile(`${root}/tests/${name}`);
    // The scanner's own test carries the operation patterns as fixtures, so
    // scanning it would be circular — but nothing else may import this module to
    // escape the scan, which is why the rule is the import, not a filename.
    if (source.includes('scripts/testDbExclusive.mjs')) continue;
    const operations = GLOBAL_SCOPE_OPERATIONS.filter(({ pattern }) => pattern.test(source)).map(
      ({ name: operation }) => operation
    );
    if (operations.length > 0 && !listed.has(file)) unclassified.push({ file, operations });
  }
  return unclassified;
}

/** Split a run's file list into its serial head and its parallel body. */
export function partitionDbExclusive(files) {
  const exclusive = new Set(DB_EXCLUSIVE_FILES);
  return {
    exclusive: files.filter((file) => exclusive.has(file)),
    parallel: files.filter((file) => !exclusive.has(file)),
  };
}
