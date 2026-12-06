/**
 * BS period presets for a register filter row.
 *
 * This is not a calendar switch. The app has exactly one of those — the BS/AD
 * pill in the header, which sets `SessionContext.dateMode` and that every
 * screen already follows — and the second one this component used to draw only
 * ever moved the register it sat in.
 *
 * What a register needs instead is the periods a Nepali fiscal year actually
 * has: a BS month and a BS quarter (Shrawan-Ashadh, not January-December).
 * Applying one is a shortcut over the manual range, never a mode: the selection
 * resolves to its AD bounds through the shared rule and those bounds are
 * written into the date fields, so the range stays visible, stays editable, and
 * stays the default way to read a report. Typing a range in `PeriodRangeField`
 * replaces the preset.
 *
 * The fiscal year is not offered here. The header bar owns it for the whole
 * session, and every register follows that one choice; a second fiscal-year
 * dropdown could disagree with the header and divide the app into two truths.
 * The options are therefore the twelve months and four quarters of the header's
 * year, and each option's label is just the month/quarter name.
 *
 * Every option comes from the seeded `bs_months` dimension passed in, so a
 * month or quarter the calendar cannot cover is never offered.
 */
import React, { useId } from 'react';
import type { BsMonthRow } from '../../../../shared/bsReporting';
import { bsPeriodOptions, type PeriodSelection } from '../../utils/periodSelection';

const LABEL_CLASS =
  'block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';
const SELECT_CLASS =
  'mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-white';

export interface BsPeriodPickerProps {
  /** False for an international tenant: the presets do not render at all. */
  enabled: boolean;
  /** The company's BS month dimension (`GET /api/accounting/bs-months`). */
  months: BsMonthRow[];
  /** The applied preset; its kind marks which select is active. */
  selection: PeriodSelection;
  onSelect: (next: PeriodSelection) => void;
  /**
   * The header's fiscal year as the dimension labels it (`2082-83`). The
   * picker offers only this year's months and quarters.
   */
  fiscalYear?: string;
}

export const BsPeriodPicker: React.FC<BsPeriodPickerProps> = ({
  enabled,
  months,
  selection,
  onSelect,
  fiscalYear,
}) => {
  const monthId = useId();
  const quarterId = useId();
  if (!enabled || months.length === 0) return null;

  const options = bsPeriodOptions(months, fiscalYear);
  if (options.months.length === 0) return null;

  /** The BS value of one preset kind ('') — an AD selection matches none. */
  const valueOf = (wanted: 'BS_MONTH' | 'BS_QUARTER'): string => {
    if (selection.kind === 'BS_MONTH') return wanted === 'BS_MONTH' ? selection.value : '';
    if (selection.kind === 'BS_QUARTER') return wanted === 'BS_QUARTER' ? selection.value : '';
    return '';
  };

  return (
    <div className="flex flex-wrap items-end gap-2" role="group" aria-label="Nepali period presets">
      <div className="w-36 shrink-0">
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
    </div>
  );
};

export default BsPeriodPicker;
