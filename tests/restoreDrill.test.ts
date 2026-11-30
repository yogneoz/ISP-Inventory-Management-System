/**
 * BAK-3 — disposable restore drill, exercised against a real backup and real
 * scratch PostgreSQL databases. No database client or restore command is
 * mocked; every assertion is read from the database or the CLI output.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  createThrowawayDatabase,
  dropThrowawayDatabase,
} from './fixtures/throwawayDatabase';
import { ensureReferenceData } from './fixtures/referenceData';
import { buildPermissionSeedEntries } from '../server/src/boot/permissionSeed';
import { runSchemaMigrations } from '../server/src/boot/migrations';
import { DEFAULT_PERMISSIONS_MATRIX } from '../client/src/utils/permissionMatrixData';

dotenv.config({ quiet: true });

const ROOT = path.resolve('.');
const DRILL = path.join(ROOT, 'scripts', 'check_restore_drill.mjs');
const BACKUP = path.join(ROOT, 'scripts', 'backup.sh');
const PG_DUMP = process.env.BACKUP_PG_DUMP || 'pg_dump';
const PG_RESTORE = process.env.BACKUP_PG_RESTORE || 'pg_restore';
const hasTool = (cmd: string): boolean =>
  spawnSync(cmd, ['--version'], { encoding: 'utf8' }).status === 0;
const skipTools = hasTool(PG_DUMP) && hasTool(PG_RESTORE) ? false : 'needs pg_dump and pg_restore on PATH';
const skipGpg = hasTool('gpg') ? false : 'needs gpg for the encoded-artifact preflight test';

const baseUrl = process.env.DATABASE_URL || '';
function adminUrl(): string | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    url.pathname = '/postgres';
    return url.toString();
  } catch {
    return undefined;
  }
}

const adminPool = new pg.Pool({
  connectionString: adminUrl(),
  host: process.env.POSTGRES_HOST || 'localhost',
  port: Number.parseInt(process.env.POSTGRES_PORT || '5432', 10),
  database: 'postgres',
  user: process.env.POSTGRES_USER || 'inventory_user',
  password: process.env.POSTGRES_PASSWORD || 'securepassword',
  max: 1,
  connectionTimeoutMillis: 3000,
});

let dbReachable = false;
let tempDir = '';
let artifact = '';
let manifest: any = null;
const scratchNames: string[] = [];

try {
  await adminPool.query('SELECT 1');
  dbReachable = true;
} catch {
  dbReachable = false;
}
const skipNoDb = dbReachable ? false : 'needs a reachable PostgreSQL';

/**
 * Build the source the drill backs up: a database that contains ONLY what this
 * suite creates on top of scripts/schema.sql.
 *
 * The suite used to back up whatever database the run pointed at, so its R3
 * cases inherited that database's data: the drift case picks an existing
 * control-account subledger row (`INSERT … SELECT … FROM gl_subledger_entries
 * WHERE account_id IN (is_control)`) and the boot case requires a populated
 * permission matrix. On CI — `scripts/schema.sql` and nothing else — there are
 * no such rows, and both cases failed for a reason that says nothing about the
 * drill. Owning the source fixes that at the cause: the reference data, the
 * permission matrix the boot case needs and one matched control-account posting
 * are all created here, so the backup always carries them, whoever runs it.
 */
