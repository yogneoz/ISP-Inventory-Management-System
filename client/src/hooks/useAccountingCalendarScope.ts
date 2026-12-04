/**
 * The company calendar, in the shape a register's scope takes.
 *
 * A register should not have to know where the dual-date switch lives: the
 * company profile answers whether BS dates exist at all, the dimension hook
 * carries the seeded months, and the header's `dateMode` is the user's
 * preference within them. Spreading this into `useAccountingScope` gives that
 * register the calendar toggle, the BS presets and the canonical query params
 * in one line, and gives an international tenant none of them.
 */
import type { BsMonthRow } from '../../../shared/bsReporting';
import { useBootstrapData } from '../contexts/AppProviders';
import { useBsMonthDimension } from './useBsMonthDimension';

export interface AccountingCalendarScope {
  /** company_profile.dual_date_enabled; false hides every BS control. */
  dualDateEnabled: boolean;
  /** The seeded BS months the presets offer. */
  bsMonths: BsMonthRow[];
  /** The signed-in user's calendar preference (a BS/AD default). */
  dateMode: 'BS' | 'AD';
}

export function useAccountingCalendarScope(dateMode: 'BS' | 'AD'): AccountingCalendarScope {
  const { companyProfile } = useBootstrapData();
  // Before the profile has loaded the screen keeps the Nepali default rather
  // than flashing an AD-only register: one bootstrap read settles it.
  const dualDateEnabled = companyProfile?.dualDateEnabled !== false;
  const bsMonths = useBsMonthDimension(dualDateEnabled);
  return { dualDateEnabled, bsMonths, dateMode };
}
