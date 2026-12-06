/**
 * The period controller every operational register shares.
 *
 * A register does not own its opening window. The header bar owns the fiscal
 * year, this hook turns that year into the register's default range, and a BS
 * month/quarter preset is only a shortcut over that range. Keeping this in one
 * place is what makes Sales Invoices, Returns, Purchase Bills and the Purchase
 * VAT Register move together when the header year changes, and what clears a
 * preset from the old year instead of applying it to the new one.
 *
 * The BS/AD choice is still the header's (`SessionContext.dateMode`): the
 * picker offers periods, never a second calendar switch, and the resolved AD
 * bounds are what a register actually queries with.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BsMonthRow } from '../../../shared/bsReporting';
import {
  usePeriodRangeFilter,
  type PeriodRangeFilter,
} from '../components/common/PeriodRangeField';
import { useAccountingCalendarScope } from './useAccountingCalendarScope';
import { useFiscalYearScope } from './useFiscalYearScope';
import {
  periodSelectionWindow,
  type PeriodSelection,
} from '../utils/periodSelection';

export interface RegisterPeriodFilter extends PeriodRangeFilter {
  /** The applied BS preset, or null for a plain AD range. */
  selection: PeriodSelection | null;
  /**
   * A selection the picker can render: the applied preset, or the current AD
   * range (which matches no month/quarter, so both selects stay blank).
   */
  pickerSelection: PeriodSelection;
  /** Apply a BS month/quarter and write its resolved AD bounds into the range. */
  selectBsPeriod: (next: PeriodSelection) => void;
  /** Apply the hand-typed range and drop any BS preset. */
  applyPeriod: () => void;
  /** Clear back to the header year's window, not to inception. */
  clearToFiscalYear: () => void;
  /** True while the range is exactly the header year's default window. */
  isDefault: boolean;
  /** company_profile.dual_date_enabled; false hides the presets. */
  dualDateEnabled: boolean;
  /** The seeded BS month dimension the presets offer. */
  bsMonths: BsMonthRow[];
  /** The header year in `bs_months` spelling (`2082-83`). */
  bsFiscalYear: string;
}

export function useRegisterPeriodFilter(): RegisterPeriodFilter {
  const fiscalYear = useFiscalYearScope();
  const calendar = useAccountingCalendarScope();
  const range = usePeriodRangeFilter({
    from: fiscalYear.defaultFrom,
    to: fiscalYear.defaultTo,
  });
  const [selection, setSelection] = useState<PeriodSelection | null>(null);
  const { applyNow, apply } = range;

  const selectBsPeriod = useCallback(
    (next: PeriodSelection) => {
      const resolved = periodSelectionWindow(next, calendar.bsMonths);
      if (!resolved) return;
      setSelection(next);
      applyNow({ from: resolved.adFrom, to: resolved.adTo });
    },
    [applyNow, calendar.bsMonths]
  );

  const applyPeriod = useCallback(() => {
    apply();
    setSelection(null);
  }, [apply]);

  const clearToFiscalYear = useCallback(() => {
    setSelection(null);
    applyNow({ from: fiscalYear.defaultFrom, to: fiscalYear.defaultTo });
  }, [applyNow, fiscalYear.defaultFrom, fiscalYear.defaultTo]);

  // Switching the header year is a scope change: move to the new window and
  // drop the previous year's month/quarter, which the picker no longer offers.
  const fiscalYearId = fiscalYear.fiscalYear?.id || '';
  const lastFiscalYearId = useRef(fiscalYearId);
  useEffect(() => {
    if (lastFiscalYearId.current === fiscalYearId) return;
    lastFiscalYearId.current = fiscalYearId;
    if (!fiscalYearId || !fiscalYear.defaultFrom || !fiscalYear.defaultTo) return;
    setSelection(null);
    applyNow({ from: fiscalYear.defaultFrom, to: fiscalYear.defaultTo });
  }, [fiscalYearId, fiscalYear.defaultFrom, fiscalYear.defaultTo, applyNow]);

  const pickerSelection = useMemo<PeriodSelection>(
    () => selection ?? { kind: 'AD', from: range.from, to: range.to },
    [selection, range.from, range.to]
  );

  return {
    ...range,
    selection,
    pickerSelection,
    selectBsPeriod,
    applyPeriod,
    clearToFiscalYear,
    isDefault:
      !selection &&
      range.from === fiscalYear.defaultFrom &&
      range.to === fiscalYear.defaultTo,
    dualDateEnabled: calendar.dualDateEnabled,
    bsMonths: calendar.bsMonths,
    bsFiscalYear: fiscalYear.bsFiscalYear,
  };
}
