/**
 * BAK-5 — the disaster-recovery runbook is an operator deliverable, so this
 * guard pins the promises an operator (and an audit) relies on: the honest
 * dump-only RPO, the WAL-gated 15-minute target, the measured RTO evidence,
 * exact schedules, both WAL options, restore/PITR steps, post-restore checks,
 * monitoring thresholds and the explicit not-provisioned gaps.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const ROOT = path.resolve('.');
const RUNBOOK = path.join(ROOT, 'docs', 'disaster-recovery-runbook.md');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('BAK-5 disaster-recovery runbook', () => {
  const doc = fs.readFileSync(RUNBOOK, 'utf8');

  test('states the honest dump-only RPO, the WAL target and the measured RTO evidence', () => {
    assert.match(doc, /dump-only installation has \*\*RPO = 24 h\*\*/);
    assert.match(doc, /\*\*RPO ≤ 15 min only once WAL archiving is live\*\*/);
    assert.match(doc, /\*\*RTO ≤ 2 h\*\*/);
    assert.match(doc, /\*\*22\.5 s\*\*/);
    assert.match(doc, /119\/119 parent tables/);
    assert.match(doc, /GL debit = credit = 400,113\.00/);
  });

  test('names the roles, declaration authority and production restore approval', () => {
    for (const role of ['Incident Commander', 'Database Operator', 'Data Owner', 'Key Custodian', 'Restore Approver']) {
      assert.match(doc, new RegExp(role));
    }
    assert.match(doc, /declares `SEV-1`/i);
    assert.match(doc, /two people/);
    assert.match(doc, /key is never stored beside `BACKUP_DIR`/);
    assert.match(doc, /authorizes a restore over production/i);
  });

  test('contains the exact daily and weekly schedules and log paths', () => {
    for (const required of [
      '17 2 * * *',
      'flock -n',
      '/var/log/isp-backup.log',
      'OnCalendar=*-*-* 02:17',
      'Persistent=true',
      'RandomizedDelaySec=10m',
      'isp-backup.timer',
      'isp-drill.timer',
      'OnCalendar=Sun *-*-* 03:17',
      '/var/log/isp-drill.log',
    ]) {
      assert.ok(doc.includes(required), `runbook is missing ${required}`);
    }
  });

  test('documents both WAL archive options and the archiver alert', () => {
    for (const required of [
      'archive_mode = on',
      'wal_level = replica',
      'archive_command',
      'repo1-retention-full',
      'repo1-cipher-type',
      'WALG_S3_PREFIX',
      'wal-push',
      'wal-fetch',
      'pg_stat_archiver',
      'failed_count',
    ]) {
      assert.ok(doc.includes(required), `runbook is missing ${required}`);
    }
    assert.match(doc, /not provisioned on this deployment/i);
  });

  test('covers logical, scratch and PITR restores without restoring over the failed cluster', () => {
    for (const required of [
      'bash scripts/restore.sh',
      'npm run check:restore-drill',
      'restore_command',
      'recovery_target_time',
      'PGDATA',
      'mv "$PGDATA"',
      'createdb',
      '--safety-dump',
      'Never restore over a running or failed cluster',
    ]) {
      assert.ok(doc.includes(required), `runbook is missing ${required}`);
    }
  });

  test('requires the post-restore ledger, integrity and smoke checks', () => {
    for (const required of [
      'scripts/restore_checks.sql',
      'npm run integrity:check',
      'npm run smoke',
      'debit = credit',
      'net 0.00',
      'Data Owner',
    ]) {
      assert.ok(doc.includes(required), `runbook is missing ${required}`);
    }
    assert.match(doc, /drill is a preflight, not the final production acceptance/);
  });

  test('defines monitoring thresholds and the monthly rehearsal log', () => {
    for (const required of ['26 h', '80%', 'failed_count', 'RTO']) {
      assert.ok(doc.includes(required), `runbook is missing ${required}`);
    }
    assert.match(doc, /monthly restore rehearsal log/i);
    assert.match(doc, /This repository does not\s+provision alert delivery/);
  });

  test('is linked from the operator docs and replaces the ad-hoc update commands', () => {
    assert.ok(fs.existsSync(RUNBOOK));
    assert.match(read('README.md'), /docs\/disaster-recovery-runbook\.md/);
    assert.match(read('docs/README.md'), /disaster-recovery-runbook\.md/);

    const update = read('UPDATEPROCESS.md');
    assert.match(update, /bash scripts\/backup\.sh/);
    assert.match(update, /docs\/disaster-recovery-runbook\.md/);
    assert.doesNotMatch(update, /pg_dump -U inventory_user/);
    assert.doesNotMatch(update, /pre_update_backup\.sql/);
  });
});


