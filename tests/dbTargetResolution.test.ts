/**
 * The database-target resolver, and the proof that a reset cannot drift.
 *
 * The bug this file pins: `setup:pg` resolved its target from POSTGRES_DB (the
 * database it guarded and printed) while the child process it spawned resolved
 * its own from DATABASE_URL (the .env application database). A reset aimed at a
 * throwaway therefore wiped `inventory_db`.
 *
 * Four properties are proven:
 *   1. the resolver ranks an explicit POSTGRES_DB above DATABASE_URL, and keeps
 *      DATABASE_URL's query string when the URL is the source;
 *   2. `assertCurrentDatabase` refuses a connection that reached another
 *      database, before anything destructive runs;
 *   3. black-box: with DATABASE_URL and POSTGRES_DB naming two different real
 *      databases, the reset invoked for one leaves the other byte for byte
 *      untouched — this assertion is what fails against the pre-fix ranking;
 *   4. structurally: no setup or seeding entry point reads the target from the
 *      environment itself; they all import scripts/dbTarget.mjs.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  assertCurrentDatabase,
  connectionStringFor,
  describeTarget,
  resolveDbTarget,
} from '../scripts/dbTarget.mjs';

dotenv.config({ quiet: true } as any);

const ROOT = path.resolve('.');
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const URL_DB = 'inventory_db_target_url_test';
const RESET_DB = 'inventory_db_target_reset_test';
const ASSERT_DB = 'inventory_db_target_assert_test';

/** The entry points whose target must come from the one resolver. */
const RESOLUTION_FILES = [
  'scripts/setup_db.js',
  'scripts/record_schema_migrations.ts',
  'scripts/seedBsCalendar.ts',
  'scripts/seed_verification_data.ts',
  'scripts/check_demo_coverage.ts',
  'scripts/audit_bs_calendar_dates.ts',
  // The seed entry point delegates to this module, which imports the resolver.
  'scripts/seed/seedTarget.ts',
  'scripts/seed/backfillDemoAllocation.ts',
  'tests/setupGuard.test.ts',
];

const ENV_TARGET_READ =
  /process\.env\.(POSTGRES_DB|POSTGRES_HOST|POSTGRES_PORT|POSTGRES_USER|POSTGRES_PASSWORD|DATABASE_URL)/;

const target = resolveDbTarget();
const ADMIN_URL = connectionStringFor({ ...target, database: 'postgres' });

let admin: pg.Client | null = null;
let skipReason: string | false = false;
try {
  const probe = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
  await probe.connect();
  await probe.query('SELECT 1');
  await probe.end();
} catch {
  skipReason = 'needs a reachable PostgreSQL that can create throwaway databases';
}

/** A dropped-and-recreated throwaway database, connected. */
async function recreate(name: string): Promise<pg.Client> {
  assert.ok(admin, 'admin connection required');
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [name]
  );
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const client = new pg.Client({ connectionString: connectionStringFor({ ...target, database: name }) });
  await client.connect();
  return client;
}

/**
 * A content digest of every table in `public`: names, row counts and an md5 of
 * the rows themselves. Two identical digests mean the reset never reached this
 * database — a wiped table or a dropped row changes both the count and the hash.
 */