async function provisionSource(pool: pg.Pool): Promise<void> {
  // `createThrowawayDatabase` applies scripts/schema.sql and nothing else, so
  // the migration ledger is empty. A real install (and this fixture, in the
  // same order) applies the numbered migrations to the freshly created schema
  // BEFORE any chart data exists: replaying them later, over seeded accounts,
  // is what made the restored database fail to boot — 0019 re-adds a narrower
  // `gl_accounts_posting_role_check` than the baseline already installed, and
  // the seeded chart's SALES_RETURNS account violates it. Recording the ledger
  // here is also what every real backup carries, so the restored copy boots by
  // the ordinary path instead of replaying history.
  const client = await pool.connect();
  try {
    await runSchemaMigrations(client as any, {
      baselineSql: fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8'),
      migrationsDir: path.join(ROOT, 'scripts', 'migrations'),
    });
  } finally {
    client.release();
  }

  const { adDate } = await ensureReferenceData(pool);

  // The boot case's `permissionRows > 0` is dbBoot's own seed
  // (buildPermissionSeedEntries over the canonical defaults), applied here the
  // way a real install applies it.
  for (const [operationId, role, allowed] of buildPermissionSeedEntries(DEFAULT_PERMISSIONS_MATRIX)) {
    await pool.query(
      `INSERT INTO permission_matrix (operation_id, role, allowed) VALUES ($1, $2, $3)
       ON CONFLICT (operation_id, role) DO NOTHING`,
      [operationId, role, allowed]
    );
  }

  // One posting that a control account and its party subledger both carry, so
  // the drift case has a row to clone and the artifact is consistent before it
  // is corrupted. Company-wide and per-branch the book still agrees with the
  // ledger, which is what makes the corrupted copy's single mismatch the only
  // difference.
  const book = (
    await pool.query(`
      SELECT a.id AS account_id, s.id AS subledger_id, s.subledger_type
        FROM gl_accounts a
        JOIN gl_subledgers s ON s.main_account_id = a.id AND s.party_id IS NULL
       WHERE a.is_control = TRUE
       ORDER BY a.code
       LIMIT 1`)
  ).rows[0];
  assert.ok(book, 'the reference chart must give a control account its subledger book');
  const offset = (
    await pool.query(
      `SELECT id FROM gl_accounts WHERE is_control = FALSE AND is_active = TRUE ORDER BY code LIMIT 1`
    )
  ).rows[0];
  assert.ok(offset, 'the reference chart must carry a non-control account to balance the posting');
  const branch = (await pool.query('SELECT id FROM branches ORDER BY id LIMIT 1')).rows[0];
  assert.ok(branch, 'the reference data must carry a branch');
  const day = (
    await pool.query('SELECT bs_date, fiscal_year_id FROM bs_day_records WHERE ad_date = $1::date', [adDate])
  ).rows[0];
  assert.ok(day?.fiscal_year_id, 'the seeded BS day must link to its fiscal year');

  const periodId = 'drill-src-period';
  const monthBounds = (
    await pool.query(`
      SELECT (date_trunc('month', $1::date))::date::text AS first_ad,
             (date_trunc('month', $1::date) + interval '1 month - 1 day')::date::text AS last_ad`,
      [adDate]
    )
  ).rows[0];
  const monthBs = (
    await pool.query(
      'SELECT (SELECT bs_date FROM bs_day_records WHERE ad_date = $1::date) AS first_bs, (SELECT bs_date FROM bs_day_records WHERE ad_date = $2::date) AS last_bs',
      [monthBounds.first_ad, monthBounds.last_ad]
    )
  ).rows[0];
  assert.ok(monthBs?.first_bs && monthBs?.last_bs, 'the seeded BS calendar must cover the whole posting month');
  await pool.query(
    `INSERT INTO gl_periods (id, fiscal_year_id, period_key, start_date_ad, start_date_bs, end_date_ad, end_date_bs)
     VALUES ($1, $2, $3, $4::date, $5, $6::date, $7)
     ON CONFLICT DO NOTHING`,
    [periodId, day.fiscal_year_id, adDate.slice(0, 7), monthBounds.first_ad, `${monthBs.first_bs} BS`, monthBounds.last_ad, `${monthBs.last_bs} BS`]
  );
  await pool.query('SELECT ensure_journal_month_partition($1::date)', [adDate]);
  await pool.query('SELECT ensure_subledger_month_partition($1::date)', [adDate]);

  const bsDate = `${day.bs_date} BS`;
  const amount = 1000;
  await pool.query(
    `INSERT INTO gl_journals
       (id, journal_no, journal_date_ad, journal_date_bs, fiscal_year_id, period_id, branch_id, memo)
     VALUES ('drill-src-journal', 'DRILL-SRC-1', $1::date, $2, $3, $4, $5, 'restore-drill source fixture')
     ON CONFLICT DO NOTHING`,
    [adDate, bsDate, day.fiscal_year_id, periodId, branch.id]
  );
  await pool.query(
    `INSERT INTO gl_journal_lines
       (id, journal_id, journal_date_ad, journal_date_bs, line_no, account_id, branch_id, debit, credit)
     VALUES
       ('drill-src-line-dr', 'drill-src-journal', $1::date, $2, 1, $3, $4, $5, 0),
       ('drill-src-line-cr', 'drill-src-journal', $1::date, $2, 2, $6, $4, 0, $5)
     ON CONFLICT DO NOTHING`,
    [adDate, bsDate, book.account_id, branch.id, amount, offset.id]
  );
  await pool.query(
    `INSERT INTO gl_subledger_entries
       (id, journal_id, journal_line_id, account_id, subledger_id, subledger_type, branch_id,
        entry_date_ad, entry_date_bs, debit, credit)
     VALUES ('drill-src-subledger', 'drill-src-journal', 'drill-src-line-dr', $1, $2, $3, $4, $5::date, $6, $7, 0)
     ON CONFLICT DO NOTHING`,
    [book.account_id, book.subledger_id, book.subledger_type, branch.id, adDate, bsDate, amount]
  );
}

