/**
 * Regression guard: a fiscal-year boundary change must never leave
 * `bs_day_records` rows unlinked.
 *
 * The defect this pins: the dev database ended up with 731 day rows covered by
 * a fiscal year but pointing at no fiscal_year_id, because a fiscal year's
 * boundaries had been moved after the rows were linked and nothing re-derived
 * the links. Reports scoped by fiscal year silently drop those days, and the
 * only thing that noticed was `npm run audit:bs-dates`.
 *
 * The repair engine already re-links day rows after it realigns a boundary
 * (`wantsFyRelink` in applyBsCalendarFixes). This file is the guard that keeps
 * it that way, and it is proven against a REAL PostgreSQL, not a fake:
 *
 *   - linking the rows once leaves every covered day linked to the fiscal year
 *     that contains it, and the audit has nothing to report;
 *   - a boundary moved by any other path (a hand edit, a future writer) leaves
 *     rows stale, the audit reports them, and the repair pair clears the stale
 *     links and re-links exactly the days a fiscal year really contains — it
 *     never invents a link for a day no fiscal year covers;
 *   - applying the ENGINE's own boundary fix re-links the day rows in the same
 *     apply even when the link finding was not one of the selected ids, which
 *     is what fails if the relink block is ever dropped.
 *
 * Isolation: the fixture is a throwaway database (`inventory_bs_fylink_test`)
 * built from scripts/schema.sql and seeded with the bundled calendar through the
 * server's own day-record builder. A developer's database is never read or
 * written, so stale data there cannot hide a broken repair.
 */
import { testDatabaseConnectionString, withDatabase } from '../scripts/dbTarget.mjs';
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import dotenv from 'dotenv';
import {
  DEFAULT_BS_YEARS_SERVER,
  buildBsDayRecordsForYear,
} from '../server/src/config/bsCalendar';
import {
  applyBsCalendarFixes,
  auditBsCalendar,
  buildPatroExpectations,
  shiftDays,
} from '../server/src/services/bsCalendarIntegrity.service';
import {
  BS_INTEGRITY_FY_LINK_CLEAR_SQL,
  BS_INTEGRITY_FY_LINK_SET_SQL,
} from '../server/src/models/admin.repo';

dotenv.config();

const ROOT = path.resolve('.');
const TEST_DB = 'inventory_bs_fylink_test';

/** Parse DATABASE_URL and swap the database for the throwaway one. */
function withDbName(baseUrl: string, dbName: string): string {
    return withDatabase(baseUrl, dbName);
}

