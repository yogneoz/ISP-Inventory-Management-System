/**
 * Cheque register — every cheque-bearing voucher in the period, plus every
 * cheque instrument the office recorded: by hand, or captured from the credit
 * sale or credit purchase it arrived with.
 *
 * A credit sale does not move money when the paper changes hands, so the invoice
 * posts unpaid and the cheque waits here: UNCLEARED, or PENDING while its date is
 * still in the future. When the bank advice arrives the operator records the
 * clearance date and posts the cleared cheque, which settles the credit invoice
 * and writes the party ledger/subledger entry against the chosen bank or till.
 * When the settlement turns out to be cash instead, the cheque is cancelled with
 * a reason — it keeps its number on file and the invoice stays unpaid for the
 * cash receipt to settle.
 *
 * A voucher cheque is different: it is corrected by correcting the voucher and
 * cleared in Cash & Bank Book's reconciliation view, so the ledger cannot be told
 * a cheque cleared without a statement line behind it.
 */
import React, { useEffect, useState } from 'react';
import {
  Ban,
  BadgeCheck,
  Download,
  Landmark,
  Loader2,
  Pencil,
  Plus,
  Printer,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import {
  cancelCheque,
  createCheque,
  deleteCheque,
  getCheques,
  postCheque,
  updateCheque,
  type ChequeInstrumentInput,
  type ChequeInstrumentPatch,
  type ChequeRegisterResponse,
  type ChequeRow,
  type ChequeStatus,
} from '../../services/api/chequeRegister';
import { getSettlementAccounts, type SettlementAccount } from '../../services/api/accounting';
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
  CANCELLED: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
};

const DIRECTION_LABEL: Record<string, string> = {
  RECEIVED: 'Received',
  ISSUED: 'Issued',
  VOUCHER: 'Voucher',
};

const SOURCE_LABEL: Record<string, string> = {
  SALES_INVOICE: 'Sales invoice',
  PURCHASE_INVOICE: 'Purchase bill',
};

const labelClass = 'text-[11px] font-semibold text-slate-500 dark:text-slate-400';
const fieldClass =
  'mt-1 h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white';
const iconButtonClass =
  'rounded-lg p-1 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-30 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white';

interface ChequeFormState {
  branchId: string;
  chequeNo: string;
  chequeDateAD: string;
  direction: 'ISSUED' | 'RECEIVED';
  party: string;
  bankName: string;
  amount: string;
  memo: string;
  status: 'UNCLEARED' | 'CLEARED';
  clearedOn: string;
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
  status: 'UNCLEARED',
  clearedOn: '',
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
  const [editing, setEditing] = useState<ChequeRow | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [posting, setPosting] = useState<ChequeRow | null>(null);
  const [postDate, setPostDate] = useState('');
  const [postAccountId, setPostAccountId] = useState('');
  const [postError, setPostError] = useState('');
  const [cancelling, setCancelling] = useState<ChequeRow | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [settlementAccounts, setSettlementAccounts] = useState<SettlementAccount[]>([]);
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

