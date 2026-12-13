/**
 * One screen that answers "which database is this command pointed at?".
 *
 * Three bugs in this area shared one cause: a value existed twice and nobody
 * could see which copy won. `setup:pg` guarded POSTGRES_DB while the child it
 * spawned ranked DATABASE_URL first, and a local `npm test` seeded POSTGRES_DB
 * (.env: `inventory_db`) instead of the database under test. Each was a one-line
 * fix; finding it was the expensive part.
 *
 * The report, in order:
 *   1. the resolved setup/seed target, and the variable that won;
 *   2. the resolved TEST target the runner would use;
 *   3. every variable where the shell and .env disagree (the shell wins, and
 *      dotenv silently keeps it);
 *   4. the live BS calendar row counts for both databases. A database that is
 *      unreachable is reported, not thrown: a missing test database is a normal
 *      state, and the point is to see it.
 *
 * Usage: npm run doctor
 */
import pg from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDbTarget } from './dbTarget.mjs';
import { resolveTestDatabaseUrl } from './testDatabaseUrl.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WATCHED = ['DATABASE_URL', 'TEST_DATABASE_URL', 'POSTGRES_DB', 'POSTGRES_HOST', 'POSTGRES_PORT'];

/** A connection string with the password removed, safe to print. */
export function maskUrl(connectionString: string): string {
  try {
    const url = new URL(connectionString);
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return connectionString.replace(/:[^:/@]*@/, ':***@');
  }
}

/** `bs_day_records` row count, or the reason it could not be read. */
async function calendarRows(connectionString: string): Promise<{ rows?: number; error?: string }> {
  const client = new pg.Client({
    connectionString,
    connectionTimeoutMillis: 3000,
    statement_timeout: 5000,
  });
  try {
    await client.connect();
    const result = await client.query('SELECT count(*)::int AS rows FROM bs_day_records');
    return { rows: Number((result.rows[0] as { rows?: number } | undefined)?.rows ?? 0) };
  } catch (error) {
    return { error: (error as { message?: string } | undefined)?.message || String(error) };
  } finally {
    await client.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const shellEnv = { ...process.env };
  const declared = dotenv.config({ path: path.join(root, '.env'), quiet: true }).parsed ?? {};

  let target;
  try {
    target = resolveDbTarget();
  } catch (error) {
    console.error(`doctor: ${(error as Error).message}`);
    process.exit(2);
  }
  const fromEnvFile = (key: string): boolean =>
    declared[key] !== undefined && declared[key] === (process.env[key] ?? '');

  console.log('isp doctor — database target\n');
  console.log(`Setup / seed target: ${target.database}`);
  console.log(`  decided by:         ${target.source}${target.source === 'defaults' ? '' : fromEnvFile(target.source) ? ' (.env)' : ' (shell)'}`);
  console.log(`  connection:         ${maskUrl(target.connectionString)}`);

  let testTarget: { url: string; databaseName: string; source: string } | null = null;
  try {
    testTarget = resolveTestDatabaseUrl({
      testUrl: process.env.TEST_DATABASE_URL,
      devUrl: target.connectionString,
      envFileDevUrl: declared.DATABASE_URL,
    });
    console.log(`\nTest target (npm test): ${testTarget.databaseName}`);
    console.log(`  decided by:         ${testTarget.source}`);
    console.log(`  connection:         ${maskUrl(testTarget.url)}`);
  } catch (error) {
    console.log(`\nTest target (npm test): refused — ${(error as Error).message}`);
  }

  const shadowed = WATCHED.filter((key) => {
    const shell = (shellEnv[key] || '').trim();
    const file = (declared[key] || '').trim();
    return shell !== '' && file !== '' && shell !== file;
  });
  console.log('\nEnvironment shadowing (.env vs shell):');
  if (shadowed.length === 0) {
    console.log('  none — every watched variable has one value');
  } else {
    for (const key of shadowed) {
      const fileValue = declared[key] ?? '';
      const shellValue = shellEnv[key] ?? '';
      const shown =
        key === 'DATABASE_URL' || key === 'TEST_DATABASE_URL' ? maskUrl(fileValue) : fileValue;
      const live =
        key === 'DATABASE_URL' || key === 'TEST_DATABASE_URL' ? maskUrl(shellValue) : shellValue;
      console.log(`  ${key}: .env "${shown}" is overridden by the shell "${live}" (the shell wins)`);
    }
  }

  console.log('\nBS calendar rows (bs_day_records):');
  const checks: Array<{ label: string; url: string }> = [
    { label: `${target.database} (setup)`, url: target.connectionString },
  ];
  if (testTarget) checks.push({ label: `${testTarget.databaseName} (test)`, url: testTarget.url });
  for (const check of checks) {
    const result = await calendarRows(check.url);
    const label = check.label.padEnd(28);
    console.log(
      result.error ? `  ${label} unreachable — ${result.error}` : `  ${label} ${result.rows} row(s)`
    );
  }
}

main().catch((error) => {
  console.error(`doctor: ${(error as Error)?.message || error}`);
  process.exit(1);
});
