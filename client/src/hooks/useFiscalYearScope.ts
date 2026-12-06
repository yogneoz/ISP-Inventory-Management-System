/**
 * The fiscal year the header bar selected, in the shape a register needs.
 *
 * The header's fiscal-year switcher is the ONE period controller for the whole
 * app. Before this hook every register decided its own opening date (some used
 * the fiscal-year start, some used inception, some opened on today), so two
 * screens showing "the year" could disagree. A register now reads this and
 * seeds its range from it; switching the header year re-seeds every register
 * on the same window.
 *
 * BS labels in `fiscal_years.code` are written `2082/83`, while `bs_months`
 * writes `2082-83`. `fiscalYearBsLabel` is the single translation, so a picker
 * never has to guess which spelling it was handed.
 *
 * The hook reads the scope optionally: a screen mounted alone (a component test
 * without the provider) gets an empty scope instead of throwing, and behaves as
 * it did before — today as the end, no period start.
 */
import { useMemo } from 'react';
import { useScopeOptional } from '../contexts/ScopeContext';
import type { FiscalYear } from '../types';
import { localTodayAD } from '../utils/localDate';

export interface FiscalYearScope {
  fiscalYear: FiscalYear | null;
  /** `2082-83` — the label `bs_months.fiscalYear` carries. */
  bsFiscalYear: string;
  /** Opening bound a register should seed its period field with. */
  defaultFrom: string;
  /**
   * Closing bound: today while the year is in progress, otherwise the year's
   * own end. A historical year therefore opens on its last day, not on today.
   */
  defaultTo: string;
}

const isoDay = (value: string | undefined | null): string =>
  String(value || '').slice(0, 10);

/** `2082/83`, `2082-83`, or a BS start date → `2082-83`. */
function fiscalYearBsLabel(fiscalYear: FiscalYear | null | undefined): string {
  if (!fiscalYear) return '';
  const code = String(fiscalYear.code || '').trim();
  const dashed = code.replace('/', '-');
  if (/^\d{4}-\d{2}$/.test(dashed)) return dashed;
  const year = /(\d{4})/.exec(code) || /(\d{4})/.exec(String(fiscalYear.startDateBS || ''));
  if (!year) return '';
  const bsYear = Number(year[1]);
  return `${bsYear}-${String((bsYear + 1) % 100).padStart(2, '0')}`;
}

function resolveFiscalYearScope(
  fiscalYears: FiscalYear[],
  selectedFiscalYearId: string,
  todayAD: string
): FiscalYearScope {
  const fiscalYear =
    fiscalYears.find((year) => year.id === selectedFiscalYearId) || null;
  const startAD = isoDay(fiscalYear?.startDateAD);
  const endAD = isoDay(fiscalYear?.endDateAD);
  if (!startAD || !endAD) {
    return {
      fiscalYear,
      bsFiscalYear: fiscalYearBsLabel(fiscalYear),
      defaultFrom: '',
      defaultTo: todayAD,
    };
  }
  const defaultTo = todayAD >= startAD && todayAD <= endAD ? todayAD : endAD;
  return {
    fiscalYear,
    bsFiscalYear: fiscalYearBsLabel(fiscalYear),
    defaultFrom: startAD,
    defaultTo,
  };
}

export function useFiscalYearScope(): FiscalYearScope {
  const scope = useScopeOptional();
  const fiscalYears = scope?.fiscalYears ?? [];
  const selectedFiscalYearId = scope?.selectedFiscalYearId ?? '';
  return useMemo(
    () => resolveFiscalYearScope(fiscalYears, selectedFiscalYearId, localTodayAD()),
    [fiscalYears, selectedFiscalYearId]
  );
}
