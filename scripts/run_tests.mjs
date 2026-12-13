/**
 * Runs the test suite with NODE_ENV forced to "test", then runs the
 * docs-count gate against THIS run's real suite size.
 *
 * Why NODE_ENV: the repo's .env sets NODE_ENV=development (needed for the
 * Vite dev server / helmet CSP bypass). dotenvx injects it when `tsx --test`
 * boots, which makes tests/httpHardening.test.ts false-fail because CSP is
 * intentionally disabled in development. Spawning tsx as a child process
 * with an explicit NODE_ENV=test environment keeps the .env file untouched
 * for dev while making `npm test` deterministic in any shell (npm, CI, IDE
 * runners). POSIX `NODE_ENV=test npm test` doesn't work in Windows shells,
 * and cross-env isn't a dependency — hence this runner.
 *
 * Why the docs-count gate lives here: only this runner sees the runner's own
 * summary line ("ℹ tests N") for the SAME run that just passed, so every
 * current-state test-count claim in README / handoff / SESSION_NOTES is
 * checked against a fresh number — no checked-in count file, no lag of one
 * run. The gate itself is scripts/docsTestCounts.ts; its classification
 * rules are unit-tested in tests/docsCounts.guard.test.ts.
 *
 * Why the annotation step lives here: a failing run has to be diagnosable from
 * the GitHub run page without downloading the job log (job logs need an
 * authenticated API request). On the runner — and only there — a non-zero suite
 * exit hands this run's captured output to scripts/ciTestAnnotations.ts, which
 * prints `::error` annotations per failing test plus a job-summary table. The
 * exit status stays the suite's own.
 */
import { testDatabaseConnectionString } from './dbTarget.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
import { shardFilesFor } from './testShardPlan.mjs';
import { partitionDbExclusive } from './testDbExclusive.mjs';
import { resolveTestDatabaseUrl } from './testDatabaseUrl.mjs';
import { ensureTestDatabase } from './testDatabase.mjs';
const root = path.resolve(__dirname, '..');

/**
 * Fixture cleanup deletes the test's own posted journals. The ACC-1b trigger
 * correctly refuses that on an application connection, so the test runner gives
 * only this child process a session-local bypass through the PostgreSQL
 * `options` startup parameter. Production and ordinary dev connections never
 * receive it; tests that need to prove the trigger still connect without it.
 */
function withLedgerPurgeBypass(connectionString) {
  if (!connectionString) return connectionString;
  try {
    const url = new URL(connectionString);
    const existing = url.searchParams.get('options') || '';
    if (existing.includes('inventory.allow_ledger_purge')) return connectionString;
    url.searchParams.set(
      'options',
      `${existing ? `${existing} ` : ''}-c inventory.allow_ledger_purge=on`
    );
    // URLSearchParams serializes spaces as '+'. node-postgres decodes that,
    // but libpq/psql/pg_dump pass it through literally ("+inventory...") and
    // reject the startup option. Emit %20 so every client reads the same URL.
    const query = url.searchParams.toString().replace(
      /(^|&)options=([^&]*)/,
      (_match, prefix, value) => `${prefix}options=${value.replace(/\+/g, '%20')}`
    );
    url.search = query;
    return url.toString();
  } catch {
    // A non-URL connection string is passed through unchanged; the trigger's
    // failure message explains how to opt a manual cleanup session in.
    return connectionString;
  }
}

/**
 * The environment EVERY child this runner spawns receives. One function, so the
 * spawn sites cannot disagree about which database a child talks to.
 *
 * Every helper that resolves its own target through scripts/dbTarget.mjs -- the
 * calendar seed, setup and backup/restore helpers -- ranks POSTGRES_DB above
 * DATABASE_URL. This process has loaded .env, whose POSTGRES_DB names the
 * DEVELOPMENT database, so passing that value through sent the seed to the
 * developer's own data instead of the database under test: a local `npm test`
 * started with no calendar in the test database and said nothing. The resolved
 * test database name therefore wins here, and the test URL replaces
 * DATABASE_URL / TEST_DATABASE_URL so every child reads one answer.
 *
 * @param {NodeJS.ProcessEnv} [base] the environment to build on
 * @param {{ databaseName?: string, url?: string }} [database] the resolved test database
 */
export function testChildEnv(base = process.env, database = {}) {
  const env = { ...base, NODE_ENV: 'test' };
  if (database && database.databaseName) env.POSTGRES_DB = database.databaseName;
  if (database && database.url) {
    env.DATABASE_URL = withLedgerPurgeBypass(database.url);
    // server/db.ts compares these two at import; they must name the same database.
    env.TEST_DATABASE_URL = database.url;
    if (base && base.DATABASE_WRITE_URL) {
      env.DATABASE_WRITE_URL = withLedgerPurgeBypass(database.url);
    }
  }
  return env;
}

