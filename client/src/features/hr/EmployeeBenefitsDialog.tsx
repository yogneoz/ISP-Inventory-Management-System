/**
 * P2-9 employee benefits and insurance records dialog.
 *
 * Anyone who can read the employee master can list the records; only the HR
 * employee-manage grant can add or end a record, matching the server gates.
 */
import React, { useEffect, useState } from 'react';
import { HeartPulse, Plus, X } from 'lucide-react';
import { ModalPanel } from '../../components/common/ModalPanel';
import { useDialog } from '../../components/common/DialogProvider';
import { api } from '../../services/api';
import type {
  EmployeeRecord,
  HrBenefitType,
  HrEmployeeBenefitRecord,
} from '../../services/api';

interface EmployeeBenefitsDialogProps {
  employee: EmployeeRecord;
  canManage: boolean;
  onClose: () => void;
}

const BENEFIT_TYPES: Array<{ value: HrBenefitType; label: string }> = [
  { value: 'HEALTH_INSURANCE', label: 'Health insurance' },
  { value: 'LIFE_INSURANCE', label: 'Life insurance' },
  { value: 'ACCIDENT_INSURANCE', label: 'Accident insurance' },
  { value: 'PROVIDENT_FUND', label: 'Provident fund' },
  { value: 'GRATUITY', label: 'Gratuity' },
  { value: 'WELFARE', label: 'Staff welfare' },
  { value: 'OTHER', label: 'Other' },
];

const typeLabel = (type: string): string =>
  BENEFIT_TYPES.find((option) => option.value === type)?.label || type;

const formatMoney = (value: number): string =>
  `NPR ${new Intl.NumberFormat('en-NP', { maximumFractionDigits: 2 }).format(Number(value) || 0)}`;

const nullable = (value: string): string | null => {
  const parsed = value.trim();
  return parsed || null;
};

const numberValue = (value: string): number => Number(value) || 0;

