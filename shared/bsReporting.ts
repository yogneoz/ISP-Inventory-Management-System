/**
 * AD/BS reporting windows — one pure resolver shared by both tiers.
 *
 * A report is filtered by days, never by a second copy of the calendar. A BS
 * month, quarter or fiscal year is resolved to its authoritative AD bounds
 * from the `bs_months` dimension BEFORE the SQL predicate runs, so every
 * `*_date_ad` index and the `gl_journals(journal_date_ad)` partitions still
 * prune (docs/dual-date-reporting-plan.md §4-§5).
 *
 * Nothing here touches a database or a clock: the caller passes the month
 * dimension in, so the rules are unit-testable and the server and the client
 * cannot disagree about where "Magh 2082" starts. `bs_months` is derived from
 * `bs_day_records` by `rebuild_bs_months()`, which is what keeps 29-32 day
 * months and provisional BS years out of this file.
 */

export type ReportingCalendar = 'AD' | 'BS';

/** One row of the `bs_months` dimension (`scripts/schema.sql:1476`). */
export interface BsMonthRow {
  bsYear: number;
  bsMonth: number;
  /** First BS day of the month, `YYYY-MM-DD` (a trailing ' BS' is ignored). */
  bsDate: string;
  /** First AD day of the month; the bound a `*_date_ad` predicate uses. */
  adDate: string;
  /** Last AD day of the month, inclusive. */
  adEndDate: string;
  /** Last BS day of the month. */
  bsEndDate: string;
  bsMonthName: string;
  bsMonthNameNp: string;
  fiscalYear: string;
  quarter: string;
}

/**
 * The resolved window every report echoes back, so a screen labels a result set
 * without deriving a calendar of its own.
 *
 * BS scalars stay null for an AD window: month granularity cannot say which BS
 * day an AD edge falls on (`bs_day_records` can, per row), and inventing one is
 * the class of bug the seeded calendar exists to prevent.
 */
export interface ReportingWindow {
  calendar: ReportingCalendar;
  adFrom: string;
  adTo: string;
  bsFrom: string | null;
  bsTo: string | null;
  bsYear: number | null;
  bsMonth: number | null;
  bsMonthName: string | null;
  bsMonthNameNp: string | null;
  bsQuarter: string | null;
  bsFiscalYear: string | null;
  /** Human BS span for the window, e.g. `Kartik 2082 BS – Poush 2082 BS`. */
  bsRangeLabel: string | null;
  /** Primary label for the control that produced the window. */
  label: string;
}

export type ReportingWindowErrorCode =
  | 'INVALID_CALENDAR'
  | 'INVALID_DATE'
  | 'INVALID_BS_MONTH'
  | 'INVALID_BS_QUARTER'
  | 'INVALID_BS_FISCAL_YEAR'
  | 'INCOMPLETE_RANGE'
  | 'RANGE_REVERSED'
  | 'CONFLICTING_WINDOW'
  | 'EMPTY_WINDOW'
  | 'BS_PERIOD_NOT_SEEDED'
  | 'DUAL_DATE_DISABLED';

/** A refused window. Always a 400: the caller asked for days that do not add up. */
export class ReportingWindowError extends Error {
  readonly code: ReportingWindowErrorCode;
  readonly status = 400;

  constructor(code: ReportingWindowErrorCode, message: string) {
    super(message);
    this.name = 'ReportingWindowError';
    this.code = code;
  }
}

/**
 * The BS quarter rule, from `getNepaliQuarter` (client/src/utils/nepaliCalendar.ts:545).
 * Stored on every `bs_day_records`/`bs_months` row; repeated here only as the
 * label a picker shows.
 */
export const BS_QUARTERS = ['Q1', 'Q2', 'Q3', 'Q4'] as const;
export type BsQuarter = (typeof BS_QUARTERS)[number];