async function digestDatabase(client: pg.Client): Promise<string> {
  const tables = (
    await client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`
    )
  ).rows.map((row: any) => row.table_name as string);
  const parts: string[] = [];
  for (const table of tables) {
    const { rows } = await client.query(
      `SELECT count(*)::int AS row_count,
              md5(coalesce(string_agg(row_value, '|' ORDER BY row_value), '')) AS content_hash
         FROM (SELECT x::text AS row_value FROM public.${table} x) rows`
    );
    parts.push(`${table}:${rows[0].row_count}:${rows[0].content_hash}`);
  }
  return parts.join('|');
}

describe('the one database-target resolver', () => {
  test('an explicit POSTGRES_DB beats DATABASE_URL, which .env still points at the default', () => {
    const resolved = resolveDbTarget({
      POSTGRES_DB: 'inventory_throwaway',
      POSTGRES_HOST: 'db.internal',
      POSTGRES_PORT: '5544',
      POSTGRES_USER: 'someone',
      POSTGRES_PASSWORD: 'secret',
      DATABASE_URL: 'postgres://someone:secret@db.internal:5544/inventory_db',
    });
    assert.equal(resolved.database, 'inventory_throwaway');
    assert.equal(resolved.source, 'POSTGRES_DB');
    assert.equal(resolved.host, 'db.internal');
    assert.equal(resolved.port, 5544);
    assert.match(resolved.connectionString, /\/inventory_throwaway$/);
    assert.doesNotMatch(resolved.connectionString, /\/inventory_db$/);
  });

  test("DATABASE_URL is used verbatim, so a session option like ?options survives", () => {
    const url =
      'postgres://who:pw@127.0.0.1:5432/inventory_db_test?options=-c%20inventory.allow_ledger_purge%3Don';
    const resolved = resolveDbTarget({ DATABASE_URL: url });
    assert.equal(resolved.source, 'DATABASE_URL');
    assert.equal(resolved.database, 'inventory_db_test');
    assert.equal(resolved.host, '127.0.0.1');
    assert.equal(resolved.connectionString, url);
  });

  test('session options are never carried across servers', () => {
    const resolved = resolveDbTarget({
      POSTGRES_DB: 'inventory_throwaway',
      POSTGRES_HOST: 'db.internal',
      DATABASE_URL: 'postgres://u:p@other-host:5432/inventory_db?sslmode=require',
    });
    assert.equal(resolved.database, 'inventory_throwaway');
    assert.doesNotMatch(resolved.connectionString, /sslmode/);
  });

  test('with neither variable set the documented defaults apply', () => {
    const resolved = resolveDbTarget({});
    assert.equal(resolved.source, 'defaults');
    assert.equal(resolved.database, 'inventory_db');
    assert.equal(resolved.host, 'localhost');
    assert.equal(resolved.port, 5432);
    assert.match(describeTarget(resolved), /inventory_db \(from defaults\)/);
  });

  test('a malformed or database-less DATABASE_URL is refused instead of guessed', () => {
    assert.throws(() => resolveDbTarget({ DATABASE_URL: 'not a url' }), /DATABASE_URL is not a valid/);
    assert.throws(() => resolveDbTarget({ DATABASE_URL: 'postgres://user@host:5432/' }), /names no database/);
  });
});

describe('the pre-drop assertion', { skip: skipReason }, () => {
  before(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    assert.ok(fs.existsSync(TSX_CLI), `tsx CLI missing at ${TSX_CLI}`);
  });

  after(async () => {
    for (const name of [URL_DB, RESET_DB, ASSERT_DB]) {
      await admin
        ?.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [name]
        )
        .catch(() => undefined);
      await admin?.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => undefined);
    }
    await admin?.end().catch(() => undefined);
  });

  test('refuses a connection that reached a different database', async () => {
    const client = await recreate(ASSERT_DB);
    try {
      await assert.rejects(
        assertCurrentDatabase(client, { ...target, database: URL_DB }, { label: 'schema reset target' }),
        /refusing to continue/
      );
      const reached = await assertCurrentDatabase(client, { ...target, database: ASSERT_DB });
      assert.equal(reached.reached.endsWith(`/${ASSERT_DB}`), true);
    } finally {
      await client.end().catch(() => undefined);
    }
  });

  test('a reset invoked for one database leaves the other byte for byte untouched', async () => {
    const reset = await recreate(RESET_DB);
    const bystander = await recreate(URL_DB);
    try {
      await bystander.query('CREATE TABLE wipe_probe (id integer PRIMARY KEY, note text NOT NULL)');
      await bystander.query("INSERT INTO wipe_probe (id, note) VALUES (1, 'keep me'), (2, 'and me too')");
      const before = await digestDatabase(bystander);

      const child = spawnSync(process.execPath, [TSX_CLI, path.join('scripts', 'record_schema_migrations.ts')], {
        cwd: ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          NODE_ENV: 'test',
          POSTGRES_HOST: target.host,
          POSTGRES_PORT: String(target.port),
          POSTGRES_USER: target.user,
          POSTGRES_PASSWORD: target.password,
          // Asked for: the throwaway.
          POSTGRES_DB: RESET_DB,
          // The trap: .env's application database, which the old ranking obeyed.
          DATABASE_URL: connectionStringFor({ ...target, database: URL_DB }),
        },
      });
      assert.equal(
        child.status,
        0,
        `schema reset should have succeeded against ${RESET_DB}:\n${child.stdout}\n${child.stderr}`
      );

      const after = await digestDatabase(bystander);
      assert.equal(
        after,
        before,
        `the database named by DATABASE_URL (${URL_DB}) must be byte for byte untouched`
      );
      const rows = (await bystander.query('SELECT id, note FROM wipe_probe ORDER BY id')).rows;
      assert.deepEqual(rows, [
        { id: 1, note: 'keep me' },
        { id: 2, note: 'and me too' },
      ]);
      assert.match(child.stdout, new RegExp(RESET_DB), 'the command must report the database it guards');

      // …and the reset landed where it was aimed: the ledger exists and the stale
      // row is gone.
      const landed = (
        await reset.query(
          `SELECT to_regclass('public.schema_migrations') AS ledger,
                  (SELECT count(*)::int FROM schema_migrations) AS recorded,
                  to_regclass('public.branches') AS schema_applied`
        )
      ).rows[0];
      assert.ok(landed.ledger, `${RESET_DB} should have received the schema`);
      assert.ok(landed.recorded > 0, `${RESET_DB} should have recorded the migration ledger`);
      assert.ok(landed.schema_applied, `${RESET_DB} should carry the application schema`);
    } finally {
      await reset.end().catch(() => undefined);
      await bystander.end().catch(() => undefined);
    }
  });
});

describe('single-sourced target resolution', () => {
  test('no setup or seeding entry point reads the target from the environment itself', () => {
    for (const file of RESOLUTION_FILES) {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.doesNotMatch(
        source,
        ENV_TARGET_READ,
        `${file} must import scripts/dbTarget.mjs instead of reading the environment itself`
      );
      assert.match(
        source,
        /from '[^']*dbTarget\.mjs'/,
        `${file} must import the shared resolver`
      );
    }
  });

  test('no file outside scripts/dbTarget.mjs derives a database target', () => {
    // The invariant, checked against the whole tracked repository rather than a
    // list of files somebody remembered to update: the resolver module is the
    // only place a target may come from, including every disposable-database
    // harness. A new test file that reads the connection URL straight from the
    // environment fails here.
    const tracked = execFileSync('git', ['ls-files'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .filter((file) => /\.(ts|tsx|js|mjs)$/.test(file))
      .filter((file) => !file.startsWith('mobile-expo/'))
      .filter((file) => file !== 'scripts/dbTarget.mjs');

    const envTargetRead = /process\.env\.(?:POSTGRES_(?:HOST|PORT|DB|USER|PASSWORD)|DATABASE_URL)\b/;
    const offenders = tracked.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return envTargetRead.test(text);
    });
    assert.deepEqual(offenders, [], 'these files read a database target from the environment');

    // A local withDbName-style helper may delegate to the resolver; it may not
    // parse and rebuild a connection string of its own.
    const handBuilt = tracked.filter((file) => {
      const text = fs.readFileSync(file, 'utf8');
      return /function withDbName\(/.test(text) && !/return withDatabase\(/.test(text);
    });
    assert.deepEqual(handBuilt, [], 'these files hand-build admin connection strings');
  });

  test('the destructive path asserts current_database() before it wipes', () => {
    const recorder = fs.readFileSync(path.join(ROOT, 'scripts', 'record_schema_migrations.ts'), 'utf8');
    const assertionAt = recorder.indexOf('assertCurrentDatabase(');
    const wipeAt = recorder.indexOf('resetSchema(');
    assert.ok(assertionAt > 0, 'the recorder must call assertCurrentDatabase');
    assert.ok(wipeAt > assertionAt, 'the assertion must run before the reset');

    const setup = fs.readFileSync(path.join(ROOT, 'scripts', 'setup_db.js'), 'utf8');
    assert.match(setup, /assertCurrentDatabase\(/, 'setup:pg must verify the database before it wipes');
  });
});
