/**
 * Central resolver for the BS (Nepali calendar) display date used in ledger
 * rows and audit entries. The authoritative source is the seeded
 * bs_day_records table, reached via findBsDayRecordForAdDate (PostgreSQL,
 * falling back to the in-memory calendar cache only while PostgreSQL is
 * unreachable). Previously several handlers hardcoded '2083-04-16 BS' /
 * '2083-04-22 BS' — a wrong, fictitious date whenever "today" fell outside
 * that one day (C4).
 */

import { businessDateAD } from '../../../shared/businessDate';
import { findBsDayRecordForAdDate, getInMemoryBsDayRecords, getBsCalendarCoverage, type BsCalendarCoverage, type BsCalendarQueryable } from '../config/bsCalendar';
import { ApiError } from '../errors/ApiError';
import { isDualDateEnabled } from '../config/companyCalendar';

/**
 * What a BS column or screen gets when the calendar has no day record for the
 * date: an explicit marker, never a date.
 *
 * This replaces BS_DATE_FALLBACK = '2083-04-16 BS', which was a real (wrong)
 * date for every day except one — it silently dated ledgers, audit rows and
 * exports to a day that had nothing to do with the operation, and it made an
 * unseeded calendar look seeded. The marker is stored in the same columns (they
 * are VARCHAR(20) and the seeding gap must be visible in exports and reports),
 * and the client shows it verbatim
 * (client/src/utils/nepaliCalendar.ts BS_NOT_SEEDED — pinned together by
 * tests/bsDateMarker.test.ts).
 */
export const BS_NOT_SEEDED = 'BS not seeded';

/** True when a stored/derived BS value is the not-seeded marker rather than a
 *  date. Callers that would otherwise parse the value use this first. */
export function isBsDateMissing(value?: string | null): boolean {
  const cleaned = String(value ?? '').trim();
  return cleaned === '' || cleaned.toLowerCase() === BS_NOT_SEEDED.toLowerCase();
}

/**
 * Resolve the BS display string ("YYYY-MM-DD BS") for an AD date. When no
 * bs_day_records row exists for the date (unseeded calendar) the caller gets
 * BS_NOT_SEEDED: the operator sees that the day is unseeded, instead of a
 * shaped value that looks like a date nobody can verify.
 */
export async function resolveBsDateForLedger(
  adDate?: string | null,
  db?: BsCalendarQueryable
): Promise<string> {
  // dual_date_enabled is a display/export switch, never a statement that a day
  // has no BS equivalent: a covered day is stored with its real BS value even
  // for a tenant that never shows it (tests/financeBsDateWriteGuard.test.ts).
  const ad = String(adDate || businessDateAD()).split('T')[0];
  try {
    const day = await findBsDayRecordForAdDate(ad, db);
    if (day.found && day.record?.bsDate) {
      return `${day.record.bsDate} BS`;
    }
  } catch (_err) {
    // fall through to the marker below
  }
  return BS_NOT_SEEDED;
}

/**
 * Synchronous variant of resolveBsDateForLedger for code paths that cannot
 * await (e.g. the ubiquitous sync logAuditEvent). It answers purely from the
 * in-memory bs_day_records cache that hydrateBsCalendarFromDb refreshes from
 * PostgreSQL at boot and whenever the DB reconnects — same data as the async
 * path, minus the round-trip. When today's row is missing from the cache
 * (unseeded calendar) the caller gets BS_NOT_SEEDED.
 */
export function resolveBsDateForLedgerSync(adDate?: string | null): string {
  // Same rule as resolveBsDateForLedger: the mode hides BS, it does not erase it.
  const ad = String(adDate || businessDateAD()).split('T')[0];
  const record = getInMemoryBsDayRecords().find((r) => r.adDate === ad);
  return record?.bsDate ? `${record.bsDate} BS` : BS_NOT_SEEDED;
}

/** Today's BS display string, resolved synchronously from the cache. Returns
 *  BS_NOT_SEEDED when today is not a seeded calendar day. */
export function todayBs(): string {
  return resolveBsDateForLedgerSync();
}

/**
 * The screen that can actually fix an unseeded BS date, named the way the
 * sidebar shows it (Administration & Governance group). The previous wording
 * named a menu this app does not have, so an operator following the message
 * could not find the screen.
 */
export const BS_SEEDING_SCREEN_PATH = 'Administration & Governance → BS Calendar Utility (Super Admin)';

/**
 * Why a dated operation was refused. The two coverage cases need OPPOSITE
 * instructions from the gap case: a gap is repairable by re-seeding/rebuilding
 * the existing months, while a date past the end of the calendar means the next
 * BS year has never been seeded and every dated operation keeps failing until
 * somebody seeds it.
 */
export type BsDateFailureReason =
  | 'DAY_NOT_SEEDED'
  | 'BEFORE_CALENDAR_COVERAGE'
  | 'AFTER_CALENDAR_COVERAGE';

/** Classifies an AD date against the seeded calendar span. Pure, so the
 *  message text and the reason are unit-testable without a database. */
