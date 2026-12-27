#!/usr/bin/env node
/**
 * Checked production backup control (2026-12-24).
 *
 * A backup is only a control when something checks it and alerts on failure.
 * This command verifies the newest complete backup group under BACKUP_DIR:
 *   - the directory exists, is writable, and is outside the repository;
 *   - the backup filesystem is a different device from the repository unless
 *     BACKUP_ALLOW_SAME_DEVICE=1 / --allow-same-device is set;
 *   - the newest complete group has data + manifest + checksum + marker;
 *   - the on-disk SHA-256 matches both the .sha256 sidecar and the manifest;
 *   - the manifest byte size matches the file;
 *   - the group is newer than BACKUP_MAX_AGE_HOURS (default 26 h);
 *   - the backup filesystem is not above BACKUP_MAX_DISK_USED_PERCENT
 *     (default 80%).
 *
 * Exit codes: 0 pass, 1 check failed, 2 preflight/config error.
 * On failure (or preflight error) it POSTs a JSON alert to BACKUP_ALERT_WEBHOOK
 * when that variable is set. The command never prints secrets.
 *
 * Usage:
 *   npm run check:backup-control
 *   node scripts/check_backup_control.mjs --json
 *   node scripts/check_backup_control.mjs --max-age-hours 26 --max-disk-used-percent 80
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const ROOT = path.resolve(import.meta.dirname, '..');

function parseArgs(argv) {
  const options = {
    json: false,
    allowSameDevice: process.env.BACKUP_ALLOW_SAME_DEVICE === '1',
    maxAgeHours: Number(process.env.BACKUP_MAX_AGE_HOURS || 26),
    maxDiskUsedPercent: Number(process.env.BACKUP_MAX_DISK_USED_PERCENT || 80),
    backupDir: process.env.BACKUP_DIR || path.join(ROOT, 'backups'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') options.json = true;
    else if (arg === '--allow-same-device') options.allowSameDevice = true;
    else if (arg === '--backup-dir') options.backupDir = argv[++i];
    else if (arg === '--max-age-hours') options.maxAgeHours = Number(argv[++i]);
    else if (arg === '--max-disk-used-percent') options.maxDiskUsedPercent = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check_backup_control.mjs [--json] [--backup-dir DIR] [--max-age-hours N] [--max-disk-used-percent N] [--allow-same-device]');
      process.exit(0);
    } else {
      console.error(`check:backup-control: unknown argument ${arg}`);
      process.exit(2);
    }
  }
  for (const key of ['maxAgeHours', 'maxDiskUsedPercent']) {
    if (!Number.isFinite(options[key]) || options[key] <= 0) {
      console.error(`check:backup-control: invalid ${key}`);
      process.exit(2);
    }
  }
  if (!options.backupDir) {
    console.error('check:backup-control: BACKUP_DIR is empty');
    process.exit(2);
  }
  return options;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function parseShaSidecar(text) {
  const first = String(text || '').trim().split(/\s+/)[0] || '';
  return /^[0-9a-fA-F]{64}$/.test(first) ? first.toLowerCase() : null;
}

function isInsideRepo(dir) {
  const relative = path.relative(ROOT, dir);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function inspectLatestGroup(backupDir) {
  const names = fs.readdirSync(backupDir).filter((name) => name.endsWith('.manifest.json'));
  const groups = [];
  for (const name of names) {
    const base = name.slice(0, -'.manifest.json'.length);
    const manifestPath = path.join(backupDir, name);
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      manifest = null;
    }
    const markerVerified = fs.existsSync(path.join(backupDir, `${base}.verified`));
    const markerSealed = fs.existsSync(path.join(backupDir, `${base}.sealed`));
    const marker = markerVerified ? 'verified' : markerSealed ? 'sealed' : null;
    const dataCandidates = [`${base}.dump`, `${base}.dump.gpg`];
    const dataFile = dataCandidates.map((file) => path.join(backupDir, file)).find((file) => fs.existsSync(file)) || null;
    const shaPath = path.join(backupDir, `${base}.sha256`);
    const complete = Boolean(manifest && marker && dataFile && fs.existsSync(shaPath));
    const createdAt = manifest?.created_at ? new Date(manifest.created_at) : null;
    const createdMs = createdAt && !Number.isNaN(createdAt.getTime()) ? createdAt.getTime() : fs.statSync(manifestPath).mtimeMs;
    groups.push({ base, manifest, manifestPath, marker, dataFile, shaPath, complete, createdMs });
  }
  groups.sort((a, b) => b.createdMs - a.createdMs);
  return groups;
}

function checkGroup(group) {
  const failures = [];
  if (!group.manifest) failures.push(`manifest is not valid JSON: ${group.base}.manifest.json`);
  if (!group.marker) failures.push(`missing .verified or .sealed marker for ${group.base}`);
  if (!group.dataFile) failures.push(`missing dump file for ${group.base}`);
  if (!fs.existsSync(group.shaPath)) failures.push(`missing checksum sidecar for ${group.base}`);
  if (failures.length > 0 || !group.manifest || !group.dataFile) return failures;

  let actualSha = '';
  try {
    actualSha = sha256File(group.dataFile);
  } catch (err) {
    failures.push(`cannot read dump file: ${err?.message || err}`);
    return failures;
  }
  const sidecarSha = parseShaSidecar(fs.readFileSync(group.shaPath, 'utf8'));
  if (!sidecarSha) failures.push(`checksum sidecar has no SHA-256: ${path.basename(group.shaPath)}`);
  else if (sidecarSha !== actualSha) failures.push(`dump SHA-256 differs from ${path.basename(group.shaPath)}`);

  const manifestSha = typeof group.manifest.sha256 === 'string' ? group.manifest.sha256.toLowerCase() : '';
  if (!manifestSha) failures.push('manifest has no sha256 field');
  else if (manifestSha !== actualSha) failures.push('dump SHA-256 differs from manifest.sha256');

  const stat = fs.statSync(group.dataFile);
  if (Number(group.manifest.byte_size) !== stat.size) {
    failures.push(`dump byte size ${stat.size} differs from manifest.byte_size ${group.manifest.byte_size}`);
  }
  return failures;
}

function diskUsagePercent(dir) {
  try {
    const stats = fs.statfsSync(dir);
    const total = Number(stats.blocks) * Number(stats.bsize);
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (!total) return null;
    return Math.round(((total - free) / total) * 1000) / 10;
  } catch {
    return null;
  }
}

async function sendAlert(payload) {
  const webhook = process.env.BACKUP_ALERT_WEBHOOK;
  if (!webhook) return { configured: false, sent: false };
  try {
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `Backup control FAILED: ${payload.failures.join('; ')}`, ...payload }),
      signal: AbortSignal.timeout(5000),
    });
    return { configured: true, sent: res.ok, status: res.status };
  } catch (err) {
    return { configured: true, sent: false, error: String(err?.message || err) };
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const checkedAt = new Date();
  const failures = [];
  const warnings = [];
  const backupDir = path.resolve(options.backupDir);
  const checks = {};

  checks.directoryExists = fs.existsSync(backupDir) && fs.statSync(backupDir).isDirectory();
  if (!checks.directoryExists) failures.push(`BACKUP_DIR does not exist or is not a directory: ${backupDir}`);
  checks.insideRepository = isInsideRepo(backupDir);
  if (checks.insideRepository) failures.push(`BACKUP_DIR is inside the repository: ${backupDir}`);

  let offHostDeviceDifferent = null;
  if (checks.directoryExists) {
    try {
      fs.accessSync(backupDir, fs.constants.W_OK);
      checks.writable = true;
      const repoStat = fs.statSync(ROOT);
      const backupStat = fs.statSync(backupDir);
      offHostDeviceDifferent = repoStat.dev !== backupStat.dev;
      checks.offHostDeviceDifferent = offHostDeviceDifferent;
      if (!offHostDeviceDifferent && !options.allowSameDevice) {
        failures.push('BACKUP_DIR is on the same filesystem device as the repository; use an off-host mount or set BACKUP_ALLOW_SAME_DEVICE=1 only for a local drill');
      }
    } catch (err) {
      failures.push(`cannot access BACKUP_DIR: ${err?.message || err}`);
    }
  }

  let latest = null;
  if (checks.directoryExists) {
    const groups = inspectLatestGroup(backupDir);
    if (groups.length === 0) {
      failures.push('no backup manifest found under BACKUP_DIR');
    } else {
      const top = groups[0];
      const groupFailures = checkGroup(top);
      failures.push(...groupFailures);
      const ageHours = (checkedAt.getTime() - top.createdMs) / 3_600_000;
      if (ageHours > options.maxAgeHours) {
        failures.push(`newest backup is ${ageHours.toFixed(1)} h old; limit is ${options.maxAgeHours} h`);
      }
      latest = {
        base: top.base,
        createdAt: new Date(top.createdMs).toISOString(),
        ageHours: Math.round(ageHours * 10) / 10,
        marker: top.marker,
        dataFile: top.dataFile ? path.basename(top.dataFile) : null,
        complete: top.complete,
        checksumOk: groupFailures.length === 0,
        manifestDatabase: top.manifest?.database || null,
        manifestBytes: top.manifest?.byte_size ?? null,
      };
      if (top.marker === 'sealed') warnings.push('newest backup is recipient-encrypted (.sealed); the weekly drill cannot select it automatically');
    }
  }

  const diskUsedPercent = checks.directoryExists ? diskUsagePercent(backupDir) : null;
  if (diskUsedPercent !== null) {
    checks.diskUsedPercent = diskUsedPercent;
    if (diskUsedPercent > options.maxDiskUsedPercent) {
      failures.push(`backup filesystem is ${diskUsedPercent}% used; limit is ${options.maxDiskUsedPercent}%`);
    }
  } else {
    warnings.push('could not read backup filesystem usage');
  }

  const result = {
    status: failures.length === 0 ? 'PASS' : 'FAIL',
    checkedAt: checkedAt.toISOString(),
    backupDir,
    repository: ROOT,
    maxAgeHours: options.maxAgeHours,
    maxDiskUsedPercent: options.maxDiskUsedPercent,
    checks,
    latest,
    failures,
    warnings,
    alert: null,
  };

  if (failures.length > 0) {
    result.alert = await sendAlert(result);
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`backup control: ${result.status}`);
    console.log(`  BACKUP_DIR: ${backupDir}`);
    console.log(`  latest: ${latest ? `${latest.base} (${latest.ageHours} h old, marker ${latest.marker || 'none'})` : 'none'}`);
    for (const warning of warnings) console.log(`  warning: ${warning}`);
    for (const failure of failures) console.log(`  FAIL: ${failure}`);
    if (result.alert?.configured) console.log(`  alert: ${result.alert.sent ? 'sent' : `not sent (${result.alert.status || result.alert.error || 'error'})`}`);
  }

  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch(async (err) => {
  console.error(`check:backup-control: ${err?.message || err}`);
  process.exit(2);
});
