/**
 * Calendar switch and BS period presets for a register filter row.
 *
 * The control exists only when the company reports in dual dates: an
 * international tenant (`dual_date_enabled = false`) gets `null`, not a
 * disabled AD/BS toggle, so nothing on the screen suggests a calendar it does
 * not have. Choosing AD hides the presets as well — the field is then a plain
 * AD range, which is what an AD-only screen has always been.
 *
 * Every option comes from the seeded `bs_months` dimension passed in, so a
 * month or quarter the calendar cannot cover is never offered, and the
 * selection is emitted as the canonical parameter (`bsMonth`, `bsQuarter`,
 * `bsFiscalYear`) for the server to resolve — the client does no arithmetic.
 */
import React, { useId } from 'react';
import type { BsMonthRow } from '../../../../shared/bsReporting';
import {
  bsPeriodOptions,
  type PeriodCalendar,
  type PeriodSelection,
} from '../../utils/periodSelection';

const LABEL_CLASS =
  'block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';
const SELECT_CLASS =
  'mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white';

export interface BsPeriodPickerProps {
  /** False for an international tenant: the control does not render at all. */
  enabled: boolean;
  /** The company's BS month dimension (`GET /api/accounting/bs-months`). */
  months: BsMonthRow[];
  calendar: PeriodCalendar;
  onCalendarChange: (next: PeriodCalendar) => void;
  /** The applied selection; its kind marks which preset is active. */
  selection: PeriodSelection;
  onSelect: (next: PeriodSelection) => void;
}

export const BsPeriodPicker: React.FC<BsPeriodPickerProps> = ({
  enabled,
  months,
  calendar,
  onCalendarChange,
  selection,
  onSelect,
}) => {
  const monthId = useId();
  const quarterId = useId();
  const fiscalYearId = useId();
  if (!enabled || months.length === 0) return null;

  const options = bsPeriodOptions(months);
  /** The BS value of one preset kind ('') — an AD selection matches none. */
  const valueOf = (wanted: 'BS_MONTH' | 'BS_QUARTER' | 'BS_FISCAL_YEAR'): string => {
    if (selection.kind === 'BS_MONTH') return wanted === 'BS_MONTH' ? selection.value : '';
    if (selection.kind === 'BS_QUARTER') return wanted === 'BS_QUARTER' ? selection.value : '';
    if (selection.kind === 'BS_FISCAL_YEAR') return wanted === 'BS_FISCAL_YEAR' ? selection.value : '';
    return '';
  };

  return (
    <div className="flex flex-wrap items-end gap-2" role="group" aria-label="Reporting calendar">
      <div className="shrink-0">
        <span className={LABEL_CLASS}>Calendar</span>
        <div
          className="mt-1 flex h-8 w-max items-center gap-0.5 rounded-lg border border-slate-300 bg-white p-0.5 dark:border-slate-700 dark:bg-slate-900"
          role="group"
          aria-label="Reporting calendar"
        >
          {(['AD', 'BS'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={calendar === mode}
              aria-label={mode === 'AD' ? 'Report in AD dates' : 'Report in BS dates'}
              onClick={() => onCalendarChange(mode)}
              className={`h-6 rounded-md px-2 text-[11px] font-bold transition-colors ${
                calendar === mode
                  ? 'bg-indigo-600 text-white dark:bg-indigo-500'
                  : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      {calendar === 'BS' && (
        <>
          <div className="w-40 shrink-0">
            <label className={LABEL_CLASS} htmlFor={monthId}>
              BS month
            </label>
            <select
              id={monthId}
              aria-label="BS month"
              className={SELECT_CLASS}
              value={valueOf('BS_MONTH')}
              onChange={(event) => {
                const value = event.target.value;
                if (!value) return;
                onSelect({ kind: 'BS_MONTH', value });
              }}
            >
              <option value="">Select a month…</option>
              {options.months.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="w-52 shrink-0">
            <label className={LABEL_CLASS} htmlFor={quarterId}>
              BS quarter
            </label>
            <select
              id={quarterId}
              aria-label="BS quarter"
              className={SELECT_CLASS}
              value={valueOf('BS_QUARTER')}
              onChange={(event) => {
                const value = event.target.value;
                if (!value) return;
                onSelect({ kind: 'BS_QUARTER', value });
              }}
            >
              <option value="">Select a quarter…</option>
              {options.quarters.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div className="w-44 shrink-0">
            <label className={LABEL_CLASS} htmlFor={fiscalYearId}>
              BS fiscal year
            </label>
            <select
              id={fiscalYearId}
              aria-label="BS fiscal year"
              className={SELECT_CLASS}
              value={valueOf('BS_FISCAL_YEAR')}
              onChange={(event) => {
                const value = event.target.value;
                if (!value) return;
                onSelect({ kind: 'BS_FISCAL_YEAR', value });
              }}
            >
              <option value="">Select a fiscal year…</option>
              {options.fiscalYears.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
    </div>
  );
};

export default BsPeriodPicker;