// Reachability is decided before the tests are collected, so `skip` is honest
// (a skip option is evaluated when test() is called, not when before() runs).
let dbReachable = false;
try {
  if (testDatabaseConnectionString()) {
    const probe = new pg.Pool({
      connectionString: testDatabaseConnectionString() ?? undefined,
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    await probe.query('SELECT 1');
    await probe.end();
    dbReachable = true;
  }
} catch {
  dbReachable = false;
}
const skipNoDb = !dbReachable && 'needs a reachable PostgreSQL (bs_day_records)';

/** Two complete BS years the bundled calendar covers, as fiscal years. */
const PATRO = buildPatroExpectations(DEFAULT_BS_YEARS_SERVER);
const BS_YEAR_ONE = 2080;
const BS_YEAR_TWO = 2081;
const FY_ONE = { id: 'fy-2080', code: '2080-81' };
const FY_TWO = { id: 'fy-2081', code: '2081-82' };

function dayForBs(bsDate: string): string {
  const ad = PATRO.adByBs.get(bsDate);
  assert.ok(ad, `the bundled calendar must cover ${bsDate}`);
  return ad!;
}

/** Shrawan 1 of a BS year -> the day before the next Shrawan 1. */
function fiscalYearSpan(yearBS: number) {
  const startAd = dayForBs(`${yearBS}-04-01`);
  const endAd = shiftDays(dayForBs(`${yearBS + 1}-04-01`), -1);
  return {
    startAd,
    endAd,
    startBs: `${PATRO.byAd.get(startAd)!.bsDate} BS`,
    endBs: `${PATRO.byAd.get(endAd)!.bsDate} BS`,
  };
}

const FY_ONE_SPAN = fiscalYearSpan(BS_YEAR_ONE);
const FY_TWO_SPAN = fiscalYearSpan(BS_YEAR_TWO);
/** Days both years contain — the count a complete re-link must produce. */
const COVERED_DAYS = [BS_YEAR_ONE, BS_YEAR_TWO]
  .map((yearBS) => DEFAULT_BS_YEARS_SERVER.find((y) => y.yearBS === yearBS)!)
  .reduce((sum, year) => sum + year.daysInMonths.reduce((n, d) => n + d, 0), 0);
/** A day inside the first fiscal year, so `is_current` has a stable answer. */
const TODAY = dayForBs(`${BS_YEAR_ONE}-09-15`);
const OPTS = { today: TODAY };

interface Broken {
  stale: number;
  unlinked: number;
}

/**
 * The invariant the guard exists for: no row may point at a fiscal year that
 * does not contain its AD date, and no row a fiscal year DOES contain may point
 * at nothing. Days outside every fiscal year are deliberately unlinked.
 */
async function brokenLinks(db: pg.Pool | pg.PoolClient): Promise<Broken> {
  const stale = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM bs_day_records b
       JOIN fiscal_years fy ON fy.id = b.fiscal_year_id
      WHERE b.ad_date < fy.start_date_ad OR b.ad_date > fy.end_date_ad`
  );
  const unlinked = await db.query(
    `SELECT COUNT(*)::int AS n
       FROM bs_day_records b
      WHERE b.fiscal_year_id IS NULL
        AND EXISTS (
          SELECT 1 FROM fiscal_years fy
           WHERE b.ad_date BETWEEN fy.start_date_ad AND fy.end_date_ad
        )`
  );
  return { stale: stale.rows[0].n, unlinked: unlinked.rows[0].n };
}

/** Links every covered day row with the SQL the repair path uses. */
async function relink(db: pg.Pool | pg.PoolClient): Promise<void> {
  await db.query(BS_INTEGRITY_FY_LINK_CLEAR_SQL);
  await db.query(BS_INTEGRITY_FY_LINK_SET_SQL);
}

/**
 * Writes the two fiscal years, optionally with boundaries moved by whole days —
 * the exact state a boundary edit leaves behind.
 */
async function seedFiscalYears(
  db: pg.Pool | pg.PoolClient,
  moves: { fyOneStart?: number; fyOneEnd?: number; fyTwoStart?: number; fyTwoEnd?: number } = {}
): Promise<void> {
  await db.query('DELETE FROM fiscal_years');
  await db.query(
    `INSERT INTO fiscal_years
       (id, code, start_date_ad, end_date_ad, start_date_bs, end_date_bs, is_current)
     VALUES ($1, $2, $3::date + $4::int, $5::date + $6::int, $7, $8, TRUE),
            ($9, $10, $11::date + $12::int, $13::date + $14::int, $15, $16, FALSE)`,
    [
      FY_ONE.id,
      FY_ONE.code,
      FY_ONE_SPAN.startAd,
      moves.fyOneStart ?? 0,
      FY_ONE_SPAN.endAd,
      moves.fyOneEnd ?? 0,
      FY_ONE_SPAN.startBs,
      FY_ONE_SPAN.endBs,
      FY_TWO.id,
      FY_TWO.code,
      FY_TWO_SPAN.startAd,
      moves.fyTwoStart ?? 0,
      FY_TWO_SPAN.endAd,
      moves.fyTwoEnd ?? 0,
      FY_TWO_SPAN.startBs,
      FY_TWO_SPAN.endBs,
    ]
  );
}

/**
 * Writes generated day rows the way an install's seed path does: `ad_date` is
 * the primary key and the later year wins. Batched so 2,900+ rows are a handful
 * of statements. fiscal_year_id starts NULL — linking is what the guard tests.
 */
async function insertDayRecords(db: pg.Pool, records: any[]): Promise<void> {
  const BATCH = 200;
  for (let start = 0; start < records.length; start += BATCH) {
    const chunk = records.slice(start, start + BATCH);
    const params: any[] = [];
    const tuples: string[] = [];
    for (const record of chunk) {
      const base = params.length;
      params.push(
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
        record.isWeekend
      );
      tuples.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, ` +
          `$${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, ` +
          `NULL, $${base + 11}, $${base + 12})`
      );
    }
    await db.query(
      `INSERT INTO bs_day_records
         (ad_date, bs_date, bs_year, bs_month, bs_month_name, bs_month_name_np,
          bs_day, day_of_week_name, day_of_week_name_np, fiscal_year, fiscal_year_id,
          quarter, is_weekend)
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
      params
    );
  }
}

describe('fiscal-year boundary changes keep bs_day_records linked', () => {
  let adminPool: pg.Pool | null = null; // connects to 'postgres' for CREATE/DROP
  let pool: pg.Pool | null = null; // the throwaway calendar database

  before(async () => {
    const base = testDatabaseConnectionString();
    if (!base || !dbReachable) return;

    adminPool = new pg.Pool({
      connectionString: withDbName(base, 'postgres'),
      max: 2,
      connectionTimeoutMillis: 2000,
    });
    adminPool.on('error', () => undefined);
    await adminPool.query('SELECT 1');

    // A stale throwaway from an earlier run can hold connections; nothing else
    // owns this database, so terminate them and recreate it.
    await adminPool
      .query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [TEST_DB]
      )
      .catch(() => undefined);
    await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await adminPool.query(`CREATE DATABASE ${TEST_DB}`);

    const schemaClient = new pg.Client({ connectionString: withDbName(base, TEST_DB) });
    await schemaClient.connect();
    try {
      await schemaClient.query(fs.readFileSync(path.join(ROOT, 'scripts', 'schema.sql'), 'utf8'));
    } finally {
      await schemaClient.end();
    }

    pool = new pg.Pool({
      connectionString: withDbName(base, TEST_DB),
      max: 4,
      connectionTimeoutMillis: 5000,
    });
    // Teardown drops this database; an idle client still attached then receives
    // "terminating connection due to administrator command", which pg reports as
    // a pool 'error' event. Expected here, and a real query still rejects.
    pool.on('error', () => undefined);

    // The real bundled calendar, seeded the way an install seeds it: the year
    // master first, then that year's day rows from the server's own builder.
    for (const year of DEFAULT_BS_YEARS_SERVER) {
      await pool.query(
        `INSERT INTO bs_calendar_years (year_bs, days_in_months, start_ad)
         VALUES ($1, $2, $3)
         ON CONFLICT (year_bs) DO UPDATE SET
           days_in_months = EXCLUDED.days_in_months,
           start_ad = EXCLUDED.start_ad`,
        [year.yearBS, year.daysInMonths, year.startAD]
      );
      await insertDayRecords(
        pool,
        buildBsDayRecordsForYear(year.yearBS, year.daysInMonths, year.startAD)
      );
    }
  });

  // Every case starts from the same state: the two fiscal years exactly on their
  // Shrawan 1 boundaries, every covered day linked.
  beforeEach(async () => {
    if (!pool) return;
    await seedFiscalYears(pool);
    await relink(pool);
  });

  after(async () => {
    if (pool) await pool.end();
    if (adminPool && dbReachable) {
      try {
        await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
      } catch {
        await adminPool
          .query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
             WHERE datname = $1 AND pid <> pg_backend_pid()`,
            [TEST_DB]
          )
          .catch(() => undefined);
        await adminPool.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`).catch(() => undefined);
      }
    }
    if (adminPool) await adminPool.end();
  });

  test('linking covers each fiscal year day for day, and the audit is clean', { skip: skipNoDb }, async () => {
    const linked = (
      await pool!.query('SELECT COUNT(*)::int AS n FROM bs_day_records WHERE fiscal_year_id IS NOT NULL')
    ).rows[0].n;
    assert.equal(linked, COVERED_DAYS, `every day of BS ${BS_YEAR_ONE}-${BS_YEAR_ONE + 1} and ${BS_YEAR_TWO}-${BS_YEAR_TWO + 1} must be linked`);
    assert.deepEqual(await brokenLinks(pool!), { stale: 0, unlinked: 0 });

    // Days the calendar knows but no fiscal year covers stay unlinked — that is
    // the calendar reaching further back/forward than the fiscal-year table.
    const total = (await pool!.query('SELECT COUNT(*)::int AS n FROM bs_day_records')).rows[0].n;
    assert.ok(total > COVERED_DAYS, 'the bundled calendar must extend beyond two fiscal years');

    const report = await auditBsCalendar(pool!, OPTS);
    assert.deepEqual(
      report.findings.map((f) => f.title),
      [],
      'a fixture seeded on Shrawan 1 boundaries with re-derived links has nothing to report'
    );
  });

  test('a boundary moved by another path leaves rows stale, and the repair clears and re-links them', { skip: skipNoDb }, async () => {
    // Any edit that is not the repair engine — a hand edit, a future writer —
    // moves the end of the first year back 30 days.
    await pool!.query(
      `UPDATE fiscal_years SET end_date_ad = end_date_ad - 30 WHERE id = $1`,
      [FY_ONE.id]
    );
    const brokenAfterMove = await brokenLinks(pool!);
    assert.equal(brokenAfterMove.stale, 30, 'the last 30 linked days now sit outside their fiscal year');
    assert.equal(brokenAfterMove.unlinked, 0, 'the moved boundary leaves a gap, not an orphaned link');

    const before = await auditBsCalendar(pool!, OPTS);
    const link = before.findings.find((f) => f.kind === 'fiscal_year_link');
    assert.ok(link, 'the audit must see the stale links — this is the finding the dev database carried');
    assert.equal(link!.fixable, true);
    assert.equal(link!.current, '30 stale, 0 unlinked');

    await applyBsCalendarFixes(pool!, [link!.id], OPTS);

    assert.deepEqual(
      await brokenLinks(pool!),
      { stale: 0, unlinked: 0 },
      'no row may point at a fiscal year that does not contain its date'
    );
    // The 30 days are covered by NO fiscal year now, so the repair clears their
    // link instead of inventing one; the rest still point where they belong.
    const after = await pool!.query(
      'SELECT COUNT(*)::int AS n FROM bs_day_records WHERE fiscal_year_id IS NOT NULL'
    );
    assert.equal(after.rows[0].n, COVERED_DAYS - 30, 'the repair never links a day to a year that does not contain it');
    const afterReport = await auditBsCalendar(pool!, OPTS);
    assert.equal(
      afterReport.findings.filter((f) => f.kind === 'fiscal_year_link').length,
      0,
      'the sweep must be clean once the repair has run'
    );
  });

  test("the engine's own boundary fix re-links the days in the same apply", { skip: skipNoDb }, async () => {
    // One day early at both ends, the way the old seeder wrote the year: the
    // boundary finding is fixable, and applying it moves dates that day rows
    // already point at.
    await pool!.query(
      `UPDATE fiscal_years
          SET start_date_ad = start_date_ad - 1, end_date_ad = end_date_ad - 1
        WHERE id = $1`,
      [FY_ONE.id]
    );

    const before = await auditBsCalendar(pool!, OPTS);
    const boundary = before.findings.find((f) => f.kind === 'fiscal_year_boundary');
    assert.ok(boundary, 'a Shrawan 1 boundary that moved is reported');
    assert.equal(boundary!.fixable, true);
    const link = before.findings.find((f) => f.kind === 'fiscal_year_link');
    assert.ok(link, 'the moved boundary also leaves rows stale or unlinked');

    // Only the boundary id is selected: the relink must follow the boundary
    // write on its own, or this guard fails (that is the regression it catches).
    await applyBsCalendarFixes(pool!, [boundary!.id], OPTS);

    const fy = (await pool!.query('SELECT start_date_ad::text AS start, end_date_ad::text AS end FROM fiscal_years WHERE id = $1', [FY_ONE.id])).rows[0];
    assert.equal(fy.start, FY_ONE_SPAN.startAd, 'the boundary is back on Shrawan 1');
    assert.equal(fy.end, FY_ONE_SPAN.endAd);
    assert.deepEqual(
      await brokenLinks(pool!),
      { stale: 0, unlinked: 0 },
      'a boundary write that moved dates must re-derive the day links in the same apply'
    );
    const linked = (
      await pool!.query('SELECT COUNT(*)::int AS n FROM bs_day_records WHERE fiscal_year_id IS NOT NULL')
    ).rows[0].n;
    assert.equal(linked, COVERED_DAYS);

    const after = await auditBsCalendar(pool!, OPTS);
    assert.equal(after.findings.filter((f) => f.kind === 'fiscal_year_link').length, 0);
  });
});