describe('checked backup control command', () => {
  const CHECK = path.join(ROOT, 'scripts', 'check_backup_control.mjs');

  function fixture(ageHours = 1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isp-backup-control-'));
    const base = 'inventory_db-20261224T021700Z';
    const dump = Buffer.from('fake verified backup bytes\n');
    const sha = createHash('sha256').update(dump).digest('hex');
    const createdAt = new Date(Date.now() - ageHours * 3_600_000).toISOString();
    fs.writeFileSync(path.join(dir, `${base}.dump`), dump);
    fs.writeFileSync(path.join(dir, `${base}.sha256`), `${sha}  ${base}.dump\n`);
    fs.writeFileSync(
      path.join(dir, `${base}.manifest.json`),
      JSON.stringify({ format: 'pg_dump-custom', created_at: createdAt, database: 'inventory_db', file: `${base}.dump`, byte_size: dump.length, sha256: sha })
    );
    fs.writeFileSync(path.join(dir, `${base}.verified`), `verified_at=${createdAt}\nsha256=${sha}\n`);
    return { dir, base, sha };
  }

  function run(dir: string, extra: string[] = []) {
    const result = spawnSync(
      process.execPath,
      [CHECK, '--backup-dir', dir, '--allow-same-device', '--max-disk-used-percent', '100', '--json', ...extra],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, BACKUP_ALERT_WEBHOOK: '' } }
    );
    return { status: result.status, json: JSON.parse(result.stdout || '{}'), stderr: result.stderr };
  }

  test('passes a complete fresh group whose checksum and manifest agree', () => {
    const { dir, base } = fixture(1);
    try {
      const result = run(dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.json.status, 'PASS');
      assert.equal(result.json.latest.base, base);
      assert.equal(result.json.latest.checksumOk, true);
      assert.deepEqual(result.json.failures, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails a corrupt dump, a stale group and a missing marker', () => {
    const { dir, base } = fixture(1);
    try {
      fs.appendFileSync(path.join(dir, `${base}.dump`), 'corrupt');
      const corrupt = run(dir);
      assert.equal(corrupt.status, 1);
      assert.match(corrupt.json.failures.join(' '), /SHA-256/);

      const staleDir = fixture(30).dir;
      try {
        const stale = run(staleDir);
        assert.equal(stale.status, 1);
        assert.match(stale.json.failures.join(' '), /newest backup is .* h old/);
      } finally {
        fs.rmSync(staleDir, { recursive: true, force: true });
      }

      const markerDir = fixture(1).dir;
      try {
        const markerFile = fs.readdirSync(markerDir).find((name) => name.endsWith('.verified'))!;
        fs.rmSync(path.join(markerDir, markerFile));
        const noMarker = run(markerDir);
        assert.equal(noMarker.status, 1);
        assert.match(noMarker.json.failures.join(' '), /complete backup group|marker/);
      } finally {
        fs.rmSync(markerDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runbook pins the control command, timer and alert variable', () => {
    const runbookDoc = fs.readFileSync(RUNBOOK, 'utf8');
    for (const required of ['check:backup-control', 'isp-backup-check.timer', 'BACKUP_ALERT_WEBHOOK', 'BACKUP_MAX_AGE_HOURS', 'OnCalendar=*-*-* 03:17']) {
      assert.ok(runbookDoc.includes(required), `runbook is missing ${required}`);
    }
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.scripts['check:backup-control'], 'node scripts/check_backup_control.mjs');
  });
});
