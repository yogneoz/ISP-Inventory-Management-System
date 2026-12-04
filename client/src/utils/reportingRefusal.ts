/**
 * A refused reporting window, turned into something an operator can act on.
 *
 * The API answers a bad period with a typed 400 (`INVALID_BS_MONTH`,
 * `CONFLICTING_WINDOW`, `BS_PERIOD_NOT_SEEDED`, …). A register that renders
 * only `message` — or worse, an empty table — leaves the person guessing, so
 * the code is kept alongside a sentence written for the screen and the code
 * itself stays visible as a badge for support.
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
