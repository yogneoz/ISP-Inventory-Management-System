/**
 * The seeded BS month dimension, for the period pickers.
 *
 * Reference data: it changes only when an administrator seeds the calendar, so
 * one read is shared by every register for the life of the session. The read
 * is skipped entirely for an AD-only tenant — `enabled` is the company's
 * `dual_date_enabled` — so an international company never requests a calendar
 * it does not have.
 */
import { useEffect, useState } from 'react';
import type { BsMonthRow } from '../../../shared/bsReporting';
import { api } from '../services/api';

let cachedMonths: BsMonthRow[] | null = null;

/** Drops the session cache (after seeding or a company-process reload). */
export function resetBsMonthDimensionCache(): void {
  cachedMonths = null;
}

export function useBsMonthDimension(enabled: boolean): BsMonthRow[] {
  const [months, setMonths] = useState<BsMonthRow[]>(cachedMonths ?? []);

  useEffect(() => {
    if (!enabled) return;
    if (cachedMonths) {
      setMonths(cachedMonths);
      return;
    }
    let live = true;
    void api
      .getBsMonths()
      .then((response) => {
        cachedMonths = response.months;
        if (live) setMonths(response.months);
      })
      .catch(() => {
        // An unreadable dimension leaves the presets off screen; the register
        // itself still reports on the AD range it already has.
      });
    return () => {
      live = false;
    };
  }, [enabled]);

  return months;
}
