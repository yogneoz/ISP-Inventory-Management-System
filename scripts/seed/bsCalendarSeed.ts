/**
 * The Nepali BS calendar is REFERENCE data, not demo data.
 *
 * `bs_calendar_years`, `bs_day_records` and the `bs_months` dimension derived
 * from them are projections of the bundled patro (shared/bsCalendarYears.json).
 * This module is their one writer: `npm run seed:bs-calendar`, the CI shard
 * baseline and setup all call it, so no two paths can disagree about which
 * years exist or how many days each month has.
 *
 * Why it exists: the demo seeder used to write the whole calendar itself, one
 * INSERT per day (2,922 round trips on a remote database), and it only wrote
 * the years its two fiscal years spanned. A freshly seeded database then failed
 * `npm run audit:bs-dates` with 1,832 fixable findings. Demo seeding now refuses
 * to run without this reference data instead of inventing it.
 *
 * Writes are batched: one multi-row upsert per chunk, so a remote database pays
 * a handful of round trips instead of one per day.
 */
import { DEFAULT_BS_YEARS_SERVER, buildBsDayRecordsForYear } from '../../server/src/config/bsCalendar';
import {
  BS_INTEGRITY_FY_LINK_CLEAR_SQL,
  BS_INTEGRITY_FY_LINK_SET_SQL,
  BS_MONTHS_REBUILD_SQL,
} from '../../server/src/models/admin.repo';

/** Minimal client surface: a pg Pool or a checked-out Client both satisfy it. */
export interface CalendarClient {
  query: (sql: string, params?: any[]) => Promise<any>;
}

/** Rows per statement. PostgreSQL allows 65535 bound parameters. */
const CHUNK_ROWS = 400;

/** The day-row columns this writer fills; `fiscal_year_id` is link state, not content. */
const DAY_COLUMNS = [
  'ad_date',
  'bs_date',
  'bs_year',
  'bs_month',
  'bs_month_name',
  'bs_month_name_np',
  'bs_day',
  'day_of_week_name',
  'day_of_week_name_np',
  'fiscal_year',
  'quarter',
  'is_weekend',
];

export interface BsCalendarSeedResult {
  years: number;
  days: number;
  months: number;
  /** Day rows whose fiscal-year link the repair SQL cleared or set. */
  fiscalYearLinks: number;
}

export interface BsCalendarCounts {
  years: number;
  days: number;
  months: number;
}

/** Every day row the bundled patro defines. */
export function patroDayRecords(): any[] {
  return DEFAULT_BS_YEARS_SERVER.flatMap((year) =>
    buildBsDayRecordsForYear(year.yearBS, year.daysInMonths, year.startAD)
  );
}

/** Total day rows the bundled patro covers (2,922 for BS 2078-2085). */
export function patroDayCount(): number {
  return patroDayRecords().length;
}

/** Row counts of the three calendar tables as they stand. */
export async function readBsCalendarCounts(client: CalendarClient): Promise<BsCalendarCounts> {
  const row = (
    await client.query(
      `SELECT (SELECT COUNT(*)::int FROM bs_calendar_years) AS years,
              (SELECT COUNT(*)::int FROM bs_day_records) AS days,
              (SELECT COUNT(*)::int FROM bs_months) AS months`
    )
  ).rows[0];
  return { years: Number(row.years), days: Number(row.days), months: Number(row.months) };
}

/**
 * Writes the whole bundled calendar in batched upserts, then:
 *  - points any day row at the fiscal year that contains it, using the same SQL
 *    the admin repair action uses (a no-op when no fiscal year exists yet), and
 *  - rebuilds `bs_months` from the day rows, like every calendar write in the
 *    app does through `rebuild_bs_months()`.
 *
 * Safe to re-run: a year keeps its first row (an operator's confirmed start is
 * not overwritten) and days are upserted to the bundled patro.
 */
