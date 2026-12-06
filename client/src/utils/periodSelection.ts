/**
 * The period a register asks for — one value that covers both calendars.
 *
 * A selection is either an AD range or a named BS period. It is turned into
 * request parameters here and resolved to AD bounds by the SAME pure resolver
 * the server uses (`shared/bsReporting.ts`), so the client never does calendar
 * arithmetic of its own and a picker cannot disagree with the figures.
 *
 * The BS kinds deliberately do not also send `from`/`to`: the API refuses a
 * request that names two periods at once (`CONFLICTING_WINDOW`), and the whole
 * point of the BS parameter is that the server resolves it from `bs_months`.
 *
 * The fiscal year itself is NOT a register filter. The header bar already owns
 * it (`ScopeContext.selectedFiscalYearId`) and every register follows that
 * choice, so the picker only offers the months and quarters inside it.
 */
import {
  BS_QUARTER_LABELS,
  buildReportingQuery,
  resolveReportingWindow,
  type BsMonthRow,
  type ReportingWindow,
} from '../../../shared/bsReporting';

export type PeriodCalendar = 'BS' | 'AD';

export type PeriodSelection =
  | { kind: 'AD'; from: string; to: string }
  | { kind: 'BS_MONTH'; value: string }
  | { kind: 'BS_QUARTER'; value: string }
  | { kind: 'BS_FISCAL_YEAR'; value: string };

export const AD_SELECTION = (from: string, to: string): PeriodSelection => ({ kind: 'AD', from, to });

/** Request parameters for one selection, before the branch argument. */
export function periodSelectionParams(selection: PeriodSelection): Record<string, string> {
  switch (selection.kind) {
    case 'BS_MONTH':
      return { calendar: 'BS', bsMonth: selection.value };
    case 'BS_QUARTER':
      return { calendar: 'BS', bsQuarter: selection.value };
    case 'BS_FISCAL_YEAR':
      return { calendar: 'BS', bsFiscalYear: selection.value };
    default: {
      // An AD range keeps today's shape: no `calendar` param, no BS parameter.
      const params: Record<string, string> = {};
      if (selection.from) params.from = selection.from;
      if (selection.to) params.to = selection.to;
      return params;
    }
  }
}

/**
 * The applied query string for a read, in the canonical parameter order
 * (`branchId`, `fy`, `calendar`, `period`, `bsMonth`, `bsQuarter`, `from`,
 * `to`, …). Two screens that mean the same period build the same URL.
 */
export function periodSelectionQuery(
  selection: PeriodSelection,
  branchId?: string,
  extra: Record<string, unknown> = {}
): string {
  const params = {
    ...(branchId && branchId !== 'ALL' ? { branchId } : {}),
    ...periodSelectionParams(selection),
    ...extra,
  };
  const query = buildReportingQuery(params);
  return query ? `?${query}` : '';
}

/**
 * The AD bounds of a selection, resolved through the shared rule.
 *
 * `null` when the selection cannot be resolved — an unseeded BS period, or a
 * half-typed AD range — which is exactly the moment a screen shows its refused
 * message instead of querying.
 */
export function periodSelectionWindow(
  selection: PeriodSelection,
  months: BsMonthRow[]
): ReportingWindow | null {
  try {
    if (selection.kind === 'AD') {
      if (!selection.from || !selection.to) return null;
      return resolveReportingWindow({ from: selection.from, to: selection.to }, []);
    }
    return resolveReportingWindow({ ...periodSelectionParams(selection) }, months);
  } catch (_err) {
    return null;
  }
}

export interface BsPeriodOption {
  value: string;
  label: string;
}

export interface BsPeriodOptions {
  months: BsPeriodOption[];
  quarters: BsPeriodOption[];
}

const monthKey = (year: number, month: number): string =>
  `${year}-${String(month).padStart(2, '0')}`;

const sortedMonths = (months: BsMonthRow[]): BsMonthRow[] =>
  [...months].sort((a, b) => a.bsYear - b.bsYear || a.bsMonth - b.bsMonth);

/**
 * Picker options: the twelve months and four quarters of ONE fiscal year.
 *
 * The fiscal year comes from the header (e.g. `2082-83`). When the dimension
 * holds several years, showing every seeded month is what made the old picker
 * a 24-row list; here only the selected year is offered. Without a label the
 * newest seeded year is used, so the control still renders while bootstrap
 * resolves. A month the calendar does not carry is never offered.
 *
 * Labels are deliberately year-free (`Baisakh`, `Q1 · Shrawan–Ashwin`): the
 * fiscal year is already on screen in the header, and repeating it in every
 * option is what made the filter card noisy.
 */
export function bsPeriodOptions(months: BsMonthRow[], fiscalYear?: string): BsPeriodOptions {
  const sorted = sortedMonths(months);
  const wanted = String(fiscalYear || '').trim();
  const forYear = wanted
    ? sorted.filter((row) => row.fiscalYear === wanted)
    : sorted;

  // Only one fiscal year may be offered. If the caller named one that is not
  // seeded, fall back to the newest year present rather than inventing months.
  const target = forYear.length > 0
    ? forYear
    : sorted.filter((row) => row.fiscalYear === sorted[sorted.length - 1]?.fiscalYear);

  const monthsShown = target.map((row) => ({
    value: monthKey(row.bsYear, row.bsMonth),
    label: row.bsMonthName,
  }));

  const quarters = new Map<string, string>();
  for (const row of target) {
    const value = `${row.bsYear}-${row.quarter}`;
    if (quarters.has(value)) continue;
    const monthsLabel = BS_QUARTER_LABELS[row.quarter as keyof typeof BS_QUARTER_LABELS];
    quarters.set(value, `${row.quarter}${monthsLabel ? ` · ${monthsLabel}` : ''}`);
  }

  return {
    months: monthsShown,
    quarters: [...quarters.entries()].map(([value, label]) => ({ value, label })),
  };
}
