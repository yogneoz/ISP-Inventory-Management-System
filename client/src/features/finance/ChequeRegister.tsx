/**
 * Cheque register — every cheque-bearing voucher in the period, plus the
 * cheques the office writes down by hand.
 *
 * A cheque book is issued before anything is posted, and an instrument may never
 * belong to an invoice at all, so the register accepts a manual cheque: number,
 * date, payee, bank, amount. A wrong detail is corrected in place and a row
 * entered by mistake is deleted — neither is a posted document, so neither
 * leaves a bad line behind. It is marked cleared here when the bank advice
 * arrives.
 *
 * A voucher cheque is different: it is corrected by correcting the voucher, and
 * cleared in Cash & Bank Book's reconciliation view, so the ledger cannot be
 * told a cheque cleared without a statement line behind it.
 */
import React, { useEffect, useState } from 'react';
import { Download, Loader2, Pencil, Plus, Printer, Trash2, Wallet, X } from 'lucide-react';
import {
  createCheque,
  deleteCheque,
  getCheques,
  setChequeStatus,
  updateCheque,
  type ChequeInstrumentInput,
  type ChequeInstrumentPatch,
  type ChequeRegisterResponse,
  type ChequeRow,
  type ChequeStatus,
} from '../../services/api/chequeRegister';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { useDialog } from '../../components/common/DialogProvider';
import { ModalPanel } from '../../components/common/ModalPanel';
import { useBootstrapData } from '../../contexts/AppProviders';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { isOperationAllowed } from '../../utils/permissions';

const STATUS_CLASS: Record<ChequeStatus, string> = {
  CLEARED: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  UNCLEARED: 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  PENDING: 'bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-300',
};

const DIRECTION_LABEL: Record<string, string> = {
  RECEIVED: 'Received',
  ISSUED: 'Issued',
  VOUCHER: 'Voucher',
};

const labelClass = 'text-[11px] font-semibold text-slate-500 dark:text-slate-400';
const fieldClass =
  'mt-1 h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white';
const iconButtonClass =
  'rounded-lg p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white';

interface ChequeFormState {
  branchId: string;
  chequeNo: string;
  chequeDateAD: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  bankName: string;
  amount: string;
  memo: string;
}

const EMPTY_FORM: ChequeFormState = {
  branchId: '',
  chequeNo: '',
  chequeDateAD: '',
  direction: 'ISSUED',
  party: '',
  bankName: '',
  amount: '',
  memo: '',
};

