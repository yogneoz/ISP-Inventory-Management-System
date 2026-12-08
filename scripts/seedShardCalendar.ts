/**
 * CI-only shard baseline: seed every BS day in the bundled calendar.
 *
 * The unsharded suite happened to let one test file's BS seed satisfy another
 * file that ran concurrently against the same database. Matrix shards have
 * separate databases, so each shard must start with the same reference
 * calendar. This adds calendar rows only; tests still provision their own
 * business data and assertions.
 *
 * The writing itself lives in scripts/seed/bsCalendarSeed.ts — the same module
 * `npm run seed:bs-calendar` calls — so a shard and a demo database cannot end
 * up with different calendars.
 *
 * Usage: TEST_SHARD does not matter. Run with DATABASE_URL set.
 */
import pg from 'pg';
import dotenv from 'dotenv';
import { seedBsCalendar } from './seed/bsCalendarSeed';
import { ensureReferenceData } from '../tests/fixtures/referenceData';
import { resolveDbTarget } from './dbTarget.mjs';

dotenv.config({ quiet: true });

const target = resolveDbTarget();
if (target.source === 'defaults') {
  console.error('seed-shard-calendar: DATABASE_URL (or POSTGRES_DB) is required');
  process.exit(2);
}

const pool = new pg.Pool({ connectionString: target.connectionString, max: 2 });
try {
  await ensureReferenceData(pool);
  const result = await seedBsCalendar(pool);
  console.log(`seed-shard-calendar: ${result.days} BS day records available`);
  console.log(`seed-shard-calendar: ${result.months} BS month rows rebuilt`);
  console.log(`seed-shard-calendar: ${result.fiscalYearLinks} day link(s) re-pointed`);
} finally {
  await pool.end().catch(() => {});
}
