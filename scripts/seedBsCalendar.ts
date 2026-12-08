// ============================================================================
// `npm run seed:bs-calendar` — writes the Nepali reference calendar.
//
// The calendar is not demo data. It is the projection of the bundled patro that
// every BS lookup, every period label and the `audit:bs-dates` sweep reads, so
// it has its own command instead of being written by `npm run seed:verify`.
// Demo seeding refuses to run without it.
//
//   npm run seed:bs-calendar
//
// Targets the same POSTGRES_* variables the demo seeder uses.
// ============================================================================
import dotenv from 'dotenv';
import pg from 'pg';
import { assertBsCalendarReady, seedBsCalendar } from './seed/bsCalendarSeed';

dotenv.config({ quiet: true } as any);

const DB_CONFIG = {
  host: process.env.POSTGRES_HOST || 'localhost',
  port: parseInt(process.env.POSTGRES_PORT || '5432', 10),
  database: process.env.POSTGRES_DB || 'inventory_db',
  user: process.env.POSTGRES_USER || 'inventory_user',
  password: process.env.POSTGRES_PASSWORD || 'securepassword',
};

async function main() {
  console.log('------------------------------------------------------------------');
  console.log('📅 BS reference calendar seeder');
  console.log(`🎯 Target: ${DB_CONFIG.user}@${DB_CONFIG.host}:${DB_CONFIG.port}/${DB_CONFIG.database}`);
  console.log('------------------------------------------------------------------');

  const pool = new pg.Pool({ ...DB_CONFIG, connectionTimeoutMillis: 8000 });
  const client = await pool.connect();
  try {
    const result = await seedBsCalendar(client);
    console.log(
      `✅ BS calendar: ${result.years} year(s), ${result.days} day row(s), ${result.months} month row(s)` +
        (result.fiscalYearLinks > 0 ? `, ${result.fiscalYearLinks} day link(s) re-pointed` : '')
    );
    // Read the state back instead of trusting the counts we just printed: the
    // guard the demo seeder will run has to pass on this database now.
    await assertBsCalendarReady(client);
    console.log('✅ bs_calendar_years and bs_day_records cover the whole bundled patro.');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('❌ BS calendar seeding failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