let sourceDbName = '';
let sourceAdmin: pg.Pool | null = null;

before(async () => {
  if (skipTools || skipNoDb) return;
  if (!baseUrl) throw new Error('restore-drill source fixture needs DATABASE_URL to create its own database');
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-drill-test-'));

  sourceDbName = `drill_src_${process.pid}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  const source = await createThrowawayDatabase(baseUrl, sourceDbName);
  sourceAdmin = source.adminPool;
  try {
    await provisionSource(source.pool);
  } finally {
    await source.pool.end();
  }

  const result = spawnSync('bash', [BACKUP], {
    cwd: ROOT,
    env: {
      ...process.env,
      // Back up the source this suite built, not the ambient database.
      DATABASE_URL: source.url,
      BACKUP_DIR: tempDir,
      BACKUP_PG_DUMP: PG_DUMP,
      BACKUP_PG_RESTORE: PG_RESTORE,
      BACKUP_RETENTION_DAYS: '30',
      BACKUP_MONTHLY_KEEP: '12',
      BACKUP_GPG_RECIPIENT: '',
      BACKUP_PASSPHRASE_FILE: '',
      BACKUP_ENCRYPTION_KEY: '',
    },
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.status !== 0) throw new Error(`backup fixture failed:\n${result.stdout}\n${result.stderr}`);
  artifact = path.join(tempDir, fs.readdirSync(tempDir).find((name) => name.endsWith('.dump')) || '');
  manifest = JSON.parse(
    fs.readFileSync(path.join(tempDir, fs.readdirSync(tempDir).find((name) => name.endsWith('.manifest.json')) || ''), 'utf8')
  );
});

after(async () => {
  for (const name of scratchNames) {
    await adminPool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
  }
  if (sourceDbName) await dropThrowawayDatabase(sourceAdmin, sourceDbName);
  await adminPool.end().catch(() => {});
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function runDrill(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync('node', [DRILL, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      BACKUP_DIR: tempDir,
      BACKUP_PG_DUMP: PG_DUMP,
      BACKUP_PG_RESTORE: PG_RESTORE,
      BACKUP_PASSPHRASE_FILE: '',
      BACKUP_ENCRYPTION_KEY: '',
      ...env,
    },
    encoding: 'utf8',
    // A --boot run adds a server startup on top of the restore; keep the
    // kill-switch generous.
    timeout: 240_000,
  });
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';
  let json: any = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    /* non-JSON failure is checked by the caller */
  }
  if (json?.scratch) scratchNames.push(json.scratch);
  return { status: result.status, stdout, stderr, json };
}

function copyArtifact(dir: string, withManifest = true): string {
  const base = path.basename(artifact, '.dump');
  const copy = path.join(dir, `${base}.dump`);
  fs.copyFileSync(artifact, copy);
  if (withManifest) {
    for (const suffix of ['.manifest.json', '.sha256']) {
      fs.copyFileSync(path.join(tempDir, `${base}${suffix}`), path.join(dir, `${base}${suffix}`));
    }
  }
  return copy;
}

function restoredUrl(name: string): string | undefined {
  const url = adminUrl();
  if (!url) return undefined;
  const parsed = new URL(url);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

async function exists(name: string): Promise<boolean> {
  const result = await adminPool.query('SELECT 1 FROM pg_database WHERE datname=$1', [name]);
  return result.rowCount === 1;
}

async function dropScratch(name: string): Promise<void> {
  // The drill name contains an uppercase UTC T/Z; unquoted identifiers fold to
  // lowercase and IF EXISTS would silently make this a no-op. A backend can
  // linger for a moment after the drill closes it, especially under the full
  // suite's parallel load; retry the FORCE drop rather than leaving a scratch
  // database behind (and failing the cleanup assertion).
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await adminPool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  throw lastError;
}

describe('BAK-3 restore drill', () => {
  test('passes a real backup and drops the scratch database', { skip: skipTools || skipNoDb }, async () => {
    const result = runDrill(['--backup', artifact, '--json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json.status, 'pass');
    assert.equal(result.json.tableComparison, 'matched');
    assert.equal(result.json.tableCount, manifest.table_count);
    assert.equal(Number(result.json.gl.debit), Number(result.json.gl.credit));
    assert.equal(Number(result.json.gl.postedImbalanceJournals), 0);
    assert.equal(await exists(result.json.scratch), false, 'the scratch database must be dropped before exit');
  });

  test('selects the newest verified backup when --backup is omitted', { skip: skipTools || skipNoDb }, async () => {
    const result = runDrill(['--json']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json.status, 'pass');
    assert.equal(await exists(result.json.scratch), false);
  });

  test('a truncated artifact fails a check and still drops the scratch database', { skip: skipTools || skipNoDb }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-drill-corrupt-'));
    try {
      const copy = copyArtifact(dir);
      fs.truncateSync(copy, fs.statSync(copy).size - 4096);
      const result = runDrill(['--backup', copy, '--json']);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.equal(result.json.status, 'fail');
      assert.equal(await exists(result.json.scratch || ''), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--no-manifest runs internal checks and says the comparison was skipped', { skip: skipTools || skipNoDb }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-drill-nomanifest-'));
    try {
      const copy = copyArtifact(dir, false);
      const result = runDrill(['--backup', copy, '--no-manifest', '--json']);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.equal(result.json.status, 'pass');
      assert.equal(result.json.tableComparison, 'skipped');
      assert.equal(await exists(result.json.scratch), false);

      const refused = runDrill(['--backup', copy, '--json']);
      assert.equal(refused.status, 2);
      assert.equal(refused.json.status, 'preflight_failed');
      assert.match(refused.json.error, /manifest does not exist/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an encrypted artifact without its key exits 2 and names the key variable', { skip: skipTools || skipNoDb || skipGpg }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-drill-encrypted-'));
    try {
      const base = path.basename(artifact, '.dump');
      const encrypted = path.join(dir, `${base}.dump.gpg`);
      const passphrase = path.join(dir, 'passphrase');
      fs.writeFileSync(passphrase, 'drill-test-passphrase\n', { mode: 0o600 });
      const encrypt = spawnSync(
        'gpg',
        ['--batch', '--yes', '--symmetric', '--cipher-algo', 'AES256', '--passphrase-file', passphrase, '--output', encrypted, artifact],
        { encoding: 'utf8' }
      );
      assert.equal(encrypt.status, 0, encrypt.stderr);
      const encryptedManifest = JSON.parse(JSON.stringify(manifest));
      encryptedManifest.file = path.basename(encrypted);
      encryptedManifest.byte_size = fs.statSync(encrypted).size;
      encryptedManifest.sha256 = sha256(encrypted);
      encryptedManifest.encryption = { mode: 'gpg-passphrase' };
      fs.writeFileSync(path.join(dir, `${base}.manifest.json`), `${JSON.stringify(encryptedManifest, null, 2)}\n`);
      fs.writeFileSync(path.join(dir, `${base}.sha256`), `${encryptedManifest.sha256}  ${path.basename(encrypted)}\n`);

      const result = runDrill(['--backup', encrypted, '--json'], {
        BACKUP_PASSPHRASE_FILE: '',
        BACKUP_ENCRYPTION_KEY: '',
      });
      assert.equal(result.status, 2, `${result.stdout}\n${result.stderr}`);
      assert.equal(result.json.status, 'preflight_failed');
      assert.match(result.json.error, /BACKUP_PASSPHRASE_FILE|BACKUP_ENCRYPTION_KEY/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--keep-scratch leaves the scratch for debugging and can drop it explicitly', { skip: skipTools || skipNoDb }, async () => {
    const result = runDrill(['--backup', artifact, '--json', '--keep-scratch']);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json.status, 'pass');
    assert.equal(await exists(result.json.scratch), true);
    await dropScratch(result.json.scratch);
    assert.equal(await exists(result.json.scratch), false);
  });
  // R3 (docs/erp-invariant-review-2026-11-29.md): the drill used to prove only
  // that the restore matched its source. A source that is wrong-but-consistent
  // restored perfectly and passed. These two cases are the difference.
  test('a control account that disagrees with its subledger fails and names the account', { skip: skipTools || skipNoDb }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-drill-control-'));
    let kept = '';
    try {
      // Build a source that matches itself exactly: restore the real backup,
      // add ONE subledger row against a control account, then dump that
      // database. Row counts and the GL block still agree with their own
      // source; only the control-account invariant is broken.
      const restored = runDrill(['--backup', artifact, '--json', '--keep-scratch']);
      assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
      kept = restored.json.scratch;
      const pool = new pg.Pool({ connectionString: restoredUrl(kept) || undefined, max: 1 });
      let code = '';
      try {
        const added = await pool.query(`
          INSERT INTO gl_subledger_entries
            (id, journal_id, journal_line_id, account_id, subledger_id, subledger_type,
             party_id, party_name, branch_id, entry_date_ad, entry_date_bs, debit, credit)
          SELECT 'gls-drill-control-drift', journal_id, journal_line_id, account_id, subledger_id,
                 subledger_type, party_id, party_name, branch_id, entry_date_ad, entry_date_bs,
                 0, 100
          FROM gl_subledger_entries
          WHERE account_id IN (SELECT id FROM gl_accounts WHERE is_control = TRUE)
          LIMIT 1
          RETURNING account_id
        `);
        assert.equal(added.rowCount, 1, 'the restored backup must carry a control-account subledger row');
        const account = await pool.query('SELECT code FROM gl_accounts WHERE id = $1', [
          added.rows[0].account_id,
        ]);
        code = account.rows[0].code;
      } finally {
        await pool.end();
      }

      const corrupt = path.join(dir, 'control-drift.dump');
      const dump = spawnSync(
        PG_DUMP,
        ['-Fc', '--no-owner', '--no-acl', '--dbname', restoredUrl(kept) || '', '--file', corrupt],
        { encoding: 'utf8', timeout: 120_000 }
      );
      assert.equal(dump.status, 0, dump.stderr);

      const result = runDrill(['--backup', corrupt, '--no-manifest', '--json']);
      assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
      assert.equal(result.json.status, 'fail');
      assert.equal(Number(result.json.domain.controlMismatches), 1, JSON.stringify(result.json.domain));
      assert.match(
        result.json.problems.join('\n'),
        new RegExp(`control account\\(s\\) disagree with their party subledger.*${code}`),
        'the failure must name the account'
      );
      assert.equal(
        Number(result.json.domain.periodMismatches),
        0,
        'a subledger-only corruption leaves the period model agreeing with its lines'
      );
    } finally {
      if (kept) await dropScratch(kept).catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('boots the real server against the restored database and serves health', { skip: skipTools || skipNoDb }, async () => {
    const result = runDrill(['--backup', artifact, '--json', '--boot'], {
      REDIS_URL: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(result.json.boot.ok, true, JSON.stringify(result.json.boot));
    assert.equal(result.json.boot.healthStatus, 200);
    assert.ok(
      Number(result.json.boot.permissionRows) > 0,
      'the restored database must carry a populated permission matrix'
    );
    assert.match(String(result.json.boot.schemaVersion), /^[0-9]/, 'the migration ledger must name a version');
    assert.equal(await exists(result.json.scratch), false, 'the scratch database must be dropped before exit');
  });

});
