/**
 * A refused reporting window or reporting-calendar save, turned into something
 * an operator can act on.
 *
 * The API answers a bad period with a typed 400 (`INVALID_BS_MONTH`,
 * `CONFLICTING_WINDOW`, `BS_PERIOD_NOT_SEEDED`, …) and the company-profile save
 * with the same shape (`INVALID_CALENDAR`, `INVALID_TIME_ZONE`,
 * `TIME_ZONE_LOCKED`, …). A screen that renders only `message` — or worse, an
 * empty table — leaves the person guessing, so the code is kept alongside a
 * sentence written for the screen and the code itself stays visible as a badge
 * for support. One mapping serves both, so a code cannot mean two things.
 */
export interface ReportingRefusal {
  /** The typed code from the 400 body, when the failure carried one. */
  code: string | null;
  /** What to tell the operator. */
  message: string;
}

const REFUSAL_GUIDANCE: Record<string, string> = {
  INVALID_CALENDAR: 'The reporting calendar must be AD or BS.',
  INVALID_DATE: 'A reporting date must be a real calendar day, written YYYY-MM-DD.',
  INVALID_BS_MONTH: 'That BS month does not exist. Pick a month from the BS month list.',
  INVALID_BS_QUARTER: 'A BS quarter is written YYYY-Q1 through YYYY-Q4.',
  INVALID_BS_FISCAL_YEAR: 'A BS fiscal year is written YYYY-YY, for example 2083-84.',
  INCOMPLETE_RANGE: 'Pick both a start and an end date, or clear both to report from inception.',
  RANGE_REVERSED: 'The start date falls after the end date. Reverse the range and try again.',
  CONFLICTING_WINDOW:
    'Pick one period: a BS month, quarter or fiscal year, or an AD range — not both.',
  EMPTY_WINDOW: 'That period contains no days to report on.',
  BS_PERIOD_NOT_SEEDED:
    'The BS calendar has no seeded months for that period. Pick a seeded BS month or ask an administrator to seed the BS calendar.',
  DUAL_DATE_DISABLED:
    'This company reports in AD dates only, so BS periods are not available here.',
  // The company-profile save (Phase 4). Same envelope, same mapping.
  INVALID_DUAL_DATE_FLAG: 'Dual-date reporting is either on or off; send true or false.',
  CALENDAR_REQUIRES_DUAL_DATES:
    'A BS default calendar needs dual-date reporting. Switch dual dates on, or choose AD as the default calendar.',
  INVALID_TIME_ZONE:
    'That is not a known time zone. Use an IANA name such as Asia/Kathmandu, UTC or Europe/London.',
  TIME_ZONE_LOCKED:
    'The business time zone cannot change once the ledger has transactions: posted business dates are anchored to the zone they were recorded in.',
};

export function reportingRefusal(error: unknown): ReportingRefusal {
  const body = (error as { body?: { code?: unknown } } | null)?.body;
  const bodyCode = body && typeof body.code === 'string' ? body.code : null;
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = bodyCode || (rawCode !== undefined && rawCode !== null ? String(rawCode) : null);
  const serverMessage = (error as { message?: unknown } | null)?.message;
  const guidance = code ? REFUSAL_GUIDANCE[code] : undefined;
  const message =
    guidance ||
    (typeof serverMessage === 'string' && serverMessage.trim() ? serverMessage : '') ||
    'The reporting period could not be read.';
  return { code, message };
}

/** `CONFLICTING_WINDOW` → `Conflicting window`, for the badge beside a refusal. */
export function refusalBadge(code: string | null): string {
  if (!code) return '';
  const words = code.toLowerCase().replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
