/**
 * The BS month dimension (`bs_months`) — read side.
 *
 * `bs_months` is derived from the authoritative `bs_day_records` by
 * `rebuild_bs_months()` and carries the AD bounds of every BS month. Reports
 * resolve a BS month/quarter/fiscal year to those bounds BEFORE they filter, so
 * a `*_date_ad` index and the `gl_journals(journal_date_ad)` partitions still
 * prune; the join is never wrapped around the date column inside `WHERE`
 * (docs/dual-date-reporting-plan.md §4).
 *
 * The dimension is 96 rows covering eight BS years, so it is cached in memory
 * and invalidated wherever the calendar is rebuilt or re-seeded. `bs_months`
 * itself changes only through `rebuild_bs_months()`.
 */
import type { BsMonthRow } from '../../../shared/bsReporting';

export const BS_MONTH_DIMENSION_SQL = `SELECT bs_year AS "bsYear", bs_month AS "bsMonth",
       bs_date, ad_date::text AS "adDate", ad_end_date::text AS "adEndDate",
       bs_end_date, bs_month_name AS "bsMonthName", bs_month_name_np AS "bsMonthNameNp",
       fiscal_year AS "fiscalYear", quarter
FROM bs_months
ORDER BY bs_year ASC, bs_month ASC`;

export interface BsMonthQueryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[] }>;
}

let cachedRows: BsMonthRow[] | null = null;

/** Map a raw `bs_months` row to the shared shape (numbers survive `pg` as ints). */
export function toBsMonthRow(row: any): BsMonthRow {
  return {
    bsYear: Number(row.bsYear),
    bsMonth: Number(row.bsMonth),
    bsDate: String(row.bsDate ?? row.bs_date ?? ''),
    adDate: String(row.adDate ?? row.ad_date ?? '').slice(0, 10),
    adEndDate: String(row.adEndDate ?? row.ad_end_date ?? '').slice(0, 10),
    bsEndDate: String(row.bsEndDate ?? row.bs_end_date ?? ''),
    bsMonthName: String(row.bsMonthName ?? row.bs_month_name ?? ''),
    bsMonthNameNp: String(row.bsMonthNameNp ?? row.bs_month_name_np ?? ''),
    fiscalYear: String(row.fiscalYear ?? row.fiscal_year ?? ''),
    quarter: String(row.quarter ?? ''),
  };
}

/**
 * The month dimension, cached. An empty result is not cached: an unseeded
 * calendar must start answering as soon as the first seed commits.
 */
export async function loadBsMonthRows(db: BsMonthQueryable): Promise<BsMonthRow[]> {
  if (cachedRows && cachedRows.length > 0) return cachedRows;
  const rows = (await db.query(BS_MONTH_DIMENSION_SQL)).rows.map(toBsMonthRow);
  if (rows.length > 0) cachedRows = rows;
  return rows;
}

/** Drop the cache. Called after every `rebuild_bs_months()` and on re-seed. */
export function invalidateBsMonthDimension(): void {
  cachedRows = null;
}

/** Seed the cache from rows a caller already holds (seeding result, tests). */
export function primeBsMonthDimension(rows: BsMonthRow[]): void {
  cachedRows = rows.length > 0 ? rows.map(toBsMonthRow) : null;
}

/** Exposed for diagnostics: how many month rows the cache is serving. */
export function cachedBsMonthCount(): number {
  return cachedRows?.length || 0;
}