/**
 * Which shard this run executes. CI sets TEST_SHARD; locally
 * `npm test -- --shard 2/6` names the same thing on the command line. Both go
 * through scripts/testShardPlan.json, so a local shard runs exactly the files
 * its CI shard runs instead of a second, drifting grouping.
 *
 * @param {string[]} [argv] the runner's own arguments
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} "" for a full run, otherwise "N/M"
 */
export function resolveShardSpec(argv = process.argv.slice(2), env = process.env) {
  let requested = '';
  let requestedOnCommandLine = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index]);
    if (arg === '--shard') {
      requestedOnCommandLine = true;
      requested = String(argv[index + 1] ?? '');
      index += 1;
    } else if (arg.startsWith('--shard=')) {
      requestedOnCommandLine = true;
      requested = arg.slice('--shard='.length);
    } else {
      throw new Error(`unknown test runner argument "${arg}" (only --shard N/M is accepted)`);
    }
  }
  // A flag with no value is a mistake, not a request for a full run.
  const spec = (requestedOnCommandLine ? requested : env.TEST_SHARD || '').trim();
  if (!spec) {
    if (requestedOnCommandLine) {
      throw new Error(`invalid shard "" (expected N/M with 1 <= N <= M)`);
    }
    return '';
  }
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(spec);
  if (!match || Number(match[1]) > Number(match[2])) {
    throw new Error(`invalid shard "${spec}" (expected N/M with 1 <= N <= M)`);
  }
  return spec;
}

