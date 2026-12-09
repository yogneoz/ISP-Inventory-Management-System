/**
 * The company's calendar settings, held in memory for the write guards.
 *
 * Three `company_profile` columns decide how dates behave app-wide
 * (docs/dual-date-reporting-plan.md §6):
 *
 *   - `dual_date_enabled` — false is an international tenant: every BS label,
 *     picker and export column disappears and a write never blocks on a
 *     missing `bs_day_records` row. It is a DISPLAY switch only: a day
 *     `bs_day_records` covers is still stored with its real BS value, so
 *     turning the switch back on shows correct history.
 *   - `default_calendar` — seeds a new operator's `dateMode`; the user may
 *     still switch while dual-date reporting is on.
 *   - `business_time_zone` — display/export only. Business dates stay
 *     Asia/Kathmandu: `bs_day_records` maps each AD day to exactly one BS day,
 *     so computing business dates in another zone would give one instant two
 *     BS dates depending on the code path (`shared/businessDate.ts` exists to
 *     prevent exactly that). It is immutable once transactions exist.
 *
 * This module is a plain holder so `utils/bsDate.ts` can consult it without
 * importing application state (which would be a cycle); `state/runtimeState.ts`
 * is the single writer.
 */

export type CompanyCalendarMode = 'BS' | 'AD';

export const COMPANY_CALENDAR_MODES: readonly CompanyCalendarMode[] = ['BS', 'AD'];

/** Nepal's business zone. Not a default that a tenant edits into UTC. */
export const BUSINESS_TIME_ZONE = 'Asia/Kathmandu';

export interface CompanyCalendarSettings {
  dualDateEnabled: boolean;
  defaultCalendar: CompanyCalendarMode;
  businessTimeZone: string;
}

const DEFAULTS: CompanyCalendarSettings = {
  dualDateEnabled: true,
  defaultCalendar: 'BS',
  businessTimeZone: BUSINESS_TIME_ZONE,
};

let current: CompanyCalendarSettings = { ...DEFAULTS };

/** `'ad'`/`' BS '` -> the mode, anything else -> null (a 400, never a guess). */
export function normalizeCalendarMode(value: unknown): CompanyCalendarMode | null {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return text === 'BS' || text === 'AD' ? text : null;
}

/** Whether the runtime's `Intl` accepts the zone name (throws for garbage). */
export function isValidTimeZone(value: unknown): boolean {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: text });
    return true;
  } catch (_err) {
    return false;
  }
}

/** Row/partial profile -> settings, substituting documented defaults. */
export function normalizeCompanyCalendarSettings(
  profile: { dualDateEnabled?: unknown; defaultCalendar?: unknown; businessTimeZone?: unknown } | null | undefined
): CompanyCalendarSettings {
  const source = profile || {};
  return {
    dualDateEnabled: source.dualDateEnabled !== false,
    defaultCalendar: normalizeCalendarMode(source.defaultCalendar) || DEFAULTS.defaultCalendar,
    businessTimeZone: isValidTimeZone(source.businessTimeZone)
      ? String(source.businessTimeZone).trim()
      : DEFAULTS.businessTimeZone,
  };
}

export function setCompanyCalendarSettings(next: CompanyCalendarSettings): void {
  current = { ...next };
}

export function getCompanyCalendarSettings(): CompanyCalendarSettings {
  return { ...current };
}

export function isDualDateEnabled(): boolean {
  return current.dualDateEnabled;
}

export function resetCompanyCalendarSettings(): void {
  current = { ...DEFAULTS };
}
