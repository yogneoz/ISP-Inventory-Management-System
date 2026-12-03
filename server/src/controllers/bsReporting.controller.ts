/**
 * BS reporting reference data.
 *
 * `GET /api/accounting/bs-months` serves the `bs_months` dimension so a period
 * picker offers real BS months (their exact AD bounds included) instead of
 * recomputing month lengths on the client. It is reference data, not a report:
 * no branch scope, no money, one cached read.
 */
import type { Response } from 'express';
import { ApiError } from '../errors/ApiError';
import { getPgConnected, pgPool } from '../app';
import { loadBsMonthRows } from '../models/bsPeriod.repo';
import { BS_QUARTERS, BS_QUARTER_LABELS, bsQuarterOfMonth } from '../../../shared/bsReporting';
import { getCompanyCalendarSettings } from '../config/companyCalendar';

const monthKey = (year: number, month: number): string => `${year}-${String(month).padStart(2, '0')}`;

/** GET /api/accounting/bs-months */
export async function get_bsMonths(_req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const months = await loadBsMonthRows(pgPool);
  const calendar = getCompanyCalendarSettings();
  const first = months[0];
  const last = months[months.length - 1];
  res.json({
    months,
    // What the picker needs to offer its selectors without re-deriving the
    // calendar: the quarters that exist, with their national labels.
    quarters: Array.from(new Set(months.map((month) => month.quarter || bsQuarterOfMonth(month.bsMonth))))
      .sort()
      .map((quarter) => ({
        quarter,
        label: BS_QUARTER_LABELS[quarter as (typeof BS_QUARTERS)[number]] || '',
      })),
    fiscalYears: Array.from(new Set(months.map((month) => month.fiscalYear)))
      .sort()
      .map((label) => ({ label, bsYear: Number(String(label).slice(0, 4)) || null })),
    coverage: {
      months: months.length,
      bsFrom: first ? monthKey(first.bsYear, first.bsMonth) : null,
      bsTo: last ? monthKey(last.bsYear, last.bsMonth) : null,
      adFrom: first ? first.adDate : null,
      adTo: last ? last.adEndDate : null,
    },
    dualDateEnabled: calendar.dualDateEnabled,
    defaultCalendar: calendar.defaultCalendar,
  });
}
