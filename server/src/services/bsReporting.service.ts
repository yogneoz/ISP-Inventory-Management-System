/**
 * Resolve one reporting request's date window.
 *
 * Translates query input (AD range, `asOf`, BS month/quarter/fiscal year) into
 * the AD bounds every repository filters on, and turns a refused window into the
 * same 400 the BS write guards use. The rule itself is pure and shared
 * (`shared/bsReporting.ts`); this module only supplies the month dimension from
 * `bs_months` and the company's dual-date switch.
 */
import { ApiError } from '../errors/ApiError';
import {
  hasBsPeriodSelector,
  parseReportingWindowQuery,
  resolveReportingWindow,
  ReportingWindowError,
  type ReportingWindow,
  type ReportingWindowInput,
} from '../../../shared/bsReporting';
import { isDualDateEnabled } from '../config/companyCalendar';
import { loadBsMonthRows, type BsMonthQueryable } from '../models/bsPeriod.repo';

export interface ResolveWindowOptions {
  /** The pool or transaction client the month dimension is read through. */
  client: BsMonthQueryable;
  /** Override for a caller that already resolved the company switch. */
  dualDateEnabled?: boolean;
}

/** True when the input names a BS selector, i.e. the dimension is needed. */
export function needsBsDimension(input: ReportingWindowInput): boolean {
  return hasBsPeriodSelector(input);
}

/**
 * Parse the window fields of a request, converting a refused field into the
 * same coded 400 the rest of this service throws. A caller that only wants to
 * know *which* selector was asked for (the statements default their `from`) uses
 * this without touching the dimension.
 */
export function parseRequestedWindow(
  query: Record<string, unknown> | null | undefined
): ReportingWindowInput {
  try {
    return parseReportingWindowQuery(query);
  } catch (err) {
    if (err instanceof ReportingWindowError) {
      throw new ApiError(err.status, err.message, { code: err.code });
    }
    throw err;
  }
}

/**
 * Resolve `req.query` to a window. BS input is read from `bs_months` before the
 * caller's SQL runs, so the query keeps filtering a plain `DATE` column.
 */
export async function resolveRequestWindow(
  query: Record<string, unknown> | null | undefined,
  options: ResolveWindowOptions
): Promise<ReportingWindow> {
  const input = parseRequestedWindow(query);
  const months = needsBsDimension(input) ? await loadBsMonthRows(options.client) : [];
  try {
    return resolveReportingWindow(
      { ...input, dualDateEnabled: options.dualDateEnabled ?? isDualDateEnabled() },
      months
    );
  } catch (err) {
    if (err instanceof ReportingWindowError) {
      throw new ApiError(err.status, err.message, { code: err.code });
    }
    throw err;
  }
}