async function main() {
  // The suite itself loads .env via dotenv; this runner must do the same before
  // it can add the test-only ledger-maintenance startup option to DATABASE_URL.
  // In CI DATABASE_URL is already in the environment, so config() is a no-op.
  dotenv.config({ path: path.join(root, '.env'), quiet: true });

  const isWindows = process.platform === 'win32';
  const npxCmd = isWindows ? 'npx.cmd' : 'npx';

  /**
   * The suite runs against its OWN database. The URL is resolved here and nowhere
   * else: TEST_DATABASE_URL when set, otherwise `<database>_test` derived from
   * DATABASE_URL. A URL that names the .env development database is refused, and
   * the resolved test URL — never the development one — is what every phase, the
   * hygiene snapshots and the docs gate receive.
   */
  const declaredEnv =
    dotenv.config({ path: path.join(root, '.env'), processEnv: {}, quiet: true }).parsed ?? {};
  let testDatabase;
  try {
    testDatabase = resolveTestDatabaseUrl({
      testUrl: process.env.TEST_DATABASE_URL,
      devUrl: testDatabaseConnectionString(),
      envFileDevUrl: declaredEnv.DATABASE_URL,
    });
  } catch (error) {
    console.error(`\ntest runner: ${error.message}\n`);
    process.exit(2);
  }

  const prepared = await ensureTestDatabase(testDatabase.url).catch((error) => {
    console.error(`\ntest runner: could not prepare the test database.\n${error.message}\n`);
    process.exit(2);
  });
  console.log(
    `test database: ${testDatabase.databaseName} (${testDatabase.source})` +
      (prepared.databaseCreated ? ' — created' : '') +
      (prepared.schemaApplied ? ' — schema applied from scripts/schema.sql' : '')
  );

  // The one environment every child below inherits: NODE_ENV=test, the resolved
  // test database as POSTGRES_DB, and the test URL in DATABASE_URL and
  // TEST_DATABASE_URL (see testChildEnv).
  const spawnEnv = testChildEnv(process.env, testDatabase);

  if (prepared.needsCalendar) {
    console.log('test database: seeding the bundled BS calendar (scripts/seedShardCalendar.ts)');
    const seed = spawnSync(
    npxCmd,
    ['tsx', 'scripts/seedShardCalendar.ts', '--db-url', testDatabase.url],
    {
      cwd: root,
      shell: isWindows,
      env: testChildEnv(spawnEnv, testDatabase),
      stdio: 'inherit',
    });
    if (seed.status !== 0) {
      console.error('test runner: the test database calendar seed failed; refusing to run the suite.');
      process.exit(seed.status ?? 2);
    }
  }

  /**
   * CI runs the suite in isolated matrix runners. Node's --test-shard partitions
   * TEST FILES (not individual subtests), so the docs-count gate cannot run here:
   * it would compare the docs against one shard's share of the suite. The workflow
   * sums every summary file and runs that gate once after all shards finish.
   * Local/unsharded `npm test` keeps the gate in this process.
   */
  const shard = (() => {
    try {
      return resolveShardSpec();
    } catch (error) {
      console.error(`test runner: ${error.message}`);
      process.exit(2);
    }
  })();
  // A per-test bound, so one stuck test fails by name instead of holding the
  // whole shard open until the job's own timeout cancels it with no annotation
  // (that is what happened to shard 5: every other shard finished in four
  // minutes while it sat at the 25-minute job limit). No test in the suite is
  // anywhere near this long — the slowest full shard is ~4 minutes in total.
  //
  // `--test-force-exit` was tried for the other half of the same shape (all tests
  // done, something still holding the loop open) and removed: it exits as soon as
  // the current callbacks finish, which cut the parallel run short — two shards
  // went red in a minute with only part of their tests executed.
  const suiteArgs = ['tsx', '--test', '--test-timeout=180000'];
  // Measurement mode. Node's --test-shard splits by file COUNT, so balancing the
  // shards needs real per-file numbers first; scripts/testDurationReporter.mjs
  // writes them for exactly this run and nothing else. A normal `npm test` is
  // unchanged.
  if (process.env.TEST_CONCURRENCY) {
    // Node runs test files in parallel (availableParallelism - 1 by default). On
    // this workstation every file shares one PostgreSQL, and the partition DDL a
    // file takes can exhaust the server's lock table when dozens are in flight
    // ("out of shared memory ... max_locks_per_transaction"), which aborts
    // unrelated suites. A measuring run therefore asks for a smaller number;
    // CI keeps the default because each shard owns its own database.
    const concurrency = Number(process.env.TEST_CONCURRENCY);
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      console.error(`test runner: invalid TEST_CONCURRENCY "${process.env.TEST_CONCURRENCY}"`);
      process.exit(2);
    }
    suiteArgs.push(`--test-concurrency=${concurrency}`);
  }
  if (process.env.TEST_DURATIONS_PATH) {
    suiteArgs.push('--test-reporter=spec', '--test-reporter-destination=stdout');
    suiteArgs.push(
      `--test-reporter=${pathToFileURL(path.join(root, 'scripts/testDurationReporter.mjs')).href}`,
      '--test-reporter-destination=stdout'
    );
  }
  const allFiles = shard
    ? // The shard's file list comes from the checked-in, duration-balanced plan
      // (scripts/testShardPlan.json) instead of a file-count slice of the glob, so
      // the long database suites are spread across shards. Every test file appears
      // in exactly one shard; `check:shard-plan` fails when a new file is unassigned.
      shardFilesFor(root, shard)
    : fs
        .readdirSync(path.join(root, 'tests'))
        .filter((name) => name.endsWith('.test.ts'))
        .sort()
        .map((name) => `tests/${name}`);

  // spawnEnv already carries the test URL for DATABASE_URL, TEST_DATABASE_URL and
  // (when set) DATABASE_WRITE_URL; every phase and helper builds on it.

  /**
   * Demo-master hygiene. Suites seed the demo branch/fiscal-year master
   * (tests/fixtures/referenceData.ts) because CI's database is schema-only; on a
   * developer database that already owns its master those rows — and the
   * journals, sequence counters and period balances posted against them — used to
   * survive the run. Test files run concurrently, so no single suite can safely
   * remove a row a sibling file may still be using. This process is the only one
   * that sees every suite finish, so it snapshots before the run and removes
   * exactly the demo rows the run created afterwards (scripts/testDbHygiene.ts).
   * Clean-up never changes this run's exit status.
   */
  const hygieneSnapshotPath = path.join(os.tmpdir(), `inventory-test-hygiene-${process.pid}.json`);
  function runDbHygiene(mode) {
    const step = spawnSync(npxCmd, ['tsx', 'scripts/testDbHygiene.ts', mode, hygieneSnapshotPath], {
      cwd: root,
      shell: isWindows,
      env: testChildEnv(spawnEnv, testDatabase),
      stdio: 'inherit',
    });
    if (step.error) console.error(`test-hygiene: ${mode} step could not run:`, step.error.message);
  }
  runDbHygiene('snapshot');

  function annotateFailures(output) {
    if (process.env.GITHUB_ACTIONS !== 'true') return;
    const logPath = path.join(os.tmpdir(), `inventory-test-output-${process.pid}.log`);
    try {
      fs.writeFileSync(logPath, output);
      const result = spawnSync(npxCmd, ['tsx', 'scripts/ciTestAnnotations.ts', logPath], {
        cwd: root,
        shell: isWindows,
        env: testChildEnv(spawnEnv, testDatabase),
        stdio: 'inherit',
      });
      if (result.error) {
        console.error('ci-test-annotations: could not run the annotation step:', result.error.message);
      }
    } catch (err) {
      console.error('ci-test-annotations: could not write this run\'s output:', err?.message || err);
    } finally {
      try {
        fs.unlinkSync(logPath);
      } catch {
        /* best effort: a leftover temp file is harmless */
      }
    }
  }

  /**
   * One invocation of the suite for one phase. Every byte still streams to the
   * terminal / CI log as it arrives; the output is captured as well so the
   * docs-count gate and the annotations see the whole run.
   *
   * `extraArgs` carries the phase's own --test-concurrency: the exclusive phase
   * asks for 1 (one file at a time, nothing else against the database), the
   * parallel phase takes the runner's default or TEST_CONCURRENCY.
   */
  function runPhase(files, label, extraArgs = []) {
    const args = [...suiteArgs, ...extraArgs, ...files];
    return new Promise((resolve) => {
      console.log(`\ntest phase: ${label} — ${files.length} file(s)`);
      const child = spawn(npxCmd, args, {
        cwd: root,
        shell: isWindows,
        env: testChildEnv(spawnEnv, testDatabase),
        stdio: ['inherit', 'pipe', 'pipe'],
      });
      const out = [];
      const err = [];
      child.stdout.on('data', (chunk) => {
        out.push(chunk);
        process.stdout.write(chunk);
      });
      child.stderr.on('data', (chunk) => {
        err.push(chunk);
        process.stderr.write(chunk);
      });
      child.on('error', (error) => {
        console.error(error);
        resolve({ code: 1, signal: null, output: '' });
      });
      child.on('close', (code, signal) => {
        resolve({
          code: code ?? 1,
          signal: signal ?? null,
          output: Buffer.concat([...out, ...err]).toString('utf8'),
        });
      });
    });
  }

  const stripAnsi = (text) => text.replace(/\u001b\[[0-9;]*m/g, '');
  const readCount = (output, pattern) => {
    const match = stripAnsi(output).match(pattern);
    return match ? Number(match[1]) : null;
  };

  /**
   * `tsx --test` can exit 0 even when its own summary says `fail 1` (observed on
   * an assertion failure and on a suite file that throws during import). The
   * summary is therefore the source of truth for a phase, not only the child
   * status. A phase killed by a signal is a failure even if no summary was
   * written.
   */
  const phaseFailureCount = (phase) =>
    readCount(phase.output, /ℹ fail (\d+)/) ?? readCount(phase.output, /# fail (\d+)/) ?? 0;

  /**
   * A cancelled test is a test that never ran — its suite's `before` hook threw or
   * timed out, or it was still running when its parent ended. node:test reports
   * those under `ℹ cancelled N`, keeps `ℹ fail` at 0 and still exits 0, so a
   * fixture that failed to set up used to produce a green run: a half-migrated
   * `inventory_db_test` cancelled 454 tests and the runner reported success. A
   * cancelled test therefore fails the phase here.
   */
  const phaseCancelledCount = (phase) =>
    readCount(phase.output, /ℹ cancelled (\d+)/) ?? readCount(phase.output, /# cancelled (\d+)/) ?? 0;
  const phaseFailed = (phase) =>
    phase.code !== 0 || Boolean(phase.signal) || phaseFailureCount(phase) > 0 || phaseCancelledCount(phase) > 0;

  /**
   * Duration measurement across the two phases: the reporter writes its table at
   * the end of the run it belongs to, so each phase writes its own file and the
   * runner merges them (per file, the slowest observation wins).
   */
  const durationParts = [];
  function startDurationPhase(label) {
    const base = process.env.TEST_DURATIONS_PATH;
    if (!base) return;
    const part = `${base}.${label}`;
    durationParts.push(part);
    spawnEnv.TEST_DURATIONS_PATH = part;
  }

  function finishDurations() {
    const base = process.env.TEST_DURATIONS_PATH;
    if (!base) return;
    const byFile = new Map();
    for (const part of durationParts) {
      if (!fs.existsSync(part)) continue;
      try {
        const table = JSON.parse(fs.readFileSync(part, 'utf8'));
        for (const entry of table.files ?? []) {
          byFile.set(entry.file, Math.max(byFile.get(entry.file) ?? 0, Number(entry.durationMs) || 0));
        }
      } catch (error) {
        console.error(`test runner: could not read ${part}:`, error?.message || error);
      }
      fs.unlinkSync(part);
    }
    const files = [...byFile.entries()]
      .map(([file, durationMs]) => ({ file, durationMs: Math.round(durationMs) }))
      .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    // The date is written with the table so the monthly drift job can tell a
    // measurement from a constant: a year-old table describes a tree that no
    // longer exists, however green the plan built from it.
    fs.writeFileSync(
      base,
      JSON.stringify({ measuredAt: new Date().toISOString().slice(0, 10), files }, null, 2) + '\n'
    );
  }

  const { exclusive, parallel } = partitionDbExclusive(allFiles);
  const phases = [];
  if (exclusive.length > 0) {
    startDurationPhase('exclusive');
    phases.push(await runPhase(exclusive, 'exclusive (one at a time)', ['--test-concurrency=1']));
  }
  if (parallel.length > 0) {
    startDurationPhase('parallel');
    phases.push(await runPhase(parallel, 'parallel'));
  }
  finishDurations();

  const totals = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
  let unreadable = false;
  for (const phase of phases) {
    const tests = readCount(phase.output, /ℹ tests (\d+)/) ?? readCount(phase.output, /# tests (\d+)/);
    if (tests === null) unreadable = true;
    else totals.tests += tests;
    totals.pass += readCount(phase.output, /ℹ pass (\d+)/) ?? readCount(phase.output, /# pass (\d+)/) ?? 0;
    totals.fail += readCount(phase.output, /ℹ fail (\d+)/) ?? readCount(phase.output, /# fail (\d+)/) ?? 0;
    totals.cancelled += phaseCancelledCount(phase);
    totals.skipped += readCount(phase.output, /ℹ skipped (\d+)/) ?? readCount(phase.output, /# skipped (\d+)/) ?? 0;
  }

  /**
   * The shard summary is written before the failure decision. A shard that fails
   * (a failed phase, an unreadable count, or a cancelled test) must still hand its
   * counts to the docs-count-gate job, which names the cancelling shard; without
   * the file the job only reported a missing artifact.
   */
  let shardSummary = null;
  if (shard) {
    // CI hands the shard the path it uploads for the docs-count gate. A local
    // `npm test -- --shard 2/6` writes the same totals to a temp file, so a
    // sharded local run needs no environment setup.
    const summaryPath =
      process.env.TEST_SUMMARY_PATH || path.join(os.tmpdir(), `inventory-test-summary-${process.pid}.json`);
    shardSummary = {
      shard,
      tests: totals.tests,
      pass: totals.pass,
      fail: totals.fail,
      cancelled: totals.cancelled,
      skipped: totals.skipped,
    };
    fs.writeFileSync(summaryPath, JSON.stringify(shardSummary) + '\n');
    console.log(
      `test shard ${shard}: ${shardSummary.tests} tests (${shardSummary.pass} pass, ${shardSummary.fail} fail, ` +
        `${shardSummary.cancelled} cancelled, ${shardSummary.skipped} skipped)`
    );
  }

  const failedPhase = phases.find(phaseFailed);
  if (failedPhase || unreadable || totals.fail > 0 || totals.cancelled > 0) {
    runDbHygiene('cleanup');
    annotateFailures(phases.map((phase) => phase.output).join('\n'));
    if (unreadable) {
      console.error(
        'docs-count gate: could not read the suite size from the test runner output — refusing to skip the gate.'
      );
    }
    if (totals.cancelled > 0) {
      console.error(
        `test runner: ${totals.cancelled} test(s) were cancelled — a test that never ran is not a pass; failing the run.`
      );
    }
    if (failedPhase && failedPhase.code === 0 && phaseFailureCount(failedPhase) > 0) {
      console.error(
        `test runner: ${phaseFailureCount(failedPhase)} test(s) failed while the child process exited 0; failing the run.`
      );
    }
    process.exit(failedPhase && failedPhase.code !== 0 ? failedPhase.code : 1);
  }

  if (shardSummary) {
    runDbHygiene('cleanup');
    process.exit(shardSummary.fail > 0 || shardSummary.cancelled > 0 ? 1 : 0);
  }

  const gate = spawnSync(npxCmd, ['tsx', 'scripts/docsTestCounts.ts', String(totals.tests)], {
    cwd: root,
    shell: isWindows,
    env: testChildEnv(spawnEnv, testDatabase),
    stdio: 'inherit',
  });
  runDbHygiene('cleanup');
  process.exit(gate.status ?? 1);
}

// Importing this module must not run the suite: the unit tests that pin
// testChildEnv() and resolveShardSpec() import it. Only a direct run does.
const invokedAsEntrypoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsEntrypoint) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