export async function seedBsCalendar(client: CalendarClient): Promise<BsCalendarSeedResult> {
  const years = DEFAULT_BS_YEARS_SERVER;
  for (let start = 0; start < years.length; start += CHUNK_ROWS) {
    const chunk = years.slice(start, start + CHUNK_ROWS);
    const values: any[] = [];
    const tuples = chunk.map((year) => {
      const base = values.length;
      values.push(year.yearBS, year.daysInMonths, String(year.startAD));
      return `($${base + 1}, $${base + 2}::int[], $${base + 3}::date)`;
    });
    await client.query(
      `INSERT INTO bs_calendar_years (year_bs, days_in_months, start_ad)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (year_bs) DO NOTHING`,
      values
    );
  }

  const records = patroDayRecords();
  for (let start = 0; start < records.length; start += CHUNK_ROWS) {
    const chunk = records.slice(start, start + CHUNK_ROWS);
    const values: any[] = [];
    const tuples = chunk.map((record) => {
      const base = values.length;
      values.push(
        record.adDate,
        record.bsDate,
        record.bsYear,
        record.bsMonth,
        record.bsMonthName,
        record.bsMonthNameNp,
        record.bsDay,
        record.dayOfWeekName,
        record.dayOfWeekNameNp,
        record.fiscalYear,
        record.quarter,
        Boolean(record.isWeekend)
      );
      return `(${DAY_COLUMNS.map((_, index) => `$${base + index + 1}`).join(', ')})`;
    });
    await client.query(
      `INSERT INTO bs_day_records (${DAY_COLUMNS.join(', ')})
       VALUES ${tuples.join(', ')}
       ON CONFLICT (ad_date) DO UPDATE SET
         bs_date = EXCLUDED.bs_date,
         bs_year = EXCLUDED.bs_year,
         bs_month = EXCLUDED.bs_month,
         bs_month_name = EXCLUDED.bs_month_name,
         bs_month_name_np = EXCLUDED.bs_month_name_np,
         bs_day = EXCLUDED.bs_day,
         day_of_week_name = EXCLUDED.day_of_week_name,
         day_of_week_name_np = EXCLUDED.day_of_week_name_np,
         fiscal_year = EXCLUDED.fiscal_year,
         quarter = EXCLUDED.quarter,
         is_weekend = EXCLUDED.is_weekend`,
      values
    );
  }

  const cleared = await client.query(BS_INTEGRITY_FY_LINK_CLEAR_SQL);
  const linked = await client.query(BS_INTEGRITY_FY_LINK_SET_SQL);
  await client.query(BS_MONTHS_REBUILD_SQL);

  const counts = await readBsCalendarCounts(client);
  return {
    years: counts.years,
    days: counts.days,
    months: counts.months,
    fiscalYearLinks: (cleared.rowCount || 0) + (linked.rowCount || 0),
  };
}

/** The refusal text, naming the command that fixes it and what is missing. */
export function bsCalendarRefusal(missingYears: number[], days: number, expectedDays: number): string {
  const parts: string[] = [];
  if (missingYears.length > 0) {
    parts.push(
      `bs_calendar_years is missing BS ${missingYears.join(', ')}`
    );
  }
  if (days < expectedDays) {
    parts.push(`bs_day_records has ${days} of the ${expectedDays} day rows the bundled patro covers`);
  }
  return (
    'The BS calendar is reference data (bs_calendar_years, bs_day_records, bs_months) and demo seeding does not write it: ' +
    `${parts.join('; ')}. Run \`npm run seed:bs-calendar\` first — it batch-upserts the whole bundled patro and rebuilds ` +
    'bs_months — or start the server once and seed the calendar from Administration → BS Calendar Utility. Nothing was deleted.'
  );
}

/**
 * Refuses to continue unless the reference calendar covers the whole bundled
 * patro. Called before any demo row (and before the wipe), so a schema-only
 * database fails with the command to run instead of losing the rows it has.
 */
export async function assertBsCalendarReady(client: CalendarClient): Promise<void> {
  const counts = await readBsCalendarCounts(client);
  const present = new Set(
    (await client.query('SELECT year_bs FROM bs_calendar_years ORDER BY year_bs')).rows.map((row: any) =>
      Number(row.year_bs)
    )
  );
  const missing = DEFAULT_BS_YEARS_SERVER.map((year) => year.yearBS).filter((yearBS) => !present.has(yearBS));
  const expected = patroDayCount();
  if (missing.length > 0 || counts.days < expected) {
    throw new Error(bsCalendarRefusal(missing, counts.days, expected));
  }
}

/**
 * BS labels for AD dates, read back from the reference calendar instead of
 * regenerated: a stored label must say what the app's own lookup says.
 *
 * With no `adDates` it loads the whole calendar in one query — the demo seed
 * labels rows across both fiscal years, and one statement returning ~2,900 short
 * rows is cheaper than one lookup per date.
 */
export async function loadBsLabels(client: CalendarClient, adDates?: string[]): Promise<Map<string, string>> {
  const unique = adDates ? Array.from(new Set(adDates.filter((date) => Boolean(date)))) : null;
  const labels = new Map<string, string>();
  if (unique && unique.length === 0) return labels;
  const rows = unique
    ? (
        await client.query(
          'SELECT ad_date::text AS ad, bs_date FROM bs_day_records WHERE ad_date = ANY($1::date[])',
          [unique]
        )
      ).rows
    : (await client.query('SELECT ad_date::text AS ad, bs_date FROM bs_day_records')).rows;
  for (const row of rows) labels.set(String(row.ad).slice(0, 10), String(row.bs_date));
  if (!unique) return labels;
  const missing = unique.filter((date) => !labels.has(date));
  if (missing.length > 0) {
    throw new Error(
      `The BS calendar has no day row for ${missing.join(', ')} — gl_periods stores a BS label for every boundary ` +
        'and will not guess one. Run `npm run seed:bs-calendar` so bs_day_records covers the bundled patro.'
    );
  }
  return labels;
}
