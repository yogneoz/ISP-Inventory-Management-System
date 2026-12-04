/**
 * The company profile's reporting-calendar card (dual-date plan §7, Phase 4).
 *
 * Three columns of `company_profile` decide what dates the tenant sees
 * (`docs/dual-date-reporting-plan.md` §6):
 *
 *   - `dual_date_enabled` — off means an international tenant: no BS label,
 *     picker or export column anywhere, and a dated write no longer blocks on
 *     the BS calendar.
 *   - `default_calendar` — the calendar a new operator starts in. It can only
 *     be BS while dual-date reporting is on, so the control follows the switch.
 *   - `business_time_zone` — display and export only, and immutable once the
 *     ledger has rows. Business dates stay Asia/Kathmandu; this never moves a
 *     posted date.
 *
 * The card renders the saved values, lets an `admin-branches` holder change
 * them, and shows a refused save as a sentence plus its typed code. Everything
 * it saves goes through one `onSave` so the page can refresh the bootstrap
 * slice and the register scopes follow without a reload.
 */
import React, { useEffect, useId, useState } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, Lock } from 'lucide-react';
import type { CompanyProfile } from '../../types';
import type { ReportingCalendarSettings } from '../../services/api/admin';
import { refusalBadge, reportingRefusal } from '../../utils/reportingRefusal';
import { TIME_ZONE_LOCK_HINT, TIME_ZONE_OPTIONS } from '../../utils/reportingCalendar';

const FIELD_LABEL = 'block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';
const FIELD_CONTROL =
  'mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60 dark:border-slate-700 dark:bg-slate-900 dark:text-white';

export interface CompanyReportingSettingsCardProps {
  /** The saved company profile; `null` keeps the card in its loading state. */
  profile: CompanyProfile | null;
  /** `admin-branches` holders may change the tenant calendar; others read it. */
  canManage: boolean;
  /**
   * Saves the three settings. Rejects with the API's error (carrying `body.code`)
   * so the card can render the typed refusal.
   */
  onSave?: (input: ReportingCalendarSettings) => Promise<CompanyProfile | void>;
  /** Called with the saved profile so the caller can refresh bootstrap state. */
  onSaved?: (profile: CompanyProfile) => void;
}

/** The values the form edits, seeded from the saved profile. */
function valuesOf(profile: CompanyProfile | null): ReportingCalendarSettings {
  const dual = profile?.dualDateEnabled !== false;
  return {
    dualDateEnabled: dual,
    // An AD-only tenant has no BS calendar: force AD rather than showing a
    // choice the server would refuse.
    defaultCalendar: dual ? (profile?.defaultCalendar === 'AD' ? 'AD' : 'BS') : 'AD',
    businessTimeZone: profile?.businessTimeZone || 'Asia/Kathmandu',
  };
}