export function classifyBsDateFailure(adDate: string, coverage: BsCalendarCoverage): BsDateFailureReason {
  if (!adDate) return 'DAY_NOT_SEEDED';
  if (coverage.maxAD && adDate > coverage.maxAD) return 'AFTER_CALENDAR_COVERAGE';
  if (coverage.minAD && adDate < coverage.minAD) return 'BEFORE_CALENDAR_COVERAGE';
  return 'DAY_NOT_SEEDED';
}

/** Builds the operator-facing 400 message: what failed, the exact coverage
 *  span, and the screen that fixes it. */
export function bsDateFailureMessage(
  adDate: string,
  reason: BsDateFailureReason,
  coverage: BsCalendarCoverage
): string {
  const span = coverage.minAD && coverage.maxAD
    ? `The seeded BS calendar currently covers ${coverage.minBS ?? '?'} to ${coverage.maxBS ?? '?'} BS (AD ${coverage.minAD} to ${coverage.maxAD}).`
    : 'No BS calendar days are seeded yet.';
  if (reason === 'AFTER_CALENDAR_COVERAGE') {
    return `BS date is not available for ${adDate}: it is past the end of the seeded BS calendar. ${span} Seed the next BS year from ${BS_SEEDING_SCREEN_PATH}.`;
  }
  if (reason === 'BEFORE_CALENDAR_COVERAGE') {
    return `BS date is not available for ${adDate}: it is before the start of the seeded BS calendar. ${span} Seed the earlier BS year from ${BS_SEEDING_SCREEN_PATH}.`;
  }
  if (!adDate) {
    return `BS date is not available for the requested date. ${span} Seed the missing BS month from ${BS_SEEDING_SCREEN_PATH}.`;
  }
  return `BS date is not available for ${adDate}: that date is inside the seeded range but has no BS day record. ${span} Re-seed or rebuild the BS month arrays from ${BS_SEEDING_SCREEN_PATH}.`;
}

/**
 * Mandatory-BS resolver for service/repository write paths that do not own an
 * Express response. The BS half is derived from bs_day_records for the
 * operation's own AD date, and an unseeded day refuses the write with a 400
 * instead of persisting a guessed or empty date. Client-supplied BS values
 * cannot override the derived one. Pass the transaction client so the lookup
 * is consistent with the write that follows it.
 */
export async function bsDateOrThrow(
  adDate: unknown,
  db?: BsCalendarQueryable
): Promise<string> {
  // The lookup runs for every tenant, whatever company_profile.dual_date_enabled
  // says: a day bs_day_records covers has a real BS value, and consulting the
  // display switch here is what froze the `BS not seeded` marker into rows that
  // were perfectly derivable — permanently so on append-only tables. The switch
  // is consulted only after a genuine miss (below), where it still decides
  // between the marker and the 400.
  const ad = String(adDate || '').split('T')[0];
  try {
    if (ad) {
      const day = await findBsDayRecordForAdDate(ad, db);
      if (day.found && day.record?.bsDate) return `${day.record.bsDate} BS`;
    }
  } catch (_err) {
    // handled by the 400 below
  }
  // An international tenant (company_profile.dual_date_enabled = FALSE) has no
  // BS calendar to consult, so an unseeded day must not refuse the write. The
  // marker keeps the column non-empty (several tables CHECK `<> ''`) and every
  // reader recognises it as "not a date" via isBsDateMissing.
  if (!isDualDateEnabled()) return BS_NOT_SEEDED;
  const coverage = await getBsCalendarCoverage(db);
  const reason = classifyBsDateFailure(ad, coverage);
  throw new ApiError(400, bsDateFailureMessage(ad, reason, coverage));
}

/**
 * Mandatory-BS resolver for persisted operation dates on an Express response
 * path: derives the BS date for the operation's OWN AD date and, when that
 * calendar day is unseeded, sends a 400 (bsDateMissing) and returns null.
 * Persisted rows must never carry an empty, estimated, or fallback BS date;
 * client-supplied BS values cannot override the derived one (same rule the
 * dispatch/receipt date gates already follow).
 *
 * The 400 carries machine-readable context so the UI can route the operator to
 * the seeding screen instead of only printing instructions:
 *   bsDateReason    — DAY_NOT_SEEDED | BEFORE_CALENDAR_COVERAGE | AFTER_CALENDAR_COVERAGE
 *   calendarCoverage — the covered AD/BS span at the moment of refusal
 */
export async function bsDateOr400(res: any, adDate: unknown): Promise<string | null> {
  // Same rule as bsDateOrThrow: the BS half is resolved first for every tenant,
  // and only a genuine miss falls back to the marker for a company that reports
  // in AD only (a write that does not use BS is never blocked by it).
  const ad = String(adDate || '').split('T')[0];
  try {
    if (ad) {
      const day = await findBsDayRecordForAdDate(ad);
      if (day.found && day.record?.bsDate) return `${day.record.bsDate} BS`;
    }
  } catch (_err) {
    // handled by the 400 below
  }
  if (!isDualDateEnabled()) return BS_NOT_SEEDED;
  const coverage = await getBsCalendarCoverage();
  const reason = classifyBsDateFailure(ad, coverage);
  res.status(400).json({
    message: bsDateFailureMessage(ad, reason, coverage),
    bsDateMissing: true,
    bsDateReason: reason,
    adDate: ad || null,
    calendarCoverage: coverage,
  });
  return null;
}
