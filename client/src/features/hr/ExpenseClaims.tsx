/**
 * People & HR → Expense Claims.
 *
 * One working surface for the P2-12 expense-claim flow: submit a claim for an
 * employee in the selected branch, see every claim with its status and
 * accounting-posting state, and let HR managers approve or reject a submitted
 * claim. The server owns branch scope, no-self-approval and the accounting
 * outbox transition; this screen forwards the shell's selected branch and
 * reloads the list after each successful action.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Receipt,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { useActivationKey } from '../../components/common/KeepMounted';
import { useDialog } from '../../components/common/DialogProvider';
import { PageHeader } from '../../components/common/PageHeader';
import { api } from '../../services/api';
import type { EmployeeRecord, HrExpenseClaimRecord } from '../../services/api';
import type { User } from '../../types';
import { isOperationAllowed } from '../../utils/permissions';
import { formatMoneyPrecise } from '../../utils/nprFormat';

interface ExpenseClaimsProps {
  currentUser: User | null;
  selectedBranchId?: string;
}

interface ClaimForm {
  employeeId: string;
  category: string;
  amount: string;
  currency: string;
  ticketCode: string;
  description: string;
  receiptAttached: boolean;
}

const CATEGORIES = [
  'TRAVEL',
  'FOOD',
  'ACCOMMODATION',
  'FUEL',
  'COMMUNICATION',
  'MATERIALS',
  'GENERAL',
  'OTHER',
] as const;
const CURRENCIES = ['NPR', 'USD', 'EUR', 'INR'] as const;

const panel =
  'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900/40';
const inputClass =
  'h-9 w-full rounded-lg border border-slate-300 bg-transparent px-3 text-xs text-slate-800 dark:border-slate-700 dark:text-slate-100';
const labelClass = 'mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-400';
const primaryButton =
  'flex cursor-pointer items-center gap-2 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-md transition-all hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60';
const secondaryButton =
  'cursor-pointer rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-[#0f1218] dark:text-slate-300 dark:hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60';
const tableHead =
  'border-b border-slate-100 text-left text-[10px] uppercase tracking-wide text-slate-400 dark:border-slate-800';
const tableRow = 'border-b border-slate-100 last:border-0 dark:border-slate-800';
const errorBox =
  'flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300';

const statusTone: Record<string, string> = {
  SUBMITTED: 'bg-amber-100 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300',
  APPROVED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300',
  REJECTED: 'bg-rose-100 text-rose-700 dark:bg-rose-950/40 dark:text-rose-300',
  PAID: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300',
};

const label = (value: string): string =>
  value
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

const outboxLabel: Record<string, string> = {
  PENDING_APPROVAL: 'Pending approval',
  QUEUED: 'Queued for posting',
  POSTED: 'Posted',
  FAILED: 'Posting failed',
  CANCELLED: 'Cancelled',
};

const StatusPill: React.FC<{ status: string }> = ({ status }) => (
  <span
    className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${
      statusTone[status] || statusTone.SUBMITTED
    }`}
  >
    {label(status)}
  </span>
);

const amountText = (claim: HrExpenseClaimRecord): string =>
  claim.currency === 'NPR'
    ? formatMoneyPrecise(claim.amount)
    : `${claim.currency} ${Number(claim.amount).toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;

const dateText = (value: string | null | undefined): string =>
  value ? String(value).slice(0, 10) : '—';

const emptyClaimForm = (): ClaimForm => ({
  employeeId: '',
  category: 'TRAVEL',
  amount: '',
  currency: 'NPR',
  ticketCode: '',
  description: '',
  receiptAttached: false,
});

export const ExpenseClaims: React.FC<ExpenseClaimsProps> = ({
  currentUser,
  selectedBranchId,
}) => {
  const activationKey = useActivationKey('hr-expense-claims');
  const { confirm: confirmDialog, alert: alertDialog, prompt: promptDialog } = useDialog();
  const canView =
    isOperationAllowed('hr-employee-view', currentUser?.role) ||
    isOperationAllowed('hr-employee-manage', currentUser?.role) ||
    isOperationAllowed('gl-payroll-manage', currentUser?.role);
  const canManage =
    isOperationAllowed('hr-employee-manage', currentUser?.role) ||
    isOperationAllowed('gl-payroll-manage', currentUser?.role);
  const branchScope = selectedBranchId && selectedBranchId !== 'ALL' ? selectedBranchId : undefined;

  const [claims, setClaims] = useState<HrExpenseClaimRecord[]>([]);
  const [employees, setEmployees] = useState<EmployeeRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [decidingId, setDecidingId] = useState('');
  const [form, setForm] = useState<ClaimForm>(() => emptyClaimForm());

  const loadAll = useCallback(async () => {
    if (!canView) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError('');
    try {
      const [claimRows, employeeRows] = await Promise.all([
        api.getHrExpenseClaims({ branchId: branchScope }),
        api.getEmployees({ branchId: branchScope, activeOnly: true, limit: 1000 }),
      ]);
      setClaims(Array.isArray(claimRows) ? claimRows : []);
      setEmployees(Array.isArray(employeeRows) ? employeeRows : []);
    } catch (err: any) {
      setLoadError(err?.message || 'Could not load expense claims.');
    } finally {
      setLoading(false);
    }
  }, [branchScope, canView]);

  useEffect(() => {
    void loadAll();
  }, [activationKey, loadAll]);

  const submitClaim = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.employeeId) {
      await alertDialog('Choose an employee for the claim.');
      return;
    }
    const amount = Number(form.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      await alertDialog('Enter a positive claim amount.');
      return;
    }
    setSaving(true);
    try {
      await api.createHrExpenseClaim({
        employeeId: form.employeeId,
        category: form.category,
        amount,
        currency: form.currency,
        ticketCode: form.ticketCode.trim() || null,
        description: form.description.trim(),
        receiptAttached: form.receiptAttached,
      });
      setForm((current) => ({
        ...emptyClaimForm(),
        employeeId: current.employeeId,
        category: current.category,
        currency: current.currency,
      }));
      await loadAll();
    } catch (err: any) {
      await alertDialog(`Could not submit the claim: ${err?.message || 'request failed'}`);
    } finally {
      setSaving(false);
    }
  };

  const decideClaim = async (claim: HrExpenseClaimRecord, approve: boolean) => {
    let note: string | null = null;
    if (approve) {
      const confirmed = await confirmDialog(
        `Approve ${claim.employeeName}'s ${label(claim.category)} claim for ${amountText(claim)}?`,
        { title: 'Approve expense claim', confirmLabel: 'Approve claim' }
      );
      if (!confirmed) return;
    } else {
      const reason = await promptDialog(
        `Why are you rejecting ${claim.employeeName}'s ${label(claim.category)} claim for ${amountText(claim)}?`,
        { title: 'Reject expense claim', placeholder: 'Reason for rejection', confirmLabel: 'Reject claim' }
      );
      if (reason === null) return;
      if (!reason.trim()) {
        await alertDialog('Enter a reason for rejecting the claim.');
        return;
      }
      note = reason.trim();
    }
    setDecidingId(claim.id);
    try {
      if (approve) {
        await api.approveHrExpenseClaim(claim.id, null);
      } else {
        await api.rejectHrExpenseClaim(claim.id, note);
      }
      await loadAll();
    } catch (err: any) {
      await alertDialog(`Could not decide the claim: ${err?.message || 'request failed'}`);
    } finally {
      setDecidingId('');
    }
  };

  if (!canView) {
    return (
      <div className="space-y-4">
        <PageHeader
          title="Expense Claims"
          description="Branch-scoped expense claims with approval and accounting status."
          icon={<Receipt className="h-5 w-5 text-indigo-500" />}
        />
        <div className={panel} data-testid="expense-claims-no-access">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Expense claims are available to accounts with the HR employee-view permission.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Expense Claims"
        description="Submit an employee expense claim, follow its status and decide pending claims in your branch."
        icon={<Receipt className="h-5 w-5 text-indigo-500" />}
        actions={
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className={secondaryButton}
          >
            <RefreshCw className={`mr-1 inline h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        }
      />

      {loadError ? (
        <div className={errorBox} role="alert">
          <span>{loadError}</span>
        </div>
      ) : null}

      {canManage ? (
        <section className={panel} aria-label="Submit expense claim">
          <div className="mb-3">
            <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              Submit a claim
            </h3>
            <p className="mt-0.5 text-[10px] text-slate-400">
              A submitted claim waits for approval. Approval queues the accounting posting.
            </p>
          </div>
          <form onSubmit={submitClaim} className="space-y-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label htmlFor="expense-claim-employee" className={labelClass}>
                  Employee
                </label>
                <select
                  id="expense-claim-employee"
                  value={form.employeeId}
                  onChange={(event) => setForm({ ...form, employeeId: event.target.value })}
                  className={inputClass}
                >
                  <option value="">Choose an employee</option>
                  {employees.map((employee) => (
                    <option key={employee.id} value={employee.id}>
                      {employee.name} ({employee.employeeCode})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="expense-claim-category" className={labelClass}>
                  Category
                </label>
                <select
                  id="expense-claim-category"
                  value={form.category}
                  onChange={(event) => setForm({ ...form, category: event.target.value })}
                  className={inputClass}
                >
                  {CATEGORIES.map((category) => (
                    <option key={category} value={category}>
                      {label(category)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="expense-claim-amount" className={labelClass}>
                  Amount
                </label>
                <input
                  id="expense-claim-amount"
                  type="number"
                  min="0.01"
                  step="0.01"
                  value={form.amount}
                  onChange={(event) => setForm({ ...form, amount: event.target.value })}
                  className={inputClass}
                  placeholder="0.00"
                />
              </div>
              <div>
                <label htmlFor="expense-claim-currency" className={labelClass}>
                  Currency
                </label>
                <select
                  id="expense-claim-currency"
                  value={form.currency}
                  onChange={(event) => setForm({ ...form, currency: event.target.value })}
                  className={inputClass}
                >
                  {CURRENCIES.map((currency) => (
                    <option key={currency} value={currency}>
                      {currency}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="expense-claim-ticket" className={labelClass}>
                  Ticket code (optional)
                </label>
                <input
                  id="expense-claim-ticket"
                  type="text"
                  value={form.ticketCode}
                  onChange={(event) => setForm({ ...form, ticketCode: event.target.value })}
                  className={inputClass}
                />
              </div>
              <div className="sm:col-span-2 lg:col-span-2">
                <label htmlFor="expense-claim-description" className={labelClass}>
                  Description
                </label>
                <input
                  id="expense-claim-description"
                  type="text"
                  value={form.description}
                  onChange={(event) => setForm({ ...form, description: event.target.value })}
                  className={inputClass}
                  placeholder="What was the expense for?"
                />
              </div>
              <div className="flex items-end">
                <label className="flex cursor-pointer items-center gap-2 pb-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={form.receiptAttached}
                    onChange={(event) =>
                      setForm({ ...form, receiptAttached: event.target.checked })
                    }
                    className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                  />
                  Receipt attached
                </label>
              </div>
            </div>
            <div className="flex justify-end">
              <button type="submit" disabled={saving} className={primaryButton}>
                <Send className="h-3.5 w-3.5" />
                {saving ? 'Submitting…' : 'Submit claim'}
              </button>
            </div>
          </form>
        </section>
      ) : (
        <div className={panel}>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Read-only view. Accounts with the HR employee-manage permission can submit and decide claims.
          </p>
        </div>
      )}

      <section className={panel} aria-label="Expense claim register">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-800 dark:text-slate-100">
              Expense claims
            </h3>
            <p className="mt-0.5 text-[10px] text-slate-400">
              {claims.length} claim{claims.length === 1 ? '' : 's'} in scope, newest first.
            </p>
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs" aria-label="Expense claims">
            <thead>
              <tr className={tableHead}>
                <th className="px-2 py-2 font-semibold">Employee</th>
                <th className="px-2 py-2 font-semibold">Category</th>
                <th className="px-2 py-2 font-semibold">Description</th>
                <th className="px-2 py-2 font-semibold text-right">Amount</th>
                <th className="px-2 py-2 font-semibold">Submitted</th>
                <th className="px-2 py-2 font-semibold">Status</th>
                {canManage ? <th className="px-2 py-2 text-right font-semibold">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={canManage ? 7 : 6} className="px-2 py-8 text-center text-xs text-slate-400">
                    Loading expense claims…
                  </td>
                </tr>
              ) : claims.length === 0 ? (
                <tr>
                  <td
                    colSpan={canManage ? 7 : 6}
                    className="px-2 py-8 text-center text-xs text-slate-400"
                    data-testid="expense-claims-empty"
                  >
                    No expense claims yet.
                  </td>
                </tr>
              ) : (
                claims.map((claim) => (
                  <tr key={claim.id} className={tableRow}>
                    <td className="px-2 py-2">
                      <div className="font-semibold text-slate-800 dark:text-slate-100">
                        {claim.employeeName}
                      </div>
                      <div className="text-[10px] text-slate-400">{claim.employeeCode}</div>
                    </td>
                    <td className="px-2 py-2 text-slate-600 dark:text-slate-300">
                      {label(claim.category)}
                      {claim.receiptAttached ? (
                        <div className="text-[10px] text-slate-400">Receipt attached</div>
                      ) : null}
                    </td>
                    <td className="px-2 py-2 text-slate-600 dark:text-slate-300">
                      {claim.description || '—'}
                      {claim.ticketCode ? (
                        <div className="font-mono text-[10px] text-slate-400">{claim.ticketCode}</div>
                      ) : null}
                    </td>
                    <td className="px-2 py-2 text-right font-mono">{amountText(claim)}</td>
                    <td className="px-2 py-2 text-slate-500 dark:text-slate-400">
                      {dateText(claim.submittedAt)}
                    </td>
                    <td className="px-2 py-2">
                      <StatusPill status={claim.status} />
                      {claim.accountingOutboxStatus ? (
                        <div className="mt-0.5 text-[10px] text-slate-400">
                          Posting: {outboxLabel[claim.accountingOutboxStatus] || claim.accountingOutboxStatus}
                        </div>
                      ) : null}
                      {claim.decisionNote ? (
                        <div className="mt-0.5 max-w-[200px] text-[10px] text-slate-400">
                          {claim.decisionNote}
                        </div>
                      ) : null}
                      {claim.decidedBy ? (
                        <div className="text-[10px] text-slate-400">by {claim.decidedBy}</div>
                      ) : null}
                    </td>
                    {canManage ? (
                      <td className="px-2 py-2 text-right">
                        {claim.status === 'SUBMITTED' ? (
                          <div className="flex justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => void decideClaim(claim, true)}
                              disabled={decidingId === claim.id}
                              data-testid={`expense-claim-approve-${claim.id}`}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold text-emerald-600 hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-60 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => void decideClaim(claim, false)}
                              disabled={decidingId === claim.id}
                              data-testid={`expense-claim-reject-${claim.id}`}
                              className="inline-flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60 dark:text-rose-400 dark:hover:bg-rose-950/40"
                            >
                              <XCircle className="h-3.5 w-3.5" />
                              Reject
                            </button>
                          </div>
                        ) : (
                          <span className="text-[10px] text-slate-400">—</span>
                        )}
                      </td>
                    ) : null}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};

export default ExpenseClaims;
