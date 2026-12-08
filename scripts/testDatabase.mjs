/**
 * Provisions the isolated test database the runner resolved.
 *
 * Development databases are provisioned by `npm run setup:pg` (schema plus the
 * demo dataset). The suite needs the same SCHEMA and the reference calendar,
 * never the demo rows: that is exactly what CI gives its shards
 * (scripts/schema.sql + scripts/seedShardCalendar.ts). This module reproduces
 * that locally so `npm test` can run against a database that shares nothing with
 * the one the application is using.
 *
 * Safe to call on every run: it creates the database only when it is absent,
 * applies scripts/schema.sql only when the schema is absent, and reports whether
 * the bundled BS calendar still needs seeding.
 */
import { withDatabase } from './dbTarget.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

export async function ensureTestDatabase(url) {
  const pg = (await import('pg')).default;
  const target = new URL(url);
  const name = decodeURIComponent(target.pathname.replace(/^\/+/, ''));
  if (!name) throw new Error(`the resolved test database URL names no database: ${url}`);

  const adminUrl = new URL(withDatabase(url, 'postgres'));
  const admin = new pg.Client({
    connectionString: adminUrl.toString(),
    connectionTimeoutMillis: 5000,
  });
  let databaseCreated = false;
  try {
    await admin.connect();
  } catch (error) {
    throw new Error(
      `could not reach PostgreSQL to prepare the test database ${name}: ${error.message}\n` +
        'Start PostgreSQL, or export TEST_DATABASE_URL for a database you already created.'
    );
  }
  try {
    const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount === 0) {
      try {
        await admin.query(`CREATE DATABASE ${quoteIdent(name)}`);
      } catch (error) {
        throw new Error(
          `could not create the test database ${name}: ${error.message}\n` +
            `Create it yourself (createdb ${name}) and export TEST_DATABASE_URL.`
        );
      }
      databaseCreated = true;
    }
  } finally {
    await admin.end().catch(() => undefined);
  }

  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    let schemaApplied = false;
    const schema = await client.query("SELECT to_regclass('public.branches') AS present");
    if (!schema.rows[0]?.present) {
      const sql = fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8');
      await client.query(sql);
      schemaApplied = true;
    }
    const calendar = await client.query('SELECT count(*)::int AS rows FROM bs_day_records');
    const calendarRows = Number(calendar.rows[0]?.rows || 0);
    return {
      databaseName: name,
      databaseCreated,
      schemaApplied,
      needsCalendar: calendarRows === 0,
    };
  } finally {
    await client.end().catch(() => undefined);
  }
}
