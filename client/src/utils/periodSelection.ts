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
 */
import {
  BS_QUARTER_LABELS,
  bsFiscalYearLabel,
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

/** The period as a person reads it; falls back to the AD bounds. */
export function periodSelectionLabel(
  selection: PeriodSelection,
  months: BsMonthRow[]
): string {
  if (selection.kind === 'AD') {
    if (!selection.from) return selection.to ? `As of ${selection.to}` : '';
    return selection.from === selection.to ? selection.from : `${selection.from} → ${selection.to}`;
  }
  return periodSelectionWindow(selection, months)?.label || selection.value;
}

export interface BsPeriodOption {
  value: string;
  label: string;
}

export interface BsPeriodOptions {
  months: BsPeriodOption[];
  quarters: BsPeriodOption[];
  fiscalYears: BsPeriodOption[];
}

const monthKey = (year: number, month: number): string =>
  `${year}-${String(month).padStart(2, '0')}`;

const sortedMonths = (months: BsMonthRow[]): BsMonthRow[] =>
  [...months].sort((a, b) => a.bsYear - b.bsYear || a.bsMonth - b.bsMonth);

/**
 * Picker options come straight from the seeded dimension: a month the calendar
 * does not have is never offered, and a quarter list never invents a quarter
 * whose months are missing.
 */
export function bsPeriodOptions(months: BsMonthRow[]): BsPeriodOptions {
  const sorted = sortedMonths(months);
  const monthOptions = sorted.map((row) => ({
    value: monthKey(row.bsYear, row.bsMonth),
    label: `${row.bsMonthName} ${row.bsYear} BS`,
  }));

  const quarterKeys = new Set<string>();
  for (const row of sorted) {
    quarterKeys.add(`${row.bsYear}-${row.quarter}`);
  }
  const quarters = [...quarterKeys]
    .sort()
    .map((value) => {
      const [year, quarter] = value.split('-');
      const monthsLabel = BS_QUARTER_LABELS[quarter as keyof typeof BS_QUARTER_LABELS];
      return {
        value,
        label: `${year} ${quarter}${monthsLabel ? ` · ${monthsLabel}` : ''} BS`,
      };
    });

  const fiscalYears = [...new Set(sorted.map((row) => row.fiscalYear))]
    .sort()
    .map((label) => ({ value: label, label: `FY ${label} BS` }));

  return { months: monthOptions, quarters, fiscalYears };
}

/** A BS selection that the current dimension can answer, or null. */
export function firstBsSelection(
  months: BsMonthRow[],
  kind: 'BS_MONTH' | 'BS_QUARTER' | 'BS_FISCAL_YEAR'
): PeriodSelection | null {
  const options = bsPeriodOptions(months);
  const list =
    kind === 'BS_MONTH' ? options.months : kind === 'BS_QUARTER' ? options.quarters : options.fiscalYears;
  const latest = list[list.length - 1];
  return latest ? ({ kind, value: latest.value } as PeriodSelection) : null;
}

/** `2083`, `2083-84` → the fiscal-year label the dimension carries. */
export function normalizeFiscalYear(value: string): string {
  const match = /^(\d{4})$/.exec(value.trim());
  if (!match) return value.trim();
  return bsFiscalYearLabel(Number(match[1]));
}
