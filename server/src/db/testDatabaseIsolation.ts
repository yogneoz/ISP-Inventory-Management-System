/**
 * Refuses a test file that would reach the development database.
 *
 * `scripts/run_tests.mjs` resolves a separate test database and hands it to
 * every test process. A bare `npx tsx --test tests/foo.test.ts` bypasses that
 * runner and loads .env — which points DATABASE_URL at the database the
 * application is using. The suite truncates, closes periods and purges
 * journals, so that fall-through can destroy real data. server/db.ts calls this
 * before it builds a pool: the one module every database-touching suite loads.
 *
 * Two kinds of process must keep running through it: a server boot a suite
 * spawns (its entry point is not a test file — it prints its own FATAL line) and
 * a suite that clears its URL to prove the fail-closed path (no pool, nothing to
 * protect). Hence: only a test-file entry point with a configured URL is judged.
 */

const TEST_FILE_ENTRY = /\.test\.[cm]?[jt]sx?$/;

const clean = (value: string | undefined): string =>
  String(value || '').trim().replace(/^["']|["']$/g, '');

function databaseNameOf(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ''));
  } catch {
    return url;
  }
}

/** Same server and role, whatever database each URL names. */
export function sameServer(a: string | undefined, b: string | undefined): boolean {
  const left = clean(a);
  const right = clean(b);
  if (!left || !right) return false;
  try {
    const one = new URL(left);
    const two = new URL(right);
    return (
      one.hostname.toLowerCase() === two.hostname.toLowerCase() &&
      one.port === two.port &&
      one.username === two.username
    );
  } catch {
    return false;
  }
}

/**
 * A database named like a test database (`inventory_budget_variance_test`, …).
 * Several DB-exclusive suites create one per run so their all-branch reads
 * cannot see a neighbour's rows; that is still isolation, not the dev database.
 */
export function isTestDatabaseName(name: string): boolean {
  return /(^|[_-])test($|[_-])/i.test(String(name || ''));
}

/**
 * Same server, port, role and database. The query string is ignored: the test
 * URL carries `options=-c inventory.allow_ledger_purge=on` and that must not
 * read as a different database.
 */
export function sameDatabase(a: string | undefined, b: string | undefined): boolean {
  const left = clean(a);
  const right = clean(b);
  if (!left || !right) return false;
  try {
    const one = new URL(left);
    const two = new URL(right);
    return (
      one.hostname.toLowerCase() === two.hostname.toLowerCase() &&
      one.port === two.port &&
      decodeURIComponent(one.pathname.replace(/^\/+/, '')) ===
        decodeURIComponent(two.pathname.replace(/^\/+/, '')) &&
      one.username === two.username
    );
  } catch {
    return left === right;
  }
}

const runnerInstructions = (declaredName: string): string =>
  [
    `Refusing to run this test file against the development database (${declaredName}).`,
    '',
    'Tests must never write to, truncate or close periods on the database the',
    'application is using. Run the suite through the runner:',
    '',
    '  npm test',
    '',
    'It resolves TEST_DATABASE_URL (or derives `<database>_test`), provisions',
    'that database from scripts/schema.sql, and points every test process at it.',
    '',
    'For a single file, point the process at the test database yourself:',
    '  export TEST_DATABASE_URL="postgres://user:password@host:5432/inventory_db_test"',
    '  DATABASE_URL="$TEST_DATABASE_URL" npx tsx --test tests/<file>.test.ts',
    '',
    '(`npm test` also adds the ledger-purge startup option the teardown needs.)',
  ].join('\n');

export function assertTestDatabaseIsolation(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  declaredDevUrl?: string
): void {
  if (!TEST_FILE_ENTRY.test(argv[1] ?? '')) return;
  const key = env.DATABASE_WRITE_URL
    ? 'DATABASE_WRITE_URL'
    : env.DATABASE_URL
      ? 'DATABASE_URL'
      : null;
  if (!key) return; // a fail-closed suite deliberately clears the URL
  const current = env[key] as string;
  const declared = clean(declaredDevUrl);
  const testUrl = clean(env.TEST_DATABASE_URL);

  if (declared && sameDatabase(current, declared)) {
    throw new Error(runnerInstructions(databaseNameOf(declared)));
  }
  const throwaway =
    Boolean(testUrl) &&
    sameServer(testUrl, current) &&
    isTestDatabaseName(databaseNameOf(current));
  if (testUrl && !sameDatabase(testUrl, current) && !throwaway) {
    throw new Error(
      [
        `TEST_DATABASE_URL (${databaseNameOf(testUrl)}) and ${key} (${databaseNameOf(current)}) name different databases.`,
        '',
        'The process must connect where the harness provisioned it:',
        '  DATABASE_URL="$TEST_DATABASE_URL" npx tsx --test tests/<file>.test.ts',
        '',
        'Only a suite-owned throwaway database (`…_test`) on the same server is',
        'accepted in place of the resolved test database.',
      ].join('\n')
    );
  }
}