  // The posting picker only needs bank/till ledgers, and only when a posting or
  // a clearance is actually being recorded.
  useEffect(() => {
    if (!isVisible || !canRecord || (!posting && !showForm)) return;
    let live = true;
    void getSettlementAccounts()
      .then((rows) => {
        if (!live) return;
        setSettlementAccounts(rows.filter((row) => row.accountKind === 'BANK' || row.accountKind === 'CASH'));
      })
      .catch(() => {
        if (live) setSettlementAccounts([]);
      });
    return () => {
      live = false;
    };
  }, [isVisible, canRecord, posting, showForm]);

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
        Source: row.source === 'VOUCHER' ? row.journalNo : row.sourceDocNo || 'Recorded',
        Branch: row.branchName || '',
        Amount: row.amount,
        Status: row.status,
        ClearedOn: row.clearedOn || '',
        PostedJournal: row.postedJournalNo || '',
        CancelReason: row.cancelReason || '',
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
        { key: 'Branch', label: 'Branch' },
        { key: 'Amount', label: 'Amount' },
        { key: 'Status', label: 'Status' },
        { key: 'ClearedOn', label: 'Cleared on' },
        { key: 'PostedJournal', label: 'Posted journal' },
        { key: 'CancelReason', label: 'Cancellation reason' },
        { key: 'AgeDays', label: 'Age in days' },
      ],
      companyProfile
    );
  };

  const openForm = (row?: ChequeRow) => {
    if (row) {
      setEditing(row);
      setForm({
        branchId: row.branchId,
        chequeNo: row.chequeNo,
        chequeDateAD: row.chequeDateAD,
        direction: row.direction === 'RECEIVED' ? 'RECEIVED' : 'ISSUED',
        party: row.party || '',
        bankName: row.bankName || '',
        amount: String(row.amount),
        memo: row.memo || '',
        status: row.status === 'CLEARED' ? 'CLEARED' : 'UNCLEARED',
        clearedOn: row.clearedOn || '',
      });
    } else {
      setEditing(null);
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
    setEditing(null);
  };

  const submitForm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const amount = Number(form.amount);
    if (!editing && !form.branchId) return setFormError('Choose the branch the cheque belongs to.');
    if (!form.chequeNo.trim()) return setFormError('Enter the cheque number.');
    if (!form.chequeDateAD) return setFormError('Enter the cheque date.');
    if (!form.party.trim()) return setFormError('Enter the payee or drawer.');
    if (!Number.isFinite(amount) || amount <= 0) {
      return setFormError('Enter an amount greater than zero.');
    }
    if (form.status === 'CLEARED' && form.clearedOn && form.clearedOn < form.chequeDateAD) {
      return setFormError('A cheque cannot clear before its own cheque date.');
    }
    if (editing?.postedJournalId) {
      const lockedChange =
        form.chequeNo.trim() !== editing.chequeNo ||
        form.chequeDateAD !== editing.chequeDateAD ||
        form.party.trim() !== (editing.party || '') ||
        amount !== Number(editing.amount) ||
        form.direction !== (editing.direction === 'RECEIVED' ? 'RECEIVED' : 'ISSUED') ||
        form.status !== (editing.status === 'CLEARED' ? 'CLEARED' : 'UNCLEARED');
      if (lockedChange) {
        return setFormError(
          'This cheque is already posted. Only its notes, bank and clearance date can change; reverse the journal to change the money.'
        );
      }
    }

    setSaving(true);
    setFormError('');
    try {
      if (editing) {
        const patch: ChequeInstrumentPatch = {
          chequeNo: form.chequeNo.trim(),
          chequeDateAD: form.chequeDateAD,
          direction: form.direction,
          party: form.party.trim(),
          bankName: form.bankName.trim(),
          amount,
          memo: form.memo.trim(),
          status: form.status,
        };
        if (form.status === 'CLEARED' && form.clearedOn) patch.clearedOn = form.clearedOn;
        await updateCheque(editing.journalId, patch);
      } else {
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
        await createCheque(payload);
      }
      setShowForm(false);
      setEditing(null);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setFormError(err?.message || 'Could not save the cheque.');
    } finally {
      setSaving(false);
    }
  };

  const markCleared = async (row: ChequeRow) => {
    if (busyId) return;
    setBusyId(row.journalId);
    setError('');
    try {
      await updateCheque(row.journalId, { status: 'CLEARED' });
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Could not record the clearance.');
    } finally {
      setBusyId(null);
    }
  };

  const openPosting = (row: ChequeRow) => {
    setPosting(row);
    setPostDate(row.clearedOn || row.chequeDateAD || scope.asOfDate || '');
    setPostAccountId(row.settlementAccountId || '');
    setPostError('');
  };

  const submitPosting = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!posting || busyId) return;
    if (!postDate) return setPostError('Choose the date the money reaches the ledger.');
    setBusyId(posting.journalId);
    setPostError('');
    try {
      await postCheque(posting.journalId, {
        postingDateAD: postDate,
        settlementAccountId: postAccountId || undefined,
      });
      setPosting(null);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setPostError(err?.message || 'Could not post the cheque.');
    } finally {
      setBusyId(null);
    }
  };

  const openCancel = (row: ChequeRow) => {
    setCancelling(row);
    setCancelReason('');
    setCancelError('');
  };

  const submitCancel = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!cancelling || busyId) return;
    if (cancelReason.trim().length < 3) {
      return setCancelError('Give the reason the cheque is being cancelled.');
    }
    setBusyId(cancelling.journalId);
    setCancelError('');
    try {
      await cancelCheque(cancelling.journalId, cancelReason.trim());
      setCancelling(null);
      setCancelReason('');
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setCancelError(err?.message || 'Could not cancel the cheque.');
    } finally {
      setBusyId(null);
    }
  };

  const removeRow = async (row: ChequeRow) => {
    if (busyId) return;
    const confirmed = await confirmDialog(
      `Delete cheque ${row.chequeNo} (${formatNPR(row.amount)}) for ${row.party || 'no party'}? ` +
        'It is removed from the register entirely; a cancelled cheque keeps its number on file.'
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
      description="Cheques received and issued, the ones still to hit the bank, and the clearance that settles each credit invoice."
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
            <option value="CANCELLED">Cancelled</option>
          </select>
        </label>
        <span className="text-xs text-slate-500 dark:text-slate-400">
          {data ? (
            <>
              <span className="font-mono font-semibold text-slate-800 dark:text-slate-100">
                {data.totals.cheques}
              </span>{' '}
              {data.totals.cheques === 1 ? 'cheque' : 'cheques'} · still to hit the bank{' '}
              <span className="font-mono font-semibold text-amber-600 dark:text-amber-400">
                {formatNPR(data.totals.unclearedAmount)}
              </span>
              {data.totals.cancelled > 0 ? (
                <span className="ml-2 text-slate-400 dark:text-slate-500">
                  · {data.totals.cancelled} cancelled
                </span>
              ) : null}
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
                <th className="px-2.5 py-1.5 text-left">Against</th>
                <th className="px-2.5 py-1.5 text-left">Branch</th>
                <th className="px-2.5 py-1.5 text-right">Amount</th>
                <th className="px-2.5 py-1.5 text-left">Status</th>
                <th className="px-2.5 py-1.5 text-left">Cleared on</th>
                <th className="px-2.5 py-1.5 text-left">Posted</th>
                <th className="px-2.5 py-1.5 text-right">Age (days)</th>
                <th className="px-2.5 py-1.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const manual = row.source === 'MANUAL';
                const posted = Boolean(row.postedJournalId);
                const closed = row.status === 'CANCELLED';
                return (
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
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {manual ? (
                        row.sourceDocNo ? (
                          <span className="flex flex-col">
                            <span className="font-mono">{row.sourceDocNo}</span>
                            <span className="text-[10px] text-slate-400">
                              {SOURCE_LABEL[row.sourceDocType || ''] || 'Recorded'}
                            </span>
                          </span>
                        ) : (
                          <span className="text-slate-400">Recorded by hand</span>
                        )
                      ) : (
                        <span className="font-mono">{row.journalNo}</span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5">{row.branchName || row.branchId}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{formatNPR(row.amount)}</td>
                    <td className="px-2.5 py-1.5">
                      <span
                        title={row.cancelReason || undefined}
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${STATUS_CLASS[row.status]}`}
                      >
                        {busyId === row.journalId ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : null}
                        {row.status}
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 font-mono whitespace-nowrap">
                      {row.clearedOn || '—'}
                    </td>
                    <td className="px-2.5 py-1.5 whitespace-nowrap">
                      {posted ? (
                        <span className="flex flex-col">
                          <span className="font-mono">{row.postedJournalNo || 'posted'}</span>
                          {row.postedJournalDateAD ? (
                            <span className="text-[10px] text-slate-400">
                              {row.postedJournalDateAD}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className="text-slate-300 dark:text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono">{row.ageDays}</td>
                    <td className="px-2.5 py-1.5">
                      {manual && canRecord ? (
                        <span className="flex items-center justify-end gap-0.5 print:hidden">
                          <button
                            type="button"
                            onClick={() => openForm(row)}
                            disabled={busyId === row.journalId || closed}
                            title={`Edit cheque ${row.chequeNo}`}
                            aria-label={`Edit cheque ${row.chequeNo}`}
                            className={iconButtonClass}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => markCleared(row)}
                            disabled={
                              busyId === row.journalId ||
                              posted ||
                              closed ||
                              row.status === 'CLEARED'
                            }
                            title={
                              row.status === 'CLEARED'
                                ? 'Already cleared'
                                : `Record the bank advice for cheque ${row.chequeNo}`
                            }
                            aria-label={`Mark cheque ${row.chequeNo} cleared`}
                            className={`${iconButtonClass} hover:bg-emerald-50 hover:text-emerald-700 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300`}
                          >
                            <BadgeCheck className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openPosting(row)}
                            disabled={
                              busyId === row.journalId ||
                              posted ||
                              closed ||
                              row.status !== 'CLEARED'
                            }
                            title={
                              posted
                                ? `Posted as ${row.postedJournalNo || 'a journal'}`
                                : row.status === 'CLEARED'
                                  ? `Post cheque ${row.chequeNo} to the ledger`
                                  : 'Record the clearance before posting'
                            }
                            aria-label={`Post cheque ${row.chequeNo} to the ledger`}
                            className={`${iconButtonClass} hover:bg-indigo-50 hover:text-indigo-700 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-300`}
                          >
                            <Landmark className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => openCancel(row)}
                            disabled={busyId === row.journalId || posted || closed}
                            title={
                              posted
                                ? 'Reverse the journal before cancelling'
                                : `Cancel cheque ${row.chequeNo} (settled in cash instead)`
                            }
                            aria-label={`Cancel cheque ${row.chequeNo}`}
                            className={`${iconButtonClass} hover:bg-amber-50 hover:text-amber-700 dark:hover:bg-amber-950/40 dark:hover:text-amber-300`}
                          >
                            <Ban className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeRow(row)}
                            disabled={busyId === row.journalId || posted}
                            title={
                              posted
                                ? 'Posted cheques are cancelled, not deleted'
                                : `Delete cheque ${row.chequeNo}`
                            }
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
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        !loading && !error && (
          <RegisterEmpty message="No cheque-bearing vouchers or recorded cheques in this period." />
        )
      )}

      {showForm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs print:hidden">
          <ModalPanel
            label={editing ? 'Edit cheque' : 'Add cheque'}
            onClose={closeForm}
            className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
          >
            <div className="mb-4 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold">{editing ? 'Edit cheque' : 'Add cheque'}</h3>
                <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                  {editing
                    ? editing.postedJournalId
                      ? 'This cheque is posted: its money is fixed, but its notes, bank and clearance date can still be corrected.'
                      : 'Correct any detail of this cheque, or record the day the bank cleared it.'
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
                    disabled={Boolean(editing)}
                    onChange={(event) => setForm({ ...form, branchId: event.target.value })}
                    className={`${fieldClass} disabled:opacity-60`}
                    title={editing ? 'A cheque stays in the branch it was filed under' : undefined}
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
              {editing ? (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className={labelClass}>Status</label>
                    <select
                      value={form.status}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          status: event.target.value as 'UNCLEARED' | 'CLEARED',
                        })
                      }
                      className={fieldClass}
                    >
                      <option value="UNCLEARED">Uncleared</option>
                      <option value="CLEARED">Cleared</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>Cleared on</label>
                    <input
                      type="date"
                      value={form.clearedOn}
                      disabled={form.status !== 'CLEARED'}
                      onChange={(event) => setForm({ ...form, clearedOn: event.target.value })}
                      className={`${fieldClass} disabled:opacity-60`}
                    />
                  </div>
                </div>
              ) : null}
              <div>
                <label className={labelClass}>Notes</label>
                <input
                  value={form.memo}
                  onChange={(event) => setForm({ ...form, memo: event.target.value })}
                  placeholder="Optional"
                  className={fieldClass}
                />
              </div>
              {form.status === 'CLEARED' && form.status !== (editing?.status || 'UNCLEARED') && !form.clearedOn ? (
                <p className="rounded-lg bg-sky-50 px-2.5 py-1.5 text-[11px] text-sky-800 dark:bg-sky-950/40 dark:text-sky-300">
                  Leave the clearance date empty to record today.
                </p>
              ) : null}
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
                  {editing ? 'Save changes' : 'Record cheque'}
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}

      {posting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs print:hidden">
          <ModalPanel
            label="Post cleared cheque"
            onClose={() => (busyId ? undefined : setPosting(null))}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
          >
            <h3 className="text-base font-bold">Post cleared cheque</h3>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              Cheque <span className="font-mono">{posting.chequeNo}</span> for{' '}
              {formatNPR(posting.amount)} ({posting.direction === 'RECEIVED' ? 'received from' : 'issued to'}{' '}
              {posting.party || 'no party'}). This debits/credits the party ledger and subledger through the
              chosen account, and settles{' '}
              {posting.sourceDocNo ? `invoice ${posting.sourceDocNo}` : 'no linked invoice'}.
            </p>
            <form onSubmit={submitPosting} className="mt-4 space-y-3">
              <div>
                <label className={labelClass}>Posting date (AD) *</label>
                <input
                  type="date"
                  value={postDate}
                  onChange={(event) => setPostDate(event.target.value)}
                  className={fieldClass}
                />
              </div>
              <div>
                <label className={labelClass}>
                  {posting.direction === 'RECEIVED' ? 'Deposit into' : 'Paid from'}
                </label>
                <select
                  value={postAccountId}
                  onChange={(event) => setPostAccountId(event.target.value)}
                  className={fieldClass}
                >
                  <option value="">Chart default bank ledger</option>
                  {settlementAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.code} — {account.name}
                      {account.accountKind === 'CASH' ? ' (cash)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {postError ? (
                <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                  {postError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPosting(null)}
                  disabled={Boolean(busyId)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={Boolean(busyId)}
                  className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                >
                  {busyId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Post to ledger
                </button>
              </div>
            </form>
          </ModalPanel>
        </div>
      )}

      {cancelling && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs print:hidden">
          <ModalPanel
            label="Cancel cheque"
            onClose={() => (busyId ? undefined : setCancelling(null))}
            className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#0f1218] dark:text-white"
          >
            <h3 className="text-base font-bold">Cancel cheque</h3>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              Cheque <span className="font-mono">{cancelling.chequeNo}</span> for{' '}
              {formatNPR(cancelling.amount)}. Use this when the settlement turned out to be cash. The cheque
              keeps its number and reason on file and stops counting as money on its way to the bank; the
              invoice stays unpaid for the cash receipt to settle in Cash &amp; Bank Entry.
            </p>
            <form onSubmit={submitCancel} className="mt-4 space-y-3">
              <div>
                <label className={labelClass}>Reason *</label>
                <textarea
                  value={cancelReason}
                  onChange={(event) => setCancelReason(event.target.value)}
                  rows={2}
                  placeholder="Paid in cash on 2026-12-01"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
                />
              </div>
              {cancelError ? (
                <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                  {cancelError}
                </p>
              ) : null}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCancelling(null)}
                  disabled={Boolean(busyId)}
                  className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Keep cheque
                </button>
                <button
                  type="submit"
                  disabled={Boolean(busyId)}
                  className="flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
                >
                  {busyId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                  Cancel cheque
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
