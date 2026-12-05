/**
 * The company calendar, in the shape a register's scope takes.
 *
 * A register should not have to know where the calendar switch lives. The
 * company profile answers whether BS dates exist at all, and the dimension hook
 * carries the seeded months the presets offer. The BS/AD choice itself belongs
 * to the header (`SessionContext.dateMode`): a screen reads it where it has to
 * print a date, and never keeps a second copy that only that screen obeys.
 */
import type { BsMonthRow } from '../../../shared/bsReporting';
import { useBootstrapData } from '../contexts/AppProviders';
import { useBsMonthDimension } from './useBsMonthDimension';

export interface AccountingCalendarScope {
  /** company_profile.dual_date_enabled; false hides every BS control. */
  dualDateEnabled: boolean;
  /** The seeded BS months the presets offer. */
  bsMonths: BsMonthRow[];
}

export function useAccountingCalendarScope(): AccountingCalendarScope {
  const { companyProfile } = useBootstrapData();
  // Before the profile has loaded the screen keeps the Nepali default rather
  // than flashing an AD-only register: one bootstrap read settles it.
  const dualDateEnabled = companyProfile?.dualDateEnabled !== false;
  const bsMonths = useBsMonthDimension(dualDateEnabled);
  return { dualDateEnabled, bsMonths };
}
