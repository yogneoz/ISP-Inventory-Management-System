/**
 * Fixed-asset depreciation schedule — exact-day NFRS book depreciation.
 *
 * One pure function the monthly run and the tests share. It deliberately does
 * not use whole months: the first and final periods are prorated by the actual
 * calendar days the asset was in service, so a unit capitalised on the 15th
 * charges 17 days in a 31-day month, and a leap February charges 29 days.
 *
 * The depreciable base is `cost - salvage`. Straight-line charges the base
 * evenly across the actual days between the capitalisation date and the end of
 * the useful life; declining balance charges the configured rate on each
 * service year's opening net book value and forces the final year to the base,
 * so accumulated depreciation lands exactly on the base at end of life. The
 * run rounds each period's amount to cents; the final period's residue is
 * therefore absorbed by construction (target = base, amount = base - posted).
 *
 * Dates are AD calendar dates (YYYY-MM-DD) and every diff is UTC, so the same
 * input always produces the same days regardless of the host timezone.
 */

const DAY_MS = 86_400_000;

export type FixedAssetDepreciationMethod =
  | 'STRAIGHT_LINE'
  | 'DECLINING_BALANCE'
  | 'WRITTEN_DOWN_VALUE'
  | string;

export interface FixedAssetScheduleInput {
  /** Posted acquisition cost (the ledger value, not the register cache). */
  acquisitionCost?: number;
  /** Salvage as a percentage of cost; null/undefined means zero salvage. */
  salvageValuePercent?: number | null;
  depreciationMethod?: FixedAssetDepreciationMethod | null;
  depreciationRatePercent?: number | null;
  usefulLifeYears?: number | null;
  /** Capitalisation (or placed-in-service) date, inclusive. */
  serviceStartAD: string;
  /** Disposal/void date, inclusive; depreciation stops after this day. */
  serviceEndAD?: string | null;
}

export interface FixedAssetScheduleSummary {
  base: number;
  salvageAmount: number;
  lifeEndAD: string | null;
  totalDays: number;
}

function parseAD(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return null;
  const [year, month, day] = value.trim().split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function formatAD(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

function addYears(date: Date, years: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear() + years, date.getUTCMonth(), date.getUTCDate()));
}

/** Whole days from `start` (inclusive) to `end` (exclusive). */
function daysBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / DAY_MS));
}

function toNumber(value: unknown, fallback = 0): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

/** Cost minus salvage, never below zero. */
export function fixedAssetDepreciableBase(input: FixedAssetScheduleInput): number {
  const cost = Math.max(toNumber(input.acquisitionCost), 0);
  const salvagePercent = Math.min(Math.max(toNumber(input.salvageValuePercent), 0), 100);
  const salvage = (cost * salvagePercent) / 100;
  return Math.max(0, cost - salvage);
}

function serviceLife(input: FixedAssetScheduleInput): number | null {
  const configured = toNumber(input.usefulLifeYears);
  if (configured > 0) return configured;
  const rate = toNumber(input.depreciationRatePercent);
  if (rate <= 0) return null;
  const method = String(input.depreciationMethod || 'STRAIGHT_LINE').toUpperCase();
  // A rate-only historical asset has no life column. Straight-line's rate
  // implies 100/rate years; a reducing balance rate needs a whole number of
  // years for the per-year schedule, so round up.
  return method === 'STRAIGHT_LINE' ? 100 / rate : Math.max(1, Math.ceil(100 / rate));
}

function lifeEnd(start: Date, lifeYears: number): { end: Date; totalDays: number } {
  if (Number.isInteger(lifeYears)) {
    const end = addYears(start, lifeYears);
    return { end, totalDays: daysBetween(start, end) };
  }
  const totalDays = Math.max(1, Math.round(lifeYears * 365.25));
  return { end: addDays(start, totalDays), totalDays };
}

/** Service end (exclusive) for one as-of date: never past disposal or life end. */
function serviceEndExclusive(
  input: FixedAssetScheduleInput,
  asOf: Date,
  end: Date
): Date {
  const asOfExclusive = addDays(asOf, 1);
  const disposal = parseAD(input.serviceEndAD);
  const disposalExclusive = disposal ? addDays(disposal, 1) : asOfExclusive;
  return new Date(Math.min(asOfExclusive.getTime(), end.getTime(), disposalExclusive.getTime()));
}

/** The base and the life facts, for callers that report progress. */
export function fixedAssetScheduleSummary(input: FixedAssetScheduleInput): FixedAssetScheduleSummary {
  const base = fixedAssetDepreciableBase(input);
  const cost = Math.max(toNumber(input.acquisitionCost), 0);
  const salvagePercent = Math.min(Math.max(toNumber(input.salvageValuePercent), 0), 100);
  const salvageAmount = (cost * salvagePercent) / 100;
  const start = parseAD(input.serviceStartAD);
  const lifeYears = serviceLife(input);
  if (!start || !lifeYears || base <= 0) {
    return { base, salvageAmount, lifeEndAD: null, totalDays: 0 };
  }
  const { end, totalDays } = lifeEnd(start, lifeYears);
  return { base, salvageAmount, lifeEndAD: formatAD(end), totalDays };
}