export const ChequeRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  const { branches, companyProfile } = useBootstrapData();
  const { confirm: confirmDialog } = useDialog();
  const scope = useAccountingScope(branches, currentUser, { defaultFrom: fiscalYearStartAD });
  const [status, setStatus] = useState<'ALL' | ChequeStatus>('ALL');
  const [data, setData] = useState<ChequeRegisterResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [form, setForm] = useState<ChequeFormState>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const activationKey = useActivationKey('cheque-register');
  const isVisible = useTabActive('cheque-register') && scope.allowed;
  const canRecord = isOperationAllowed('gl-post', currentUser?.role);

  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void getCheques({
      from: scope.fromDate,
      to: scope.asOfDate,
      branchId: scope.branchId,
      status: status === 'ALL' ? undefined : status,
    })
      .then((next) => {
        if (live) setData(next);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the cheque register.');
        setData(null);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.branchId, scope.fromDate, scope.asOfDate, status, activationKey, reloadKey]);

  const rows = data?.rows || [];
  const branchOptions = scope.scopedBranches.length ? scope.scopedBranches : branches;

  const handleExport = () => {
    exportToCSV(
      'Cheque_Register',
      rows.map((row) => ({
        ChequeDateAD: row.chequeDateAD,
        ChequeDateBS: row.chequeDateBS || '',
        ChequeNo: row.chequeNo,
        Direction: DIRECTION_LABEL[row.direction] || row.direction,
        Party: row.party || '',
        Bank: row.bankName || '',
        Source: row.source === 'MANUAL' ? 'Recorded' : 'Voucher',
        Voucher: row.journalNo,
        Branch: row.branchName || '',
        Amount: row.amount,
        Status: row.status,
        AgeDays: row.ageDays,
      })),
      [
        { key: 'ChequeDateAD', label: 'Cheque date (AD)' },
        { key: 'ChequeDateBS', label: 'Cheque date (BS)' },
        { key: 'ChequeNo', label: 'Cheque no.' },
        { key: 'Direction', label: 'Received / Issued' },
        { key: 'Party', label: 'Party' },
        { key: 'Bank', label: 'Bank' },
        { key: 'Source', label: 'Source' },
        { key: 'Voucher', label: 'Voucher' },
        { key: 'Branch', label: 'Branch' },
        { key: 'Amount', label: 'Amount' },
        { key: 'Status', label: 'Status' },
        { key: 'AgeDays', label: 'Age in days' },
      ],
      companyProfile
    );
  };

  const openForm = (row?: ChequeRow) => {
    if (row) {
      setEditingId(row.journalId);
      setForm({
        branchId: row.branchId,
        chequeNo: row.chequeNo,
        chequeDateAD: row.chequeDateAD,
        direction: row.direction === 'RECEIVED' ? 'RECEIVED' : 'ISSUED',
        party: row.party || '',
        bankName: row.bankName || '',
        amount: String(row.amount),
        memo: row.memo || '',
      });
    } else {
      setEditingId(null);
      setForm({
        ...EMPTY_FORM,
        branchId:
          scope.branchId && scope.branchId !== 'ALL'
            ? scope.branchId
            : branchOptions[0]?.id || '',
        chequeDateAD: scope.asOfDate || '',
      });
    }
    setFormError('');
    setShowForm(true);
  };

  const closeForm = () => {
    if (saving) return;
    setShowForm(false);
    setEditingId(null);
  };

  const submitForm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const amount = Number(form.amount);
    if (!editingId && !form.branchId) return setFormError('Choose the branch the cheque belongs to.');
    if (!form.chequeNo.trim()) return setFormError('Enter the cheque number.');
    if (!form.chequeDateAD) return setFormError('Enter the cheque date.');
    if (!form.party.trim()) return setFormError('Enter the payee or drawer.');
    if (!Number.isFinite(amount) || amount <= 0) {
      return setFormError('Enter an amount greater than zero.');
    }

    const payload: ChequeInstrumentInput = {
      branchId: form.branchId,
      chequeNo: form.chequeNo.trim(),
      chequeDateAD: form.chequeDateAD,
      direction: form.direction,
      party: form.party.trim(),
      bankName: form.bankName.trim() || undefined,
      amount,
      memo: form.memo.trim() || undefined,
    };

    setSaving(true);
    setFormError('');
    try {
      if (editingId) {
        const patch: ChequeInstrumentPatch = {
          chequeNo: payload.chequeNo,
          chequeDateAD: payload.chequeDateAD,
          direction: payload.direction,
          party: payload.party,
          bankName: payload.bankName ?? '',
          amount: payload.amount,
          memo: payload.memo ?? '',
        };
        await updateCheque(editingId, patch);
      } else {
        await createCheque(payload);
      }
      setShowForm(false);
      setEditingId(null);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setFormError(err?.message || 'Could not save the cheque.');
    } finally {
      setSaving(false);
    }
  };

  const toggleStatus = async (row: ChequeRow) => {
    if (busyId) return;
    const next = row.status === 'CLEARED' ? 'UNCLEARED' : 'CLEARED';
    setBusyId(row.journalId);
    setError('');
    try {
      await setChequeStatus(row.journalId, next);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Could not update the cheque.');
    } finally {
      setBusyId(null);
    }
  };

  const removeRow = async (row: ChequeRow) => {
    if (busyId) return;
    const confirmed = await confirmDialog(
      `Delete cheque ${row.chequeNo} (${formatNPR(row.amount)}) for ${row.party || 'no party'}? ` +
        'It is removed from the register; a voucher cheque is reversed instead.'
    );
    if (!confirmed) return;
    setBusyId(row.journalId);
    setError('');
    try {
      await deleteCheque(row.journalId);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Could not delete the cheque.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AccountingRegisterShell
      title="Cheque Register"
      description="Cheques received and issued, with post-dated instruments and the uncleared value still to hit the bank."
      icon={<Wallet className="h-5 w-5 text-indigo-500" />}
      registerName="cheque register"
      scope={scope}
      dateMode={dateMode}
      printable
      loading={loading}
      error={error}
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
      headerActions={
        <>
          {canRecord && (
            <button
              type="button"
              onClick={() => openForm()}
              className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-indigo-700 print:hidden"
            >
              <Plus className="h-3.5 w-3.5" />
              Add cheque
            </button>
          )}
          <button
            type="button"
            onClick={handleExport}
            disabled={rows.length === 0}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Download className="h-3.5 w-3.5 text-slate-400" />
            CSV
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            disabled={rows.length === 0}
            className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Printer className="h-3.5 w-3.5 text-slate-400" />
            Print
          </button>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <label className="text-xs font-semibold text-slate-500 dark:text-slate-400">
          Status
          <select
            aria-label="Cheque status"
            value={status}
            onChange={(event) => setStatus(event.target.value as 'ALL' | ChequeStatus)}
            className="ml-2 h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
          >
            <option value="ALL">All cheques</option>
            <option value="UNCLEARED">Uncleared</option>
            <option value="PENDING">Post-dated</option>
            <option value="CLEARED">Cleared</option>
          </select>
        </label>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {data ? (
            <>
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {data.totals.cheques}
              </span>{' '}
              {data.totals.cheques === 1 ? 'cheque' : 'cheques'} · uncleared value{' '}
              <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                {formatNPR(data.totals.unclearedAmount)}
              </span>
            </>
          ) : (
            <span className="text-slate-400 dark:text-slate-500">Loading totals…</span>
          )}
        </span>
      </div>

      {rows.length > 0 ? (
        <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
          <table className="print-table w-full text-xs">
            <thead className="bg-slate-50 text-[10px] uppercase tracking-wide text-slate-500 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <th className="px-2.5 py-1.5 text-left">Cheque date</th>
                <th className="px-2.5 py-1.5 text-left">Cheque no.</th>
                <th className="px-2.5 py-1.5 text-left">Direction</th>
                <th className="px-2.5 py-1.5 text-left">Party</th>
                <th className="px-2.5 py-1.5 text-left">Bank</th>
                <th className="px-2.5 py-1.5 text-left">Voucher</th>
                <th className="px-2.5 py-1.5 text-left">Branch</th>
                <th className="px-2.5 py-1.5 text-right">Amount</th>
                <th className="px-2.5 py-1.5 text-left">Status</th>
                <th className="px-2.5 py-1.5 text-right">Age (days)</th>
                <th className="px-2.5 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={`${row.source}:${row.journalId}`}
                  className="border-t border-slate-100 dark:border-slate-800"
                >
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                    {row.chequeDateAD}
                    {row.chequeDateBS ? (
                      <span className="ml-1 text-slate-400">({row.chequeDateBS})</span>
                    ) : null}
                  </td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">{row.chequeNo}</td>
                  <td className="px-2.5 py-1.5">{DIRECTION_LABEL[row.direction] || row.direction}</td>
                  <td className="px-2.5 py-1.5">{row.party || '—'}</td>
                  <td className="px-2.5 py-1.5">{row.bankName || '—'}</td>
                  <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                    {row.source === 'MANUAL' ? 'Manual' : row.journalNo}
                  </td>
                  <td className="px-2.5 py-1.5">{row.branchName || row.branchId}</td>
                  <td className="px-2.5 py-1.5 text-right font-mono">{formatNPR(row.amount)}</td>
                  <td className="px-2.5 py-1.5">
                    {row.source === 'MANUAL' && canRecord ? (
                      <button
                        type="button"
                        onClick={() => toggleStatus(row)}
                        disabled={busyId === row.journalId || row.status === 'PENDING'}
                        title={
                          row.status === 'PENDING'
                            ? 'A post-dated cheque clears after its date'
                            : row.status === 'CLEARED'
                              ? 'Mark uncleared'
                              : 'Mark cleared'
                        }
                        className="rounded-full disabled:cursor-not-allowed"
                      >
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_CLASS[row.status]}`}
                        >
                          {busyId === row.journalId ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : null}
                          {row.status}
                        </span>
                      </button>
                    ) : (
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_CLASS[row.status]}`}
                      >
                        {row.status}
                      </span>
                    )}
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono">{row.ageDays}</td>
                  <td className="px-2.5 py-1.5">
                    {row.source === 'MANUAL' && canRecord ? (
                      <span className="flex items-center justify-end gap-0.5 print:hidden">
                        <button
                          type="button"
                          onClick={() => openForm(row)}
                          disabled={busyId === row.journalId}
                          title={`Edit cheque ${row.chequeNo}`}
                          aria-label={`Edit cheque ${row.chequeNo}`}
                          className={iconButtonClass}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeRow(row)}
                          disabled={busyId === row.journalId}
                          title={`Delete cheque ${row.chequeNo}`}
                          aria-label={`Delete cheque ${row.chequeNo}`}
                          className={`${iconButtonClass} hover:bg-rose-50 hover:text-rose-700 dark:hover:bg-rose-950/40 dark:hover:text-rose-300`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    ) : (
                      <span className="block text-right text-slate-300 dark:text-slate-600">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        !loading && !error && <RegisterEmpty message="No cheque-bearing vouchers in this period." />
      )}

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs print:hidden">
          <ModalPanel
            label={editingId ? 'Edit cheque' : 'Add cheque'}
            onClose={closeForm}
            className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
          >
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">{editingId ? 'Edit cheque' : 'Add cheque'}</h3>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  {editingId
                    ? 'Correct the details of this recorded cheque. No voucher is affected.'
                    : 'Record the instrument itself — no voucher or invoice is needed.'}
                </p>
              </div>
              <button
                type="button"
                onClick={closeForm}
                className="cursor-pointer rounded-lg p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                aria-label="Close"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <form onSubmit={submitForm} className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelClass}>Cheque no. *</label>
                  <input
                    value={form.chequeNo}
                    onChange={(event) => setForm({ ...form, chequeNo: event.target.value })}
                    placeholder="012345"
                    className={`${fieldClass} font-mono`}
                  />
                </div>
                <div>
                  <label className={labelClass}>Cheque date (AD) *</label>
                  <input
                    type="date"
                    value={form.chequeDateAD}
                    onChange={(event) => setForm({ ...form, chequeDateAD: event.target.value })}
                    className={fieldClass}
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelClass}>Direction</label>
                  <select
                    value={form.direction}
                    onChange={(event) =>
                      setForm({ ...form, direction: event.target.value as 'ISSUED' | 'RECEIVED' })
                    }
                    className={fieldClass}
                  >
                    <option value="ISSUED">Issued</option>
                    <option value="RECEIVED">Received</option>
                  </select>
                </div>
                <div>
                  <label className={labelClass}>Branch *</label>
                  <select
                    value={form.branchId}
                    disabled={Boolean(editingId)}
                    onChange={(event) => setForm({ ...form, branchId: event.target.value })}
                    className={`${fieldClass} disabled:opacity-60`}
                    title={editingId ? 'A cheque stays in the branch it was filed under' : undefined}
                  >
                    <option value="">Choose a branch…</option>
                    {branchOptions.map((branch) => (
                      <option key={branch.id} value={branch.id}>
                        {branch.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className={labelClass}>Payee / drawer *</label>
                <input
                  value={form.party}
                  onChange={(event) => setForm({ ...form, party: event.target.value })}
                  placeholder="Who the cheque is written to, or who wrote it"
                  className={fieldClass}
                />
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className={labelClass}>Bank</label>
                  <input
                    value={form.bankName}
                    onChange={(event) => setForm({ ...form, bankName: event.target.value })}
                    placeholder="NIC Asia, Nabil…"
                    className={fieldClass}
                  />
                </div>
                <div>
                  <label className={labelClass}>Amount (NPR) *</label>
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={form.amount}
                    onChange={(event) => setForm({ ...form, amount: event.target.value })}
                    placeholder="0.00"
                    className={`${fieldClass} font-mono`}
                  />
                </div>
              </div>
              <div>
                <label className={labelClass}>Notes</label>
                <input
                  value={form.memo}
                  onChange={(event) => setForm({ ...form, memo: event.target.value })}
                  placeholder="Optional"
                  className={fieldClass}
                />
              </div>
              {formError ? (
                <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                  {formError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={closeForm}
                  disabled={saving}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  {editingId ? 'Save changes' : 'Record cheque'}
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}
    </AccountingRegisterShell>
  );
};

export default ChequeRegister;
