/**
 * Guard: the BS calendar is reference data, and the demo seeder must neither
 * write it nor accept a database that lacks it.
 *
 * The defect this pins: `npm run seed:verify` used to write the whole calendar
 * itself, one INSERT per day. It wrote only the years the two demo fiscal years
 * spanned, so a freshly seeded database failed `npm run audit:bs-dates` with
 * 1,832 fixable findings (5 missing years, 1,827 missing days). The sweep's
 * contract — "bs_day_records matches the bundled patro" — is right; the writer
 * was wrong. Reference data now has its own command (`npm run seed:bs-calendar`,
 * scripts/seed/bsCalendarSeed.ts) and the demo seed refuses to run without it.
 *
 * Three proofs, each against a throwaway database built from scripts/schema.sql,
 * so this file answers the question in seconds instead of the full suite:
 *
 *  1. The reference writer covers every BS year the bundled patro has and every
 *     day row in it, and the integrity sweep has nothing to report afterwards.
 *  2. applyVerificationSeed changes no calendar content at all — the year rows,
 *     the day rows (digested) and bs_months are identical before and after —
 *     while the periods it inserts carry labels read back from that calendar and
 *     the fiscal-year links it needs are re-pointed by the repair SQL.
 *  3. On a schema-only database the seeder refuses before writing a single demo
 *     row, naming `npm run seed:bs-calendar`.
 */
import { testDatabaseConnectionString } from '../scripts/dbTarget.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import dotenv from 'dotenv';
import { createThrowawayDatabase, dropThrowawayDatabase, type ThrowawayDatabase } from './fixtures/throwawayDatabase';
import { auditBsCalendar } from '../server/src/services/bsCalendarIntegrity.service';
import {
  assertBsCalendarReady,
  patroDayCount,
  readBsCalendarCounts,
  seedBsCalendar,
} from '../scripts/seed/bsCalendarSeed';
import { applyVerificationSeed } from '../scripts/seed/applyVerificationSeed';
import { buildVerificationDataset } from '../scripts/seed/verificationDataset';
import { DEFAULT_BS_YEARS_SERVER } from '../server/src/config/bsCalendar';

dotenv.config({ quiet: true } as any);

const REFERENCE_DB = 'inventory_bs_seed_guard_test';
const SCHEMA_ONLY_DB = 'inventory_bs_seed_guard_empty_test';