export const EmployeeBenefitsDialog: React.FC<EmployeeBenefitsDialogProps> = ({
  employee,
  canManage,
  onClose,
}) => {
  const { alert: alertDialog } = useDialog();
  const [benefits, setBenefits] = useState<HrEmployeeBenefitRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [benefitType, setBenefitType] = useState<HrBenefitType>('HEALTH_INSURANCE');
  const [planName, setPlanName] = useState('');
  const [provider, setProvider] = useState('');
  const [policyNumber, setPolicyNumber] = useState('');
  const [coverageAmount, setCoverageAmount] = useState('');
  const [employeeContribution, setEmployeeContribution] = useState('');
  const [employerContribution, setEmployerContribution] = useState('');
  const [startDateAD, setStartDateAD] = useState('');
  const [endDateAD, setEndDateAD] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const rows = await api.getHrEmployeeBenefits({
        employeeId: employee.id,
        branchId: employee.branchId,
      });
      setBenefits(Array.isArray(rows) ? rows : []);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'The benefit records could not be read.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // Reload only when the dialog is reopened for a different employee.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [employee.id]);

  const handleAdd = async () => {
    if (!planName.trim()) {
      alertDialog('Enter a plan name for the benefit record.');
      return;
    }
    if (!startDateAD) {
      alertDialog('Choose a start date for the benefit record.');
      return;
    }
    setSaving(true);
    try {
      await api.createHrEmployeeBenefit({
        employeeId: employee.id,
        benefitType,
        planName: planName.trim(),
        provider: nullable(provider),
        policyNumber: nullable(policyNumber),
        coverageAmount: numberValue(coverageAmount),
        employeeContribution: numberValue(employeeContribution),
        employerContribution: numberValue(employerContribution),
        startDateAD,
        endDateAD: nullable(endDateAD),
        notes: nullable(notes),
      });
      setPlanName('');
      setProvider('');
      setPolicyNumber('');
      setCoverageAmount('');
      setEmployeeContribution('');
      setEmployerContribution('');
      setStartDateAD('');
      setEndDateAD('');
      setNotes('');
      await load();
    } catch (err: any) {
      alertDialog(`Failed to add the benefit record: ${err?.message || 'Save error'}`);
    } finally {
      setSaving(false);
    }
  };

  const handleEnd = async (benefit: HrEmployeeBenefitRecord) => {
    setBusyId(benefit.id);
    try {
      await api.endHrEmployeeBenefit(benefit.id);
      await load();
    } catch (err: any) {
      alertDialog(`Failed to end the benefit record: ${err?.message || 'Update error'}`);
    } finally {
      setBusyId(null);
    }
  };

  const inputClass =
    'h-9 w-full rounded-lg border border-slate-300 bg-transparent px-2.5 text-xs disabled:opacity-60 dark:border-slate-700';
  const labelClass =
    'mb-1 block text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs">
      <ModalPanel
        label={`Benefits and insurance for ${employee.name}`}
        onClose={onClose}
        className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-2xl border border-slate-200 bg-white p-6 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-2 text-base font-bold">
              <HeartPulse className="h-4 w-4 text-rose-500" />
              Benefits &amp; insurance
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              {employee.name} · {employee.employeeCode}
              {canManage ? '' : ' · view only — HR manage rights are needed to change records'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error ? (
          <p className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/20 dark:text-rose-300">
            {error}
          </p>
        ) : null}

        <div className="max-h-64 overflow-auto rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0f1218]">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 border-b border-slate-200 bg-slate-100 text-[10px] font-bold uppercase tracking-wider text-slate-700 dark:border-slate-800 dark:bg-[#12161f] dark:text-slate-400">
              <tr>
                <th className="px-2.5 py-1.5">Type</th>
                <th className="px-2.5 py-1.5">Plan</th>
                <th className="px-2.5 py-1.5">Provider / policy</th>
                <th className="px-2.5 py-1.5 text-right">Coverage</th>
                <th className="px-2.5 py-1.5 text-right">Contributions</th>
                <th className="px-2.5 py-1.5">Period</th>
                <th className="px-2.5 py-1.5">Status</th>
                <th className="px-2.5 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {benefits.length === 0 ? (
                <tr>
                  <td colSpan={8} className="p-5 text-center text-slate-500">
                    {loading ? 'Loading benefit records…' : 'No benefit or insurance records yet.'}
                  </td>
                </tr>
              ) : (
                benefits.map((benefit) => (
                  <tr key={benefit.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                    <td className="px-2.5 py-1.5 font-semibold">{typeLabel(benefit.benefitType)}</td>
                    <td className="px-2.5 py-1.5 text-slate-600 dark:text-slate-400">
                      {benefit.planName}
                      {benefit.notes ? (
                        <p className="mt-0.5 text-[10px] text-slate-400">{benefit.notes}</p>
                      ) : null}
                    </td>
                    <td className="px-2.5 py-1.5 text-slate-600 dark:text-slate-400">
                      {benefit.provider || '—'}
                      {benefit.policyNumber ? (
                        <p className="mt-0.5 font-mono text-[10px] text-slate-400">
                          {benefit.policyNumber}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono">
                      {formatMoney(benefit.coverageAmount)}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      <div>Employee {formatMoney(benefit.employeeContribution)}</div>
                      <div>Employer {formatMoney(benefit.employerContribution)}</div>
                    </td>
                    <td className="px-2.5 py-1.5 text-slate-600 dark:text-slate-400">
                      {benefit.startDateAD}
                      {benefit.endDateAD ? ` → ${benefit.endDateAD}` : ' → open'}
                    </td>
                    <td className="px-2.5 py-1.5">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                          benefit.status === 'ACTIVE'
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'border-slate-300 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}
                      >
                        {benefit.status === 'ACTIVE' ? 'Active' : 'Ended'}
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 text-right">
                      {canManage && benefit.status === 'ACTIVE' ? (
                        <button
                          onClick={() => handleEnd(benefit)}
                          disabled={busyId === benefit.id}
                          aria-label={`End ${benefit.planName}`}
                          className="cursor-pointer rounded-lg border border-amber-300 px-2 py-1 text-[10px] font-bold text-amber-700 hover:bg-amber-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-950/40"
                        >
                          {busyId === benefit.id ? 'Ending…' : 'End'}
                        </button>
                      ) : (
                        <span className="text-[10px] text-slate-400">
                          {benefit.status === 'ACTIVE' ? 'View only' : 'Ended'}
                        </span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {canManage ? (
          <section className="mt-4 space-y-3 border-t border-slate-100 pt-4 dark:border-slate-800">
            <h4 className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Add a benefit or insurance record
            </h4>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className={labelClass}>Benefit type</label>
                <select
                  value={benefitType}
                  onChange={(event) => setBenefitType(event.target.value as HrBenefitType)}
                  className={inputClass}
                >
                  {BENEFIT_TYPES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Plan name</label>
                <input
                  type="text"
                  value={planName}
                  onChange={(event) => setPlanName(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Provider</label>
                <input
                  type="text"
                  value={provider}
                  onChange={(event) => setProvider(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Policy / member no</label>
                <input
                  type="text"
                  value={policyNumber}
                  onChange={(event) => setPolicyNumber(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Coverage amount (NPR)</label>
                <input
                  type="number"
                  min="0"
                  value={coverageAmount}
                  onChange={(event) => setCoverageAmount(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Employee contribution (NPR)</label>
                <input
                  type="number"
                  min="0"
                  value={employeeContribution}
                  onChange={(event) => setEmployeeContribution(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Employer contribution (NPR)</label>
                <input
                  type="number"
                  min="0"
                  value={employerContribution}
                  onChange={(event) => setEmployerContribution(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>Start date (AD)</label>
                <input
                  type="date"
                  value={startDateAD}
                  onChange={(event) => setStartDateAD(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div>
                <label className={labelClass}>End date (AD)</label>
                <input
                  type="date"
                  value={endDateAD}
                  onChange={(event) => setEndDateAD(event.target.value)}
                  className={inputClass}
                />
              </div>
              <div className="sm:col-span-3">
                <label className={labelClass}>Notes (optional)</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(event) => setNotes(event.target.value)}
                  className={inputClass}
                />
              </div>
            </div>
            <div className="flex justify-end">
              <button
                onClick={handleAdd}
                disabled={saving}
                className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Plus className="h-3.5 w-3.5" />
                {saving ? 'Saving…' : 'Add benefit'}
              </button>
            </div>
          </section>
        ) : (
          <p className="mt-4 border-t border-slate-100 pt-3 text-[10px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
            You can see the benefit records, but adding or ending them needs the HR manage
            permission.
          </p>
        )}
      </ModalPanel>
    </div>
  );
};

export default EmployeeBenefitsDialog;