/**
 * Cumulative depreciation as of an inclusive AD date, in currency units.
 * The result is capped at the depreciable base and never negative.
 */
export function cumulativeDepreciationAt(
  input: FixedAssetScheduleInput,
  asOfDateAD: string
): number {
  const base = fixedAssetDepreciableBase(input);
  if (base <= 0) return 0;
  const start = parseAD(input.serviceStartAD);
  const asOf = parseAD(asOfDateAD);
  if (!start || !asOf || asOf < start) return 0;
  const lifeYears = serviceLife(input);
  if (!lifeYears) return 0;
  const { end, totalDays } = lifeEnd(start, lifeYears);
  const endExclusive = serviceEndExclusive(input, asOf, end);
  if (endExclusive <= start) return 0;

  const method = String(input.depreciationMethod || 'STRAIGHT_LINE').toUpperCase();
  const isReducingBalance = method !== 'STRAIGHT_LINE';

  if (!isReducingBalance) {
    const days = Math.min(daysBetween(start, endExclusive), totalDays);
    return Math.min(base, (base * days) / totalDays);
  }

  // Reducing balance: one charge per service year, prorated by the calendar
  // days the asset was in service inside that year. The final year forces the
  // remaining book value down to salvage, so the schedule reaches the base.
  const rate = Math.min(Math.max(toNumber(input.depreciationRatePercent), 0), 100);
  if (rate <= 0) return 0;
  const salvage = base === 0 ? 0 : Math.max(0, Math.max(toNumber(input.acquisitionCost), 0) - base);
  const years = Math.max(1, Math.ceil(lifeYears));
  let opening = Math.max(toNumber(input.acquisitionCost), 0);
  let cumulative = 0;
  for (let year = 0; year < years; year += 1) {
    const segStart = addYears(start, year);
    const segEnd = addYears(start, year + 1);
    const segDays = daysBetween(segStart, segEnd);
    if (segDays <= 0) continue;
    const isFinal = year === years - 1;
    const fullCharge = isFinal
      ? Math.max(0, opening - salvage)
      : Math.min(opening * (rate / 100), Math.max(0, opening - salvage));
    const overlapStart = new Date(Math.max(segStart.getTime(), start.getTime()));
    const overlapEnd = new Date(Math.min(segEnd.getTime(), endExclusive.getTime()));
    const overlapDays = daysBetween(overlapStart, overlapEnd);
    if (overlapDays > 0) {
      cumulative += fullCharge * (Math.min(overlapDays, segDays) / segDays);
    }
    opening -= fullCharge;
    if (endExclusive <= segEnd) break;
  }
  return Math.min(base, Math.max(0, cumulative));
}

export interface FixedAssetPeriodDepreciation {
  /** Cumulative depreciation target at period end, capped at the base. */
  targetAccumulated: number;
  /** Amount this period, before checking what the ledger already holds. */
  periodAmount: number;
  /** Target immediately before the period (period start minus one day). */
  openingAccumulated: number;
  base: number;
  lifeEndAD: string | null;
  fullyDepreciatedByPeriodEnd: boolean;
}

/**
 * One period's depreciation for one asset. The caller subtracts what the
 * ledger has already posted, so a skipped month is caught up and the final
 * period's rounding residue lands exactly on the base.
 */
export function periodDepreciation(
  input: FixedAssetScheduleInput,
  periodStartAD: string,
  periodEndAD: string
): FixedAssetPeriodDepreciation {
  const summary = fixedAssetScheduleSummary(input);
  const start = parseAD(periodStartAD);
  const end = parseAD(periodEndAD);
  if (!start || !end || summary.base <= 0) {
    return {
      targetAccumulated: 0,
      periodAmount: 0,
      openingAccumulated: 0,
      base: summary.base,
      lifeEndAD: summary.lifeEndAD,
      fullyDepreciatedByPeriodEnd: false,
    };
  }
  const targetAccumulated = cumulativeDepreciationAt(input, periodEndAD);
  const openingAccumulated = cumulativeDepreciationAt(input, formatAD(addDays(start, -1)));
  const fullyDepreciatedByPeriodEnd =
    summary.lifeEndAD != null && periodEndAD >= summary.lifeEndAD;
  return {
    targetAccumulated,
    periodAmount: Math.max(0, targetAccumulated - openingAccumulated),
    openingAccumulated,
    base: summary.base,
    lifeEndAD: summary.lifeEndAD,
    fullyDepreciatedByPeriodEnd,
  };
}