let dbReachable = false;
if (testDatabaseConnectionString()) {
  const probe = new pg.Client({ connectionString: testDatabaseConnectionString() ?? undefined, connectionTimeoutMillis: 2000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    dbReachable = true;
  } catch {
    dbReachable = false;
  } finally {
    await probe.end().catch(() => undefined);
  }
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (bs_day_records)';

/**
 * The calendar's own content: year configuration, the digested day rows and the
 * derived month dimension. `fiscal_year_id` is deliberately excluded — it is
 * link state the demo seed re-points, not calendar data it writes.
 */
async function calendarContent(db: pg.Pool) {
  const years = (
    await db.query(
      `SELECT COUNT(*)::int AS n,
              md5(string_agg(year_bs::text || '|' || days_in_months::text || '|' || start_ad::text, ',' ORDER BY year_bs)) AS digest
         FROM bs_calendar_years`
    )
  ).rows[0];
  const days = (
    await db.query(
      `SELECT COUNT(*)::int AS n,
              md5(string_agg(ad_date::text || '|' || bs_date || '|' || bs_year || '|' || bs_month || '|' ||
                             bs_month_name || '|' || bs_day || '|' || fiscal_year || '|' || quarter || '|' || is_weekend,
                             ',' ORDER BY ad_date)) AS digest
         FROM bs_day_records`
    )
  ).rows[0];
  const months = (await db.query('SELECT COUNT(*)::int AS n FROM bs_months')).rows[0];
  return {
    years: { rows: Number(years.n), digest: String(years.digest) },
    days: { rows: Number(days.n), digest: String(days.digest) },
    months: Number(months.n),
  };
}

function describeFindings(findings: Array<{ id: string; detail: string }>): string {
  return findings.map((finding) => `${finding.id}: ${finding.detail}`).join('\n');
}

describe('demo seeding against the reference BS calendar', { skip: skipNoDb }, () => {
  let reference: ThrowawayDatabase | null = null;
  let schemaOnly: ThrowawayDatabase | null = null;

  before(async () => {
    reference = await createThrowawayDatabase(testDatabaseConnectionString()!, REFERENCE_DB);
  });

  after(async () => {
    if (reference) await dropThrowawayDatabase(reference.adminPool, REFERENCE_DB);
    if (schemaOnly) await dropThrowawayDatabase(schemaOnly.adminPool, SCHEMA_ONLY_DB);
  });

  test('the reference writer covers every BS year and day the bundled patro has', async () => {
    const patroYears = DEFAULT_BS_YEARS_SERVER.map((year) => year.yearBS).sort((a, b) => a - b);
    const result = await seedBsCalendar(reference!.pool as any);

    assert.equal(result.years, patroYears.length, 'one bs_calendar_years row per bundled patro year');
    assert.equal(result.days, patroDayCount(), 'every patro day row is written');
    assert.ok(result.months > 0, 'bs_months is rebuilt from the day rows');

    const present = (
      await reference!.pool.query('SELECT year_bs FROM bs_calendar_years ORDER BY year_bs')
    ).rows.map((row: any) => Number(row.year_bs));
    assert.deepEqual(present, patroYears, 'the stored years are exactly the patro years, no partial range');

    // `audit:bs-dates` is this same engine: a database the reference writer has
    // just prepared must have nothing to fix, which is the promise the demo
    // database silently broke while it seeded its own partial calendar.
    const report = await auditBsCalendar(reference!.pool as any);
    assert.equal(report.findings.length, 0, describeFindings(report.findings as any));

    // Re-running is idempotent: the second pass writes the same rows, not more.
    const again = await seedBsCalendar(reference!.pool as any);
    assert.equal(again.days, patroDayCount());
  });

  test('demo seeding writes no calendar row and takes its BS labels from that calendar', async () => {
    const before = await calendarContent(reference!.pool);

    await applyVerificationSeed(reference!.pool as any, buildVerificationDataset());

    const after = await calendarContent(reference!.pool);
    assert.deepEqual(
      after,
      before,
      'applyVerificationSeed must not add, change or rebuild bs_calendar_years, bs_day_records or bs_months'
    );

    const periods = (
      await reference!.pool.query(
        'SELECT COUNT(*)::int AS n FROM gl_periods WHERE start_date_bs IS NULL OR end_date_bs IS NULL'
      )
    ).rows[0];
    assert.equal(Number(periods.n), 0, 'every seeded period boundary carries a BS label from the reference calendar');

    const periodLabels = (
      await reference!.pool.query(
        `SELECT COUNT(*)::int AS n
           FROM gl_periods p
           JOIN bs_day_records d ON d.ad_date = p.start_date_ad
          WHERE p.start_date_bs <> d.bs_date || ' BS'`
      )
    ).rows[0];
    assert.equal(Number(periodLabels.n), 0, 'a period label is the label bs_day_records stores for that AD date');

    // The fiscal years the seed creates must own the days they cover, or the
    // sweep reports them as covered-but-unlinked (the other half of the defect).
    const unlinked = (
      await reference!.pool.query(
        `SELECT COUNT(*)::int AS n
           FROM bs_day_records b
           JOIN fiscal_years fy ON b.ad_date BETWEEN fy.start_date_ad AND fy.end_date_ad
          WHERE b.fiscal_year_id IS DISTINCT FROM fy.id`
      )
    ).rows[0];
    assert.equal(Number(unlinked.n), 0, 'every day inside a seeded fiscal year links to it');

    const report = await auditBsCalendar(reference!.pool as any);
    assert.equal(report.findings.length, 0, describeFindings(report.findings as any));
  });

  test('a schema-only database is refused before a single demo row is written', async () => {
    schemaOnly = await createThrowawayDatabase(testDatabaseConnectionString()!, SCHEMA_ONLY_DB);

    const empty = await readBsCalendarCounts(schemaOnly.pool as any);
    assert.deepEqual(empty, { years: 0, days: 0, months: 0 }, 'the throwaway starts with no calendar at all');

    await assert.rejects(
      () => assertBsCalendarReady(schemaOnly!.pool as any),
      /npm run seed:bs-calendar/,
      'the readiness guard names the command that seeds the calendar'
    );
    await assert.rejects(
      () => applyVerificationSeed(schemaOnly!.pool as any, buildVerificationDataset()),
      /npm run seed:bs-calendar/,
      'the demo seeder refuses a database without the reference calendar'
    );

    const stillEmpty = await readBsCalendarCounts(schemaOnly.pool as any);
    assert.deepEqual(stillEmpty, { years: 0, days: 0, months: 0 }, 'the refusal writes no calendar row');
    const rows = (await schemaOnly.pool.query('SELECT COUNT(*)::int AS n FROM company_profile')).rows[0];
    assert.equal(Number(rows.n), 0, 'the refusal happens before the first demo row');
  });
});
