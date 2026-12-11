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
import { useScopeOptional } from '../contexts/ScopeContext';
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
  /**
   * True while the app has not yet reported its fiscal years — the header
   * scope has not arrived. A period register waits on this instead of firing
   * a first read that would carry only one date end. The flag clears for an
   * EMPTY year list too, so an install with no fiscal year opens on all
   * dates instead of waiting forever. A screen mounted alone (no scope
   * provider, e.g. a component test) has nothing to wait for.
   */
  scopePending: boolean;
}

export function useRegisterPeriodFilter(): RegisterPeriodFilter {
  const fiscalYear = useFiscalYearScope();
  const scope = useScopeOptional();
  // A mounted screen with no provider (a lone component test) has no header
  // year to wait for.
  //
  // Two settled states, and they differ:
  //   - the year list arrived EMPTY: there is no year to open on, so the
  //     register must not wait (making it wait left a fresh install hanging);
  //   - the year list arrived with years but the SELECTION is not set yet: the
  //     header year is still coming, so the register must wait, or its first
  //     read goes out with no bounds and flashes every row.
  // The instant cache delivers the list before the live bootstrap delivers the
  // selection, which is exactly the second state.
  const noYearConfigured = scope !== null && scope.scopeLoaded && scope.fiscalYears.length === 0;
  const scopePending = scope !== null && !fiscalYear.fiscalYear && !noYearConfigured;
  // Only an install that HAS a header year has a window to open on. With no
  // fiscal year the register has no period at all: both ends stay empty, so
  // its first read asks for every date and paints instead of hanging.
  const fiscalYearFrom = fiscalYear.fiscalYear ? fiscalYear.defaultFrom : '';
  const fiscalYearTo = fiscalYear.fiscalYear ? fiscalYear.defaultTo : '';
  const calendar = useAccountingCalendarScope();
  const range = usePeriodRangeFilter({
    from: fiscalYearFrom,
    to: fiscalYearTo,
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
    applyNow({ from: fiscalYearFrom, to: fiscalYearTo });
  }, [applyNow, fiscalYearFrom, fiscalYearTo]);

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
    // The opening window is the header year's, and it is answered in the SAME
    // render the fiscal year resolves — not one effect later. A register's
    // first paged read therefore always carries both bounds: before the year
    // lands the range is empty and the register waits, and once it lands the
    // fallback fills `from` and `to` together, so no request is ever sent with
    // only one date end (which the server refuses as an unbounded read).
    from: range.from || fiscalYearFrom,
    to: range.to || fiscalYearTo,
    selection,
    pickerSelection,
    selectBsPeriod,
    applyPeriod,
    clearToFiscalYear,
    isDefault:
      !selection &&
      range.from === fiscalYearFrom &&
      range.to === fiscalYearTo,
    dualDateEnabled: calendar.dualDateEnabled,
    bsMonths: calendar.bsMonths,
    bsFiscalYear: fiscalYear.bsFiscalYear,
    scopePending,
  };
}
