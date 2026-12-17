/**
 * Shared leave-policy day counting.
 *
 * The same rules live in SQL (`hrLeaveUsedDaysSql` in `hrLeave.repo.ts`) so the
 * stored `days_count` of a request and the derived used days of a balance can
 * never disagree:
 *
 *   - a working-days-only type skips Saturdays, Sundays and branch holidays;
 *   - a start or end half-day removes 0.5 day from that boundary date.
 *
 * A request that crosses a calendar year is clipped per year by both callers.
 */
export interface LeaveDayCountInput {
  startAD: string;
  endAD: string;
  startHalfDay?: boolean;
  endHalfDay?: boolean;
  workingDaysOnly?: boolean;
  holidayDates?: ReadonlySet<string>;
}

const DAY_MS = 86_400_000;

function dateMillis(dateAD: string): number {
  return Date.UTC(
    Number(dateAD.slice(0, 4)),
    Number(dateAD.slice(5, 7)) - 1,
    Number(dateAD.slice(8, 10))
  );
}

export function countLeaveDays(input: LeaveDayCountInput): number {
  const startMs = dateMillis(input.startAD);
  const endMs = dateMillis(input.endAD);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  const workingDaysOnly = Boolean(input.workingDaysOnly);
  const holidays = input.holidayDates ?? new Set<string>();
  const sameDay = startMs === endMs;
  let days = 0;
  for (let ms = startMs; ms <= endMs; ms += DAY_MS) {
    const date = new Date(ms);
    const dayAD = date.toISOString().slice(0, 10);
    if (workingDaysOnly) {
      const weekday = date.getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      if (holidays.has(dayAD)) continue;
    }
    let weight = 1;
    if (sameDay) {
      if (input.startHalfDay || input.endHalfDay) weight = 0.5;
    } else {
      if (ms === startMs && input.startHalfDay) weight = 0.5;
      if (ms === endMs && input.endHalfDay) weight = 0.5;
    }
    days += weight;
  }
  return Math.round(days * 100) / 100;
}