export const CompanyReportingSettingsCard: React.FC<CompanyReportingSettingsCardProps> = ({
  profile,
  canManage,
  onSave,
  onSaved,
}) => {
  const dualId = useId();
  const calendarId = useId();
  const zoneId = useId();

  const [values, setValues] = useState<ReportingCalendarSettings>(() => valuesOf(profile));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [refusal, setRefusal] = useState<{ code: string | null; message: string } | null>(null);

  // The saved profile is the source of truth: a refresh (or another tab's save)
  // re-seeds the form.
  useEffect(() => {
    setValues(valuesOf(profile));
  }, [profile]);

  const editable = canManage && !!onSave;
  const setDual = (next: boolean) => {
    setSaved(false);
    setValues((prev) => ({
      ...prev,
      dualDateEnabled: next,
      defaultCalendar: next ? prev.defaultCalendar : 'AD',
    }));
  };
  const setCalendar = (next: 'BS' | 'AD') => {
    setSaved(false);
    setValues((prev) => ({ ...prev, defaultCalendar: prev.dualDateEnabled ? next : 'AD' }));
  };
  const setZone = (next: string) => {
    setSaved(false);
    setValues((prev) => ({ ...prev, businessTimeZone: next }));
  };

  const handleSave = async () => {
    if (!onSave) return;
    setSaving(true);
    setRefusal(null);
    setSaved(false);
    try {
      const next = await onSave(values);
      if (next && typeof next === 'object') onSaved?.(next as CompanyProfile);
      setSaved(true);
    } catch (err) {
      setRefusal(reportingRefusal(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      data-reporting-calendar-card
      aria-labelledby={`${dualId}-heading`}
      className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#0f1218]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            id={`${dualId}-heading`}
            className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100"
          >
            <CalendarClock className="h-4 w-4 text-indigo-500" />
            Reporting calendar
          </h2>
          <p className="mt-1 max-w-2xl text-[11px] leading-5 text-slate-500 dark:text-slate-400">
            Which calendar the books are reported in, and the zone used to format timestamps on
            screen and in exports. A BS period is reported through the same AD days the ledger
            posts; this setting never moves a posted date.
          </p>
        </div>
        {editable && (
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="shrink-0 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white transition-colors hover:bg-indigo-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save reporting calendar'}
          </button>
        )}
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <label htmlFor={dualId} className={FIELD_LABEL}>
            Dual-date reporting
          </label>
          <div className="mt-1 flex items-center gap-2">
            <input
              id={dualId}
              type="checkbox"
              role="switch"
              aria-label="Dual-date reporting"
              checked={values.dualDateEnabled}
              disabled={!editable}
              onChange={(event) => setDual(event.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
            />
            <span className="text-xs text-slate-600 dark:text-slate-300">
              Report in Bikram Sambat (BS) dates alongside AD
            </span>
          </div>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            Off makes this an AD-only tenant: BS labels, period presets and BS export columns are
            hidden everywhere, and a write no longer waits for the BS calendar.
          </p>
        </div>

        <div>
          <label htmlFor={calendarId} className={FIELD_LABEL}>
            Default calendar
          </label>
          <select
            id={calendarId}
            aria-label="Default reporting calendar"
            value={values.defaultCalendar}
            disabled={!editable || !values.dualDateEnabled}
            onChange={(event) => setCalendar(event.target.value === 'AD' ? 'AD' : 'BS')}
            className={FIELD_CONTROL}
          >
            <option value="BS">BS — Bikram Sambat</option>
            <option value="AD">AD — Gregorian</option>
          </select>
          <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
            What a new operator starts in; each user may still switch while dual dates are on.
          </p>
        </div>

        <div>
          <label htmlFor={zoneId} className={FIELD_LABEL}>
            Business time zone
          </label>
          <input
            id={zoneId}
            aria-label="Business time zone"
            list={`${zoneId}-options`}
            value={values.businessTimeZone}
            disabled={!editable}
            onChange={(event) => setZone(event.target.value)}
            className={FIELD_CONTROL}
          />
          <datalist id={`${zoneId}-options`}>
            {TIME_ZONE_OPTIONS.map((zone) => (
              <option key={zone} value={zone} />
            ))}
          </datalist>
          <p className="mt-1 flex items-start gap-1 text-[11px] text-slate-500 dark:text-slate-400">
            <Lock className="mt-0.5 h-3 w-3 shrink-0" />
            {TIME_ZONE_LOCK_HINT}
          </p>
        </div>
      </div>

      {!canManage && (
        <p
          role="status"
          className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-300"
        >
          Only administrators with branch-management rights can change the reporting calendar. The
          values above are what this company reports in.
        </p>
      )}

      {refusal && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0">
            <p className="font-bold">
              {refusal.code ? `Refused: ${refusalBadge(refusal.code)}` : 'Refused'}
              {refusal.code && (
                <span
                  data-refusal-code={refusal.code}
                  className="ml-1.5 rounded bg-rose-200/60 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-900 dark:bg-rose-500/20 dark:text-rose-200"
                >
                  {refusal.code}
                </span>
              )}
            </p>
            <p className="leading-5">{refusal.message}</p>
          </div>
        </div>
      )}

      {saved && (
        <p
          role="status"
          className="mt-3 flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
        >
          <CheckCircle2 className="h-3.5 w-3.5" />
          Reporting calendar saved.
        </p>
      )}
    </section>
  );
};

export default CompanyReportingSettingsCard;
