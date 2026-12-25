/**
 * Audit-log retention, archive and export command (2026-12-24).
 *
 * See docs/audit-log-retention.md for the policy. The command never deletes
 * audit rows directly: a month is archived to a gzipped NDJSON file, the
 * checksum and row count are verified, and only then (with --drop) is the
 * monthly child partition detached and dropped.
 *
 * Usage:
 *   tsx scripts/audit_log_archive.ts plan
 *   tsx scripts/audit_log_archive.ts archive --month YYYY-MM --out DIR [--drop] [--force]
 *   tsx scripts/audit_log_archive.ts export --from YYYY-MM-DD --to YYYY-MM-DD --out FILE
 *   tsx scripts/audit_log_archive.ts verify --manifest FILE
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import dotenv from 'dotenv';
import { resolveDbTarget } from './dbTarget.mjs';

dotenv.config({ quiet: true });

export const ONLINE_RETENTION_MONTHS = 24;
export const ARCHIVE_RETENTION_YEARS = Number(process.env.AUDIT_LOG_ARCHIVE_RETENTION_YEARS || 7);
export const ARCHIVE_FORMAT = 'audit-log-archive-v1';

export interface ArchiveClient {
  query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface ArchiveManifest {
  format: typeof ARCHIVE_FORMAT;
  createdAt: string;
  sourceTable: string;
  file: string;
  gzipBytes: number;
  sha256: string;
  rowCount: number;
  firstTimestampAd: string | null;
  lastTimestampAd: string | null;
  partitionMonth: string | null;
  fromAD: string | null;
  toAD: string | null;
  onlineRetentionMonths: number;
  archiveRetentionYears: number;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export function assertMonth(month: string): string {
  if (!MONTH_RE.test(month)) throw new Error(`invalid month "${month}": expected YYYY-MM`);
  return month;
}

export function assertDate(value: string, label: string): string {
  if (!DATE_RE.test(value)) throw new Error(`invalid ${label} "${value}": expected YYYY-MM-DD`);
  return value;
}

export function partitionNameForMonth(month: string): string {
  return `audit_logs_${assertMonth(month).replace('-', '')}`;
}

export function archiveBaseName(month: string): string {
  return `audit_logs-${assertMonth(month).replace('-', '')}`;
}

/** First month that must stay online. Months strictly before it may be archived. */
export function archiveCutoffMonth(now: Date | string = new Date(), onlineMonths = ONLINE_RETENTION_MONTHS): string {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new Error('invalid date for retention cutoff');
  const year = date.getUTCFullYear();
  const monthIndex = date.getUTCMonth() - onlineMonths;
  const cutoff = new Date(Date.UTC(year, monthIndex, 1));
  return `${cutoff.getUTCFullYear()}-${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}`;
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function writeGzipLines(file: string, rows: AsyncIterable<any>): Promise<{ bytes: number; sha256: string; rowCount: number; first: string | null; last: string | null }> {
  const gz = zlib.createGzip({ level: 9 });
  const out = fs.createWriteStream(file);
  gz.pipe(out);
  let rowCount = 0;
  let first: string | null = null;
  let last: string | null = null;
  for await (const row of rows) {
    const timestamp = row.timestamp_ad instanceof Date ? row.timestamp_ad.toISOString() : String(row.timestamp_ad ?? '');
    if (first === null) first = timestamp;
    last = timestamp;
    const line = `${JSON.stringify(row)}\n`;
    if (!gz.write(line)) await once(gz, 'drain');
    rowCount += 1;
  }
  gz.end();
  await once(out, 'close');
  const stat = fs.statSync(file);
  return { bytes: stat.size, sha256: sha256File(file), rowCount, first, last };
}

export interface WriteArchiveOptions {
  filePath: string;
  rows: AsyncIterable<any>;
  manifestPath?: string;
  sourceTable?: string;
  partitionMonth?: string | null;
  fromAD?: string | null;
  toAD?: string | null;
  now?: Date;
}

/** Write a gzipped NDJSON archive plus its manifest (caller supplies rows). */
export async function writeArchiveFile(options: WriteArchiveOptions): Promise<ArchiveManifest> {
  const filePath = path.resolve(options.filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  try {
    const written = await writeGzipLines(tmp, options.rows);
    fs.renameSync(tmp, filePath);
    const manifest: ArchiveManifest = {
      format: ARCHIVE_FORMAT,
      createdAt: (options.now || new Date()).toISOString(),
      sourceTable: options.sourceTable || 'audit_logs',
      file: path.basename(filePath),
      gzipBytes: written.bytes,
      sha256: written.sha256,
      rowCount: written.rowCount,
      firstTimestampAd: written.first,
      lastTimestampAd: written.last,
      partitionMonth: options.partitionMonth || null,
      fromAD: options.fromAD || null,
      toAD: options.toAD || null,
      onlineRetentionMonths: ONLINE_RETENTION_MONTHS,
      archiveRetentionYears: ARCHIVE_RETENTION_YEARS,
    };
    const manifestPath = options.manifestPath || `${filePath.replace(/\.ndjson\.gz$/, '')}.manifest.json`;
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return manifest;
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  manifest: ArchiveManifest | null;
  filePath: string | null;
}

/** Verify an archive manifest and its gzipped NDJSON file (checksum + row count). */
export async function verifyArchiveFile(manifestPath: string): Promise<VerifyResult> {
  const errors: string[] = [];
  let manifest: ArchiveManifest | null = null;
  let filePath: string | null = null;
  let parsedPath: string;
  try {
    parsedPath = path.resolve(manifestPath);
    manifest = JSON.parse(fs.readFileSync(parsedPath, 'utf8'));
  } catch (err: any) {
    return { ok: false, errors: [`cannot read manifest: ${err?.message || err}`], manifest: null, filePath: null };
  }
  if (!manifest || manifest.format !== ARCHIVE_FORMAT) {
    errors.push(`manifest format is not ${ARCHIVE_FORMAT}`);
  }
  if (manifest?.file) {
    filePath = path.resolve(path.dirname(parsedPath), manifest.file);
    if (!fs.existsSync(filePath)) {
      errors.push(`archive file is missing: ${manifest.file}`);
    } else {
      const bytes = fs.statSync(filePath).size;
      if (bytes !== manifest.gzipBytes) errors.push(`archive byte size ${bytes} differs from manifest ${manifest.gzipBytes}`);
      const actual = sha256File(filePath);
      if (actual !== String(manifest.sha256 || '').toLowerCase()) errors.push('archive SHA-256 differs from manifest');
      let lines = 0;
      let first: string | null = null;
      let last: string | null = null;
      try {
        const input = fs.createReadStream(filePath).pipe(zlib.createGunzip());
        const rl = readline.createInterface({ input, crlfDelay: Infinity });
        for await (const line of rl) {
          if (!line.trim()) continue;
          const row = JSON.parse(line);
          const ts = typeof row.timestamp_ad === 'string' ? row.timestamp_ad : null;
          if (first === null) first = ts;
          last = ts;
          lines += 1;
        }
      } catch (err: any) {
        errors.push(`archive is not valid gzipped NDJSON: ${err?.message || err}`);
      }
      if (lines !== manifest.rowCount) errors.push(`archive has ${lines} row(s); manifest says ${manifest.rowCount}`);
      if (first !== (manifest.firstTimestampAd ?? null)) errors.push('archive first timestamp differs from manifest');
      if (last !== (manifest.lastTimestampAd ?? null)) errors.push('archive last timestamp differs from manifest');
    }
  } else {
    errors.push('manifest has no file name');
  }
  return { ok: errors.length === 0, errors, manifest, filePath };
}

const AUDIT_COLUMNS = 'id, user_email, user_name, action, module, details, timestamp_ad, timestamp_bs, branch_id, fiscal_year_id, is_demo';

async function* rowsFromTable(client: ArchiveClient, table: string, where: string, params: any[]) {
  let lastTs: Date | null = null;
  let lastId: string | null = null;
  while (true) {
    const keyset = lastTs ? 'AND (timestamp_ad, id) > ($3::timestamptz, $4)' : '';
    const values = lastTs ? [...params, lastTs, lastId, 5000] : [...params, 5000];
    const limitParam = lastTs ? '$5' : `$${params.length + 1}`;
    const sql = `SELECT ${AUDIT_COLUMNS} FROM ${table} WHERE ${where} ${keyset} ORDER BY timestamp_ad, id LIMIT ${limitParam}`;
    const result = await client.query(sql, values);
    if (result.rows.length === 0) return;
    for (const row of result.rows) {
      yield row;
      lastTs = row.timestamp_ad instanceof Date ? row.timestamp_ad : new Date(row.timestamp_ad);
      lastId = String(row.id);
    }
    if (result.rows.length < 5000) return;
  }
}

export async function archiveMonth(
  client: ArchiveClient,
  month: string,
  outDir: string,
  now: Date = new Date()
): Promise<ArchiveManifest> {
  const cleanMonth = assertMonth(month);
  const partition = partitionNameForMonth(cleanMonth);
  const exists = await client.query('SELECT to_regclass($1) AS reg', [`public.${partition}`]);
  if (!exists.rows[0]?.reg) throw new Error(`partition ${partition} does not exist`);
  const base = archiveBaseName(cleanMonth);
  const filePath = path.join(path.resolve(outDir), `${base}.ndjson.gz`);
  const manifestPath = path.join(path.resolve(outDir), `${base}.manifest.json`);
  const from = `${cleanMonth}-01`;
  const next = new Date(Date.UTC(Number(cleanMonth.slice(0, 4)), Number(cleanMonth.slice(5, 7)), 1));
  const to = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`;
  const rows = rowsFromTable(client, partition, 'timestamp_ad >= $1::date AND timestamp_ad < $2::date', [from, to]);
  const manifest = await writeArchiveFile({
    filePath,
    manifestPath,
    rows,
    sourceTable: partition,
    partitionMonth: cleanMonth,
    fromAD: from,
    toAD: to,
    now,
  });
  const verified = await verifyArchiveFile(manifestPath);
  if (!verified.ok) throw new Error(`archive verification failed: ${verified.errors.join('; ')}`);
  return manifest;
}

export async function exportRange(
  client: ArchiveClient,
  fromAD: string,
  toAD: string,
  outFile: string,
  now: Date = new Date()
): Promise<ArchiveManifest> {
  const from = assertDate(fromAD, 'from');
  const toInclusive = assertDate(toAD, 'to');
  const toExclusiveDate = new Date(`${toInclusive}T00:00:00Z`);
  toExclusiveDate.setUTCDate(toExclusiveDate.getUTCDate() + 1);
  const toExclusive = toExclusiveDate.toISOString().slice(0, 10);
  const rows = rowsFromTable(client, 'audit_logs', 'timestamp_ad >= $1::date AND timestamp_ad < $2::date', [from, toExclusive]);
  const manifest = await writeArchiveFile({
    filePath: outFile,
    rows,
    sourceTable: 'audit_logs',
    fromAD: from,
    toAD: toInclusive,
    now,
  });
  const manifestPath = outFile.replace(/\.ndjson\.gz$/, '') + '.manifest.json';
  const verified = await verifyArchiveFile(manifestPath);
  if (!verified.ok) throw new Error(`export verification failed: ${verified.errors.join('; ')}`);
  return manifest;
}

function parseArgs(argv: string[]): Record<string, any> {
  const out: Record<string, any> = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (['drop', 'force', 'json', 'help'].includes(key)) out[key] = true;
      else {
        const value = argv[++i];
        if (value === undefined) throw new Error(`missing value for --${key}`);
        out[key] = value;
      }
    } else {
      out._.push(arg);
    }
  }
  return out;
}

function clientFromEnv(): pg.Client {
  const connectionString = process.env.DATABASE_URL || resolveDbTarget().connectionString;
  return new pg.Client({ connectionString });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'plan';
  if (args.help) {
    console.log('Usage: tsx scripts/audit_log_archive.ts <plan|archive|export|verify> [options]');
    return;
  }
  if (command === 'verify') {
    if (!args.manifest) throw new Error('verify needs --manifest FILE');
    const verified = await verifyArchiveFile(args.manifest);
    if (args.json) console.log(JSON.stringify(verified, null, 2));
    else console.log(`archive verify: ${verified.ok ? 'PASS' : 'FAIL'}${verified.ok ? '' : ` (${verified.errors.join('; ')})`}`);
    process.exit(verified.ok ? 0 : 1);
  }

  const client = clientFromEnv();
  await client.connect();
  try {
    if (command === 'plan') {
      const cutoff = archiveCutoffMonth(new Date());
      const result = await client.query(
        `SELECT c.relname AS partition,
                pg_get_expr(c.relpartbound, c.oid) AS bounds
           FROM pg_inherits i
           JOIN pg_class c ON c.oid = i.inhrelid
           JOIN pg_class p ON p.oid = i.inhparent
          WHERE p.relname = 'audit_logs'
            AND c.relname ~ '^audit_logs_[0-9]{6}$'
          ORDER BY c.relname`
      );
      const partitions = result.rows.map((row: any) => {
        const match = /^audit_logs_(\d{4})(\d{2})$/.exec(String(row.partition));
        const month = match ? `${match[1]}-${match[2]}` : null;
        return { ...row, month, eligible: Boolean(month && month < cutoff) };
      });
      const plan = {
        checkedAt: new Date().toISOString(),
        onlineRetentionMonths: ONLINE_RETENTION_MONTHS,
        archiveRetentionYears: ARCHIVE_RETENTION_YEARS,
        cutoffMonth: cutoff,
        eligibleMonths: partitions.filter((row: any) => row.eligible).map((row: any) => row.month),
        partitions,
      };
      if (args.json) console.log(JSON.stringify(plan, null, 2));
      else {
        console.log(`audit archive plan: online ${ONLINE_RETENTION_MONTHS} months, cutoff ${cutoff}, archive ${ARCHIVE_RETENTION_YEARS} years`);
        for (const row of partitions) console.log(`  ${row.partition}  ${row.eligible ? 'eligible' : 'keep online'}`);
        if (plan.eligibleMonths.length === 0) console.log('  no partition is older than the online window');
      }
      return;
    }

    if (command === 'archive') {
      if (!args.month) throw new Error('archive needs --month YYYY-MM');
      if (!args.out) throw new Error('archive needs --out DIR');
      const month = assertMonth(args.month);
      const cutoff = archiveCutoffMonth(new Date());
      if (args.drop && month >= cutoff && !args.force) {
        throw new Error(`${month} is inside the ${ONLINE_RETENTION_MONTHS}-month online window; pass --force only with a written retention exception`);
      }
      const manifest = await archiveMonth(client, month, args.out);
      if (args.drop) {
        const partition = partitionNameForMonth(month);
        const manifestPath = path.join(path.resolve(args.out), `${archiveBaseName(month)}.manifest.json`);
        const verified = await verifyArchiveFile(manifestPath);
        if (!verified.ok) throw new Error(`refusing drop: archive verification failed (${verified.errors.join('; ')})`);
        await client.query('BEGIN');
        try {
          await client.query(`ALTER TABLE audit_logs DETACH PARTITION ${partition}`);
          await client.query(`DROP TABLE ${partition}`);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }
      if (args.json) console.log(JSON.stringify({ manifest, dropped: Boolean(args.drop) }, null, 2));
      else console.log(`archived ${month}: ${manifest.rowCount} row(s), sha256 ${manifest.sha256}${args.drop ? '; partition dropped' : '; partition kept'}`);
      return;
    }

    if (command === 'export') {
      if (!args.from || !args.to || !args.out) throw new Error('export needs --from YYYY-MM-DD --to YYYY-MM-DD --out FILE');
      if (!String(args.out).endsWith('.ndjson.gz')) throw new Error('export --out must end with .ndjson.gz');
      const manifest = await exportRange(client, args.from, args.to, args.out);
      if (args.json) console.log(JSON.stringify(manifest, null, 2));
      else console.log(`exported ${args.from}..${args.to}: ${manifest.rowCount} row(s) to ${args.out} (sha256 ${manifest.sha256})`);
      return;
    }

    throw new Error(`unknown command "${command}"`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`audit archive: ${err?.message || err}`);
    process.exit(2);
  });
}