export const BS_QUARTER_LABELS: Record<BsQuarter, string> = {
  Q1: 'Shrawan–Ashwin',
  Q2: 'Kartik–Poush',
  Q3: 'Magh–Chaitra',
  Q4: 'Baisakh–Ashad',
};

const BS_QUARTER_MONTHS: Record<BsQuarter, readonly number[]> = {
  Q1: [4, 5, 6],
  Q2: [7, 8, 9],
  Q3: [10, 11, 12],
  Q4: [1, 2, 3],
};

/** `2082` -> `2082-83`, the label `bs_months.fiscal_year` carries. */
export function bsFiscalYearLabel(bsYear: number): string {
  return `${bsYear}-${String((bsYear + 1) % 100).padStart(2, '0')}`;
}

/** Quarter of a BS month, by the national rule (Shrawan starts Q1). */
export function bsQuarterOfMonth(bsMonth: number): BsQuarter {
  for (const quarter of BS_QUARTERS) {
    if (BS_QUARTER_MONTHS[quarter].includes(bsMonth)) return quarter;
  }
  return 'Q4';
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real `YYYY-MM-DD` day (round-trips through UTC, so 2026-02-30 fails). */
export function isIsoDate(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function bareBsDate(value: string): string {
  return String(value || '').replace(/\s*BS\s*$/i, '').trim();
}

function monthLabel(row: BsMonthRow): string {
  return `${row.bsMonthName} ${row.bsYear} BS`;
}

function rowsLabel(rows: BsMonthRow[]): string | null {
  if (rows.length === 0) return null;
  if (rows.length === 1) return monthLabel(rows[0]);
  return `${monthLabel(rows[0])} – ${monthLabel(rows[rows.length - 1])}`;
}

/** The seeded span, phrased the way `bsDateFailureMessage` phrases it. */
export function bsMonthCoverageLabel(months: BsMonthRow[]): string {
  if (!months || months.length === 0) return 'No BS months are seeded yet.';
  const sorted = sortMonths(months);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  return `The seeded BS calendar covers BS ${first.bsYear}-${String(first.bsMonth).padStart(2, '0')} to ${last.bsYear}-${String(last.bsMonth).padStart(2, '0')}.`;
}

function sortMonths(months: BsMonthRow[]): BsMonthRow[] {
  return [...months].sort((a, b) => a.bsYear - b.bsYear || a.bsMonth - b.bsMonth);
}

/** The month row whose AD span contains `adDate`, or null. */
export function bsMonthContaining(months: BsMonthRow[], adDate: string): BsMonthRow | null {
  if (!isIsoDate(adDate)) return null;
  const day = adDate.trim();
  return months.find((row) => row.adDate <= day && day <= row.adEndDate) || null;
}

/** Input of {@link resolveReportingWindow}; every field is raw request text. */
export interface ReportingWindowInput {
  calendar?: string | null;
  from?: string | null;
  to?: string | null;
  asOf?: string | null;
  bsMonth?: string | null;
  bsQuarter?: string | null;
  bsFiscalYear?: string | null;
  /** False for an international company: BS selectors are refused, not ignored. */
  dualDateEnabled?: boolean;
}

function requireAdDate(value: string, field: string): string {
  if (!isIsoDate(value)) {
    throw new ReportingWindowError(
      'INVALID_DATE',
      `${field} must be a real date in YYYY-MM-DD form (received "${value}").`
    );
  }
  return value.trim();
}

function bsPeriodWindow(
  input: ReportingWindowInput,
  rows: BsMonthRow[],
  label: string
): ReportingWindow {
  const sorted = sortMonths(rows);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  return {
    calendar: 'BS',
    adFrom: first.adDate,
    adTo: last.adEndDate,
    bsFrom: bareBsDate(first.bsDate),
    bsTo: bareBsDate(last.bsEndDate),
    bsYear: first.bsYear,
    bsMonth: sorted.length === 1 ? first.bsMonth : null,
    bsMonthName: sorted.length === 1 ? first.bsMonthName : null,
    bsMonthNameNp: sorted.length === 1 ? first.bsMonthNameNp : null,
    bsQuarter: first.quarter || bsQuarterOfMonth(first.bsMonth),
    bsFiscalYear: first.fiscalYear,
    bsRangeLabel: rowsLabel(sorted),
    label,
  };
}

function notSeeded(months: BsMonthRow[], what: string): never {
  throw new ReportingWindowError(
    'BS_PERIOD_NOT_SEEDED',
    `${what} is not in the seeded BS calendar. ${bsMonthCoverageLabel(months)} Seed the missing BS year from Administration & Governance → BS Calendar Utility (Super Admin).`
  );
}

/**
 * Resolve one request window to AD bounds.
 *
 * Exactly one selector may be present: `bsMonth`, `bsQuarter`, `bsFiscalYear`,
 * or the AD pair `from`/`to` (or `asOf`). A BS selector is refused — not
 * silently ignored — when dual-date reporting is off for the company, because
 * an empty result set would look like "no transactions" instead of "not
 * applicable".
 */
export function resolveReportingWindow(
  input: ReportingWindowInput,
  months: BsMonthRow[]
): ReportingWindow {
  const dualDateEnabled = input.dualDateEnabled !== false;
  const calendar = String(input.calendar || '').trim().toUpperCase();
  const bsMonth = String(input.bsMonth || '').trim();
  const bsQuarter = String(input.bsQuarter || '').trim().toUpperCase();
  const bsFiscalYear = String(input.bsFiscalYear || '').trim();
  const from = String(input.from || '').trim();
  const to = String(input.to || '').trim();
  const asOf = String(input.asOf || '').trim();

  if (calendar && calendar !== 'AD' && calendar !== 'BS') {
    throw new ReportingWindowError(
      'INVALID_CALENDAR',
      `calendar must be AD or BS (received "${input.calendar}").`
    );
  }

  const bsSelectors = [bsMonth, bsQuarter, bsFiscalYear].filter(Boolean);
  if (bsSelectors.length > 0 && !dualDateEnabled) {
    throw new ReportingWindowError(
      'DUAL_DATE_DISABLED',
      'Dual-date reporting is disabled for this company. Filter with from/to AD dates instead.'
    );
  }
  if (bsSelectors.length > 0 && calendar === 'AD') {
    throw new ReportingWindowError(
      'CONFLICTING_WINDOW',
      'calendar=AD filters AD dates directly, so a BS period cannot be combined with it.'
    );
  }
  if (bsSelectors.length + (asOf ? 1 : 0) + (from || to ? 1 : 0) > 1) {
    throw new ReportingWindowError(
      'CONFLICTING_WINDOW',
      'Use one period at a time: from/to, asOf, bsMonth, bsQuarter or bsFiscalYear.'
    );
  }

  if (bsMonth) {
    const match = /^(\d{4})-(\d{1,2})$/.exec(bsMonth);
    if (!match) {
      throw new ReportingWindowError(
        'INVALID_BS_MONTH',
        `bsMonth must be a BS month in YYYY-MM form (received "${bsMonth}").`
      );
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (month < 1 || month > 12) {
      throw new ReportingWindowError('INVALID_BS_MONTH', `bsMonth ${bsMonth} has no month 1-12.`);
    }
    const row = months.find((m) => m.bsYear === year && m.bsMonth === month);
    if (!row) notSeeded(months, `BS month ${year}-${String(month).padStart(2, '0')}`);
    return bsPeriodWindow(input, [row as BsMonthRow], monthLabel(row as BsMonthRow));
  }

  if (bsQuarter) {
    const match = /^(\d{4})-Q([1-4])$/.exec(bsQuarter);
    if (!match) {
      throw new ReportingWindowError(
        'INVALID_BS_QUARTER',
        `bsQuarter must be a BS quarter in YYYY-Q1..Q4 form (received "${bsQuarter}").`
      );
    }
    const year = Number(match[1]);
    const quarter = `Q${match[2]}` as BsQuarter;
    const quarterRows = sortMonths(
      months.filter((m) => m.bsYear === year && (m.quarter || bsQuarterOfMonth(m.bsMonth)) === quarter)
    );
    if (quarterRows.length === 0) notSeeded(months, `BS quarter ${year}-${quarter}`);
    const label = `${quarter} ${year} BS · ${BS_QUARTER_LABELS[quarter]}`;
    return bsPeriodWindow(input, quarterRows, label);
  }

  if (bsFiscalYear) {
    const match = /^(\d{4})-(\d{2})$/.exec(bsFiscalYear);
    if (!match) {
      throw new ReportingWindowError(
        'INVALID_BS_FISCAL_YEAR',
        `bsFiscalYear must be a BS fiscal year in YYYY-YY form (received "${bsFiscalYear}").`
      );
    }
    const year = Number(match[1]);
    const label = bsFiscalYearLabel(year);
    if (label !== `${year}-${match[2]}`) {
      throw new ReportingWindowError(
        'INVALID_BS_FISCAL_YEAR',
        `bsFiscalYear ${bsFiscalYear} does not end in ${label.slice(-2)}; a BS fiscal year runs ${year}-${label.slice(-2)}.`
      );
    }
    const yearRows = sortMonths(months.filter((m) => String(m.fiscalYear || '').trim() === label));
    if (yearRows.length === 0) notSeeded(months, `BS fiscal year ${label}`);
    return bsPeriodWindow(input, yearRows, `FY ${label} BS`);
  }

  if (asOf) {
    const day = requireAdDate(asOf, 'asOf');
    return adWindow(day, day, months, `As of ${day}`, true);
  }

  if (from || to) {
    if (!from || !to) {
      throw new ReportingWindowError('INCOMPLETE_RANGE', 'from and to must be supplied together.');
    }
    const start = requireAdDate(from, 'from');
    const end = requireAdDate(to, 'to');
    if (start > end) {
      throw new ReportingWindowError('RANGE_REVERSED', 'from must not be after to.');
    }
    return adWindow(start, end, months, start === end ? start : `${start} → ${end}`, false);
  }

  throw new ReportingWindowError(
    'EMPTY_WINDOW',
    'A period is required: from/to, asOf, bsMonth, bsQuarter or bsFiscalYear.'
  );
}

function adWindow(
  adFrom: string,
  adTo: string,
  months: BsMonthRow[],
  label: string,
  pointInTime: boolean
): ReportingWindow {
  const firstMonth = bsMonthContaining(months, adFrom);
  const lastMonth = bsMonthContaining(months, adTo);
  const covering: BsMonthRow[] = [];
  if (firstMonth && lastMonth) {
    for (const row of sortMonths(months)) {
      if (row.adDate >= firstMonth.adDate && row.adEndDate <= lastMonth.adEndDate) covering.push(row);
    }
  }
  return {
    calendar: 'AD',
    adFrom,
    adTo,
    bsFrom: null,
    bsTo: null,
    bsYear: null,
    bsMonth: null,
    bsMonthName: null,
    bsMonthNameNp: null,
    bsQuarter: null,
    bsFiscalYear: null,
    bsRangeLabel: pointInTime ? rowsLabel(covering.slice(0, 1)) : rowsLabel(covering),
    label,
  };
}

/**
 * Canonical order of the reporting query string. Two screens that mean the same
 * filter must produce the same URL: the register caches, the export filenames
 * and `tests/bsReportingWindow.test.ts` all key off it.
 */
export const REPORTING_QUERY_PARAM_ORDER = [
  'branchId',
  'fy',
  'calendar',
  'period',
  'bsMonth',
  'bsQuarter',
  'from',
  'to',
  'asOf',
  'accountId',
  'partyId',
  'taxCode',
  'status',
  'q',
  'groupBy',
  'view',
  'sort',
  'page',
  'limit',
] as const;

export type ReportingQueryParam = (typeof REPORTING_QUERY_PARAM_ORDER)[number];

/**
 * Drop empty values and sort the survivors into {@link REPORTING_QUERY_PARAM_ORDER};
 * unknown keys keep their insertion order after the known ones so a filter this
 * list has not learned yet is passed through, never silently dropped.
 */
export function orderReportingQuery(
  params: Record<string, unknown> | null | undefined
): Array<[string, string]> {
  const remaining = new Map<string, string>();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text === '') continue;
    remaining.set(key, text);
  }
  const ordered: Array<[string, string]> = [];
  for (const key of REPORTING_QUERY_PARAM_ORDER) {
    const value = remaining.get(key);
    if (value !== undefined) {
      ordered.push([key, value]);
      remaining.delete(key);
    }
  }
  for (const [key, value] of remaining) ordered.push([key, value]);
  return ordered;
}

/** The canonical query string for a reporting request (no leading `?`). */
export function buildReportingQuery(params: Record<string, unknown> | null | undefined): string {
  return orderReportingQuery(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
}

function firstString(value: unknown): string {
  if (Array.isArray(value)) return firstString(value[0]);
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * The window fields of a query object (Express `req.query`, `URLSearchParams`
 * or a plain record), validated only for the calendar switch. Everything else
 * is validated when the window is resolved, because a bad `from` is only a
 * problem when `from` is actually the selector in use.
 */
export function parseReportingWindowQuery(
  query: Record<string, unknown> | null | undefined
): ReportingWindowInput {
  const source = query || {};
  const calendar = firstString(source.calendar).toUpperCase();
  if (calendar && calendar !== 'AD' && calendar !== 'BS') {
    throw new ReportingWindowError(
      'INVALID_CALENDAR',
      `calendar must be AD or BS (received "${calendar}").`
    );
  }
  return {
    calendar: calendar || null,
    from: firstString(source.from) || null,
    to: firstString(source.to) || null,
    asOf: firstString(source.asOf) || null,
    bsMonth: firstString(source.bsMonth) || null,
    bsQuarter: firstString(source.bsQuarter) || null,
    bsFiscalYear: firstString(source.bsFiscalYear) || null,
  };
}

/**
 * The window as every report returns it. The API spells the AD edges `fromAd` /
 * `toAd` because that is what a screen prints; the resolver keeps `adFrom` /
 * `adTo` internally so a typo cannot silently swap the two calendars.
 */
export interface ReportingWindowPayload {
  calendar: ReportingCalendar;
  fromAd: string;
  toAd: string;
  label: string;
  bsFrom: string | null;
  bsTo: string | null;
  bsYear: number | null;
  bsMonth: number | null;
  bsMonthName: string | null;
  bsMonthNameNp: string | null;
  bsQuarter: string | null;
  bsFiscalYear: string | null;
  bsRangeLabel: string | null;
}

/** Serialise a resolved window for a JSON response (`window` in every report). */
export function reportingWindowPayload(window: ReportingWindow): ReportingWindowPayload {
  return {
    calendar: window.calendar,
    fromAd: window.adFrom,
    toAd: window.adTo,
    label: window.label,
    bsFrom: window.bsFrom,
    bsTo: window.bsTo,
    bsYear: window.bsYear,
    bsMonth: window.bsMonth,
    bsMonthName: window.bsMonthName,
    bsMonthNameNp: window.bsMonthNameNp,
    bsQuarter: window.bsQuarter,
    bsFiscalYear: window.bsFiscalYear,
    bsRangeLabel: window.bsRangeLabel,
  };
}

/** True when the request names a BS period, i.e. the month dimension is needed. */
export function hasBsPeriodSelector(input: ReportingWindowInput): boolean {
  return Boolean(input.bsMonth || input.bsQuarter || input.bsFiscalYear);
}
