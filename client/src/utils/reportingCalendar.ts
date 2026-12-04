/**
 * The company's reporting calendar, as the client needs it.
 *
 * Three rules, all stated once here so the header, the register scopes and the
 * settings card cannot drift apart (`docs/dual-date-reporting-plan.md` §6):
 * an AD-only tenant has no BS calendar at all; a saved per-user preference wins
 * while dual dates are on; otherwise the company default decides.
 */

export interface CompanyCalendarProfile {
  dualDateEnabled?: boolean;
  defaultCalendar?: 'BS' | 'AD';
  businessTimeZone?: string;
}

/** Zones worth offering in the settings card; any IANA name is accepted. */
export const TIME_ZONE_OPTIONS = [
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Asia/Dubai',
  'Asia/Singapore',
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
] as const;

/** Why the zone field is not simply another preference. */
export const TIME_ZONE_LOCK_HINT =
  'Display and export only: it locks once a ledger transaction has been posted, because business dates stay anchored to the zone they were posted in.';

/** An international tenant (`dual_date_enabled = false`) has no BS calendar. */
export function isDualDateEnabled(profile: CompanyCalendarProfile | null | undefined): boolean {
  return profile?.dualDateEnabled !== false;
}

/**
 * The calendar a session starts on.
 *
 * `saved` is the operator's own `user_preferences.dateMode`; it only applies
 * while the company reports in dual dates. An AD-only tenant is always AD, so
 * a stale BS preference cannot leave a BS label on an international screen.
 */
export function resolveSessionDateMode(
  saved: unknown,
  profile: CompanyCalendarProfile | null | undefined
): 'BS' | 'AD' {
  if (!isDualDateEnabled(profile)) return 'AD';
  if (saved === 'BS' || saved === 'AD') return saved;
  return profile?.defaultCalendar === 'AD' ? 'AD' : 'BS';
}
