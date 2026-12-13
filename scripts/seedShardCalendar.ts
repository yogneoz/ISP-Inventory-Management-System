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
 * Usage:
 *   npx tsx scripts/seedShardCalendar.ts --db-url <url>
 *     What scripts/run_tests.mjs passes: the one test URL it resolved, so this
 *     script never re-reads .env and re-decides the target. POSTGRES_DB in .env
 *     names the DEVELOPMENT database, and re-resolving it here sent the seed
 *     there.
 *   npx tsx scripts/seedShardCalendar.ts
 *     Standalone: resolve the target through scripts/dbTarget.mjs as before.
 */
import pg from 'pg';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedBsCalendar } from './seed/bsCalendarSeed';
import { ensureReferenceData } from '../tests/fixtures/referenceData';
import { resolveSeedTarget } from './seed/seedTarget';

async function main(): Promise<void> {
  dotenv.config({ quiet: true });

  const target = resolveSeedTarget();
  if (target.source === 'defaults') {
    console.error('seed-shard-calendar: DATABASE_URL (or POSTGRES_DB) is required');
    process.exit(2);
  }

  const pool = new pg.Pool({ connectionString: target.connectionString, max: 2 });
  try {
    await ensureReferenceData(pool);
    const result = await seedBsCalendar(pool);
    console.log(`seed-shard-calendar: ${target.database} (${target.source})`);
    console.log(`seed-shard-calendar: ${result.days} BS day records available`);
    console.log(`seed-shard-calendar: ${result.months} BS month rows rebuilt`);
    console.log(`seed-shard-calendar: ${result.fiscalYearLinks} day link(s) re-pointed`);
  } finally {
    await pool.end().catch(() => {});
  }
}

// Importing this module must not read .env or connect; only a direct run seeds.
const invokedAsEntrypoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedAsEntrypoint) {
  main().catch((error) => {
    console.error(`seed-shard-calendar: ${error?.message || error}`);
    process.exit(1);
  });
}
