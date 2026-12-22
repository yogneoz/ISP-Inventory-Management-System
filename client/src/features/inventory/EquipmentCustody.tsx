/**
 * Equipment custody — the branch-wide answer to "who holds what".
 *
 * The per-employee panel (`EmployeeStockPanel`) is mounted on one person's
 * profile; this is the register a branch manager works from: every recorded
 * holding in their branches, plus the two movements that move custody between
 * people — issuing units out of branch stock and transferring them from one
 * holder to another.
 *
 * Nothing here talks to the server any other way: holdings and the roster it
 * picks people from come from `employee-stock-view`, and both writes go through
 * the same `/api/employee-stock` routes the panel and the phone use. The server
 * re-checks every branch predicate and refusal, so the screen's job is to show
 * what it answers — including the cross-branch refusal, whose message carries
 * the return-then-issue remedy — instead of a generic failure.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowLeftRight, ArrowUpFromLine, Loader2, PackageSearch, RefreshCw } from 'lucide-react';
import { api } from '../../services/api';
import type {
  CustodyDepartmentRollup,
  CustodyEmployee,
  CustodyTieOut,
  EmployeeStockHolding,
} from '../../services/api';
import type { Product, User } from '../../types';
import { isOperationAllowed } from '../../utils/permissions';
import { loadUserSession } from '../../utils/sessionCache';

interface EquipmentCustodyProps {
  currentUser?: User | null;
  selectedBranchId?: string;
  products?: Product[];
}

interface Refusal {
  code: string | null;
  message: string;
}

const CROSS_BRANCH_HINT =
  'Custody cannot jump between branches in one step. Return the units to the branch that holds them, then issue them from the branch that wants them.';

const panelClass =
  'rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900/40';
const labelClass = 'text-[10px] font-semibold uppercase tracking-wide text-slate-400';
const inputClass =
  'mt-1 h-9 w-full rounded-lg border border-slate-300 bg-transparent px-2.5 text-xs dark:border-slate-700';
const primaryButton =
  'flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-900 dark:hover:bg-white';
const ghostButton =
  'flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800';
const errorBox =
  'flex items-start gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:border-rose-500/40 dark:bg-rose-950/30 dark:text-rose-300';
const okBox =
  'rounded-xl border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-950/30 dark:text-emerald-300';

const refusalOf = (err: any): Refusal => ({
  code: typeof err?.body?.code === 'string' ? err.body.code : null,
  message: String(err?.message || 'The server refused the request.'),
});

const stampOf = (value: string): string => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
};

export const EquipmentCustody: React.FC<EquipmentCustodyProps> = ({
  currentUser,
  selectedBranchId,
  products,
}) => {
  const session = loadUserSession();
  const role = currentUser?.role || session?.currentUser?.role || '';
  const canView = isOperationAllowed('employee-stock-view', role);
  // Issuing takes a unit off the shelf into a person's custody — the deploy
  // grant, not the stock-out the technician holds. Transferring custody between
  // two people is still the stock-out control the route uses.
  const canDeploy = isOperationAllowed('stock-deploy', role);
  const canMove = isOperationAllowed('stock-out', role);

  const [holdings, setHoldings] = useState<EmployeeStockHolding[]>([]);
  const [roster, setRoster] = useState<CustodyEmployee[]>([]);
  const [tieOut, setTieOut] = useState<CustodyTieOut | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<Refusal | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [notice, setNotice] = useState('');
  const [writeError, setWriteError] = useState<Refusal | null>(null);
  const [busy, setBusy] = useState(false);

  const [departments, setDepartments] = useState<CustodyDepartmentRollup[]>([]);
  const [issueForm, setIssueForm] = useState({
    employeeId: '',
    productId: '',
    quantity: '1',
    reason: '',
    serials: '',
  });
  const [transferForm, setTransferForm] = useState({
    fromEmployeeId: '',
    toEmployeeId: '',
    productId: '',
    quantity: '1',
    reason: '',
  });

  const load = useCallback(async () => {
    if (!canView) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [nextHoldings, nextRoster, nextTieOut, nextDepartments] = await Promise.all([
        api.getEmployeeStockHoldings({}),
        api.getCustodyEmployees(),
        api.getCustodyTieOut({}),
        api.getCustodyDepartments(),
      ]);
      setHoldings(Array.isArray(nextHoldings) ? nextHoldings : []);
      setRoster(Array.isArray(nextRoster) ? nextRoster : []);
      setTieOut(nextTieOut && Array.isArray(nextTieOut.rows) ? nextTieOut : null);
      setDepartments(Array.isArray(nextDepartments) ? nextDepartments : []);
    } catch (err) {
      setLoadError(refusalOf(err));
      setHoldings([]);
      setRoster([]);
      setTieOut(null);
      setDepartments([]);
    } finally {
      setLoading(false);
    }
  }, [canView]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  const employeeLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const person of roster) map.set(person.id, `${person.name}${person.employee_code ? ` (${person.employee_code})` : ''}`);
    for (const holding of holdings) {
      if (!map.has(holding.employee_id)) map.set(holding.employee_id, holding.employee_name || holding.employee_id);
    }
    return map;
  }, [roster, holdings]);

  const holders = useMemo(() => new Set(holdings.map((row) => row.employee_id)).size, [holdings]);
  const units = useMemo(() => holdings.reduce((sum, row) => sum + Number(row.quantity || 0), 0), [holdings]);
  const productList = useMemo(() => (Array.isArray(products) ? products : []), [products]);
  // F7 remainder: drift the row arithmetic cannot see — a register row with no
  // holding, and a holding in a branch the person has left.
  const serialDrift = tieOut?.detectors?.serialInCustodyWithoutHolding ?? [];
  const branchDrift = tieOut?.detectors?.holdingAtAbandonedBranch ?? [];
  const issueProduct = productList.find((product) => String(product.id) === issueForm.productId) || null;
  // The ledger refuses a serialised issue without one serial per unit, so the
  // form asks for them up front instead of surfacing a 400 after the click.
  const issueSerialTracked = Boolean(
    issueProduct &&
      (issueProduct.requiresSerialTracking === true || issueProduct.trackingType !== 'QUANTITY_ONLY')
  );
  const issueSerials = issueForm.serials
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  const startTransfer = (row: EmployeeStockHolding) => {
    setWriteError(null);
    setNotice('');
    setTransferForm((prev) => ({
      ...prev,
      fromEmployeeId: row.employee_id,
      productId: row.product_id,
      quantity: String(row.quantity),
      toEmployeeId: prev.toEmployeeId === row.employee_id ? '' : prev.toEmployeeId,
    }));
  };

  const submitIssue = async () => {
    setWriteError(null);
    setNotice('');
    if (!issueForm.employeeId || !issueForm.productId) {
      setWriteError({ code: null, message: 'Pick the person receiving the units and the product they are getting.' });
      return;
    }
    const quantity = Number(issueForm.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setWriteError({ code: null, message: 'The quantity must be a whole number of units above zero.' });
      return;
    }
    if (issueSerialTracked && issueSerials.length !== quantity) {
      setWriteError({
        code: null,
        message: `This product is serial-tracked: name exactly ${quantity} device serial${
          quantity === 1 ? '' : 's'
        }, one per unit.`,
      });
      return;
    }
    setBusy(true);
    try {
      await api.recordEmployeeStockMovement('issue', {
        employeeId: issueForm.employeeId,
        productId: issueForm.productId,
        quantity,
        reason: issueForm.reason.trim() || undefined,
        deviceSerials: issueSerials.length > 0 ? issueSerials : undefined,
      });
      setNotice(
        `Issued ${quantity} unit${quantity === 1 ? '' : 's'} to ${employeeLabel.get(issueForm.employeeId) || issueForm.employeeId}.`
      );
      setIssueForm((prev) => ({ ...prev, productId: '', quantity: '1', reason: '', serials: '' }));
      await load();
    } catch (err) {
      setWriteError(refusalOf(err));
    } finally {
      setBusy(false);
    }
  };

  const submitTransfer = async () => {
    setWriteError(null);
    setNotice('');
    if (!transferForm.fromEmployeeId || !transferForm.toEmployeeId || !transferForm.productId) {
      setWriteError({ code: null, message: 'Pick who is handing over, who receives, and which product moves.' });
      return;
    }
    if (transferForm.fromEmployeeId === transferForm.toEmployeeId) {
      setWriteError({ code: null, message: 'The holder and the receiver must be two different people.' });
      return;
    }
    if (!transferForm.reason.trim()) {
      setWriteError({ code: null, message: 'A transfer needs a reason — say why custody is moving.' });
      return;
    }
    const quantity = Number(transferForm.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setWriteError({ code: null, message: 'The quantity must be a whole number of units above zero.' });
      return;
    }
    setBusy(true);
    try {
      await api.transferEmployeeStock({
        fromEmployeeId: transferForm.fromEmployeeId,
        toEmployeeId: transferForm.toEmployeeId,
        productId: transferForm.productId,
        quantity,
        reason: transferForm.reason.trim(),
      });
      setNotice(
        `Transferred ${quantity} unit${quantity === 1 ? '' : 's'} from ${
          employeeLabel.get(transferForm.fromEmployeeId) || transferForm.fromEmployeeId
        } to ${employeeLabel.get(transferForm.toEmployeeId) || transferForm.toEmployeeId}.`
      );
      setTransferForm((prev) => ({ ...prev, productId: '', quantity: '1', reason: '' }));
      await load();
    } catch (err) {
      setWriteError(refusalOf(err));
    } finally {
      setBusy(false);
    }
  };

  if (!canView) {
    return (
      <section className="space-y-3">
        <h1 className="text-lg font-semibold text-slate-800 dark:text-slate-100">Equipment custody</h1>
        <div className={errorBox}>
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>Your role cannot read equipment custody. Ask an administrator for the employee stock view.</span>
        </div>
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-slate-800 dark:text-slate-100">Equipment custody</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Who holds what across this branch — every issued unit, and the record of it moving between people.
          </p>
        </div>
        <button type="button" className={ghostButton + " !h-8 !whitespace-nowrap !rounded-lg !px-2.5 !py-0 !text-xs ml-auto"} onClick={() => setReloadKey((key) => key + 1)} disabled={loading}>
          {loading ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
          Refresh
        </button>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        <div className={panelClass}>
          <p className={labelClass}>Holdings</p>
          <p className="mt-1 text-lg font-bold tabular-nums text-slate-800 dark:text-slate-100">{holdings.length}</p>
        </div>
        <div className={panelClass}>
          <p className={labelClass}>People holding equipment</p>
          <p className="mt-1 text-lg font-bold tabular-nums text-slate-800 dark:text-slate-100">{holders}</p>
        </div>
        <div className={panelClass}>
          <p className={labelClass}>Units in the field</p>
          <p className="mt-1 text-lg font-bold tabular-nums text-slate-800 dark:text-slate-100">{units}</p>
        </div>
      </div>

      {tieOut && tieOut.rows.length > 0 && (
        <div className={panelClass}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Custody tie-out</p>
            <p
              className={`text-[11px] font-semibold ${
                tieOut.totals.drift === 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
              }`}
            >
              {tieOut.totals.drift === 0
                ? 'The log rebuilds every holding: both books agree.'
                : `Drift of ${tieOut.totals.drift} unit(s) between the log and the holdings — investigate.`}
            </p>
          </div>
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[10px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-2 py-1 font-semibold">Holder</th>
                  <th className="px-2 py-1 font-semibold">Product</th>
                  <th className="px-2 py-1 text-right font-semibold">Issued</th>
                  <th className="px-2 py-1 text-right font-semibold">Transferred in</th>
                  <th className="px-2 py-1 text-right font-semibold">Returned</th>
                  <th className="px-2 py-1 text-right font-semibold">Consumed</th>
                  <th className="px-2 py-1 text-right font-semibold">Lost</th>
                  <th className="px-2 py-1 text-right font-semibold">Transferred out</th>
                  <th className="px-2 py-1 text-right font-semibold">Held</th>
                  <th className="px-2 py-1 text-right font-semibold">Branch on hand</th>
                  <th className="px-2 py-1 text-right font-semibold">Drift</th>
                </tr>
              </thead>
              <tbody>
                {tieOut.rows.map((row) => (
                  <tr
                    key={`${row.employeeId}-${row.productId}`}
                    className="border-t border-slate-100 dark:border-slate-800"
                  >
                    <td className="px-2 py-1.5 font-medium text-slate-800 dark:text-slate-100">{row.employeeName}</td>
                    <td className="px-2 py-1.5">{row.productName}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.issued}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.transferredIn}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.returned}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.consumed}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.lost}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.transferredOut}</td>
                    <td className="px-2 py-1.5 text-right font-semibold tabular-nums">{row.held}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums text-slate-500">{row.branchOnHand}</td>
                    <td
                      className={`px-2 py-1.5 text-right font-semibold tabular-nums ${
                        row.drift === 0 ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400'
                      }`}
                    >
                      {row.drift === 0 ? '—' : row.drift}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[10px] text-slate-400">
            Held = issued + transferred in − returned − consumed − lost − transferred out. Every person-directed
            document writes this one log, so a row that does not tie is a bug, not a rounding.
          </p>
        </div>
      )}

      {departments.length > 0 && (
        <div className={panelClass} data-testid="custody-departments">
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">By department</p>
          <p className="mt-0.5 text-[10px] text-slate-400">
            A read-only rollup. Custody is per person, so a department total never releases or blocks anyone.
          </p>
          <ul className="mt-2 space-y-1 text-xs">
            {departments.map((row) => (
              <li key={row.department} className="flex items-center justify-between gap-2">
                <span className="text-slate-700 dark:text-slate-200">{row.department}</span>
                <span className="tabular-nums text-slate-500">
                  {row.holders} holder{row.holders === 1 ? '' : 's'} · {row.units} unit
                  {row.units === 1 ? '' : 's'} · {row.products} product{row.products === 1 ? '' : 's'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {tieOut && (serialDrift.length > 0 || branchDrift.length > 0) && (
        <div
          className={`${panelClass} border-rose-200 dark:border-rose-500/40`}
          data-testid="custody-drift-detectors"
        >
          <p className="text-xs font-semibold uppercase tracking-wider text-rose-700 dark:text-rose-300">
            Drift detectors
          </p>
          {serialDrift.length > 0 && (
            <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
              {serialDrift.length} device{serialDrift.length === 1 ? '' : 's'} marked IN_CUSTODY with no holding:{' '}
              {serialDrift.map((row) => row.deviceSerial).join(', ')}
            </p>
          )}
          {branchDrift.length > 0 && (
            <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">
              {branchDrift.length} holding{branchDrift.length === 1 ? '' : 's'} in a branch the holder has left:{' '}
              {branchDrift.map((row) => `${row.employeeName} ${row.productName} × ${row.quantity}`).join(', ')}
            </p>
          )}
        </div>
      )}

      {notice && <div role="status" className={okBox}>{notice}</div>}
      {loadError && (
        <div role="alert" className={errorBox}>
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            {loadError.code ? <span className="mr-1 font-mono">[{loadError.code}]</span> : null}
            {loadError.message}
          </span>
        </div>
      )}
      {writeError && (
        <div role="alert" className={errorBox}>
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span>
            {writeError.code ? <span className="mr-1 font-mono">[{writeError.code}]</span> : null}
            {writeError.message}
            {writeError.code === 'CROSS_BRANCH_TRANSFER' && (
              <span className="mt-1 block font-normal">{CROSS_BRANCH_HINT}</span>
            )}
          </span>
        </div>
      )}

      <div className={panelClass}>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-400">Who holds what</p>
        {loading && holdings.length === 0 ? (
          <p className="flex items-center gap-2 text-xs text-slate-500">
            <Loader2 size={13} className="animate-spin" /> Loading custody…
          </p>
        ) : holdings.length === 0 ? (
          <p className="flex items-center gap-2 text-xs text-slate-500">
            <PackageSearch size={14} /> Nobody in this branch holds stock right now.
          </p>
        ) : (
          <div className="bg-white dark:bg-[#0f1218] overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="text-[10px] uppercase tracking-wider text-slate-400">
                <tr>
                  <th className="px-2 py-1 font-semibold">Holder</th>
                  <th className="px-2 py-1 font-semibold">Product</th>
                  <th className="px-2 py-1 font-semibold">Branch</th>
                  <th className="px-2 py-1 text-right font-semibold">Qty</th>
                  <th className="px-2 py-1 font-semibold">Last movement</th>
                  <th className="px-2 py-1" />
                </tr>
              </thead>
              <tbody>
                {holdings.map((row) => (
                  <tr
                    key={`${row.employee_id}-${row.product_id}`}
                    className="border-t border-slate-100 dark:border-slate-800"
                  >
                    <td className="px-2 py-1.5">
                      <span className="font-medium text-slate-800 dark:text-slate-100">{row.employee_name}</span>
                      {row.employee_code && (
                        <span className="ml-1 font-mono text-[10px] text-slate-400">{row.employee_code}</span>
                      )}
                    </td>
                    <td className="px-2 py-1.5">
                      {row.product_name}
                      {row.product_code && (
                        <span className="ml-1 font-mono text-[10px] text-slate-400">{row.product_code}</span>
                      )}
                      {row.device_serials && row.device_serials.length > 0 && (
                        <span className="mt-0.5 block font-mono text-[10px] text-slate-400">
                          {row.device_serials.join(', ')}
                        </span>
                      )}
                    </td>
                    <td className="px-2 py-1.5 text-slate-500">{row.branch_name || row.branch_id}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{row.quantity}</td>
                    <td className="px-2 py-1.5 text-slate-500">{stampOf(row.updated_at)}</td>
                    <td className="px-2 py-1.5 text-right">
                      {canMove && (
                        <button className="font-semibold text-sky-700" onClick={() => startTransfer(row)}>
                          Transfer
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <div className={panelClass}>
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <ArrowUpFromLine size={13} /> Issue stock to a person
          </p>
          {!canDeploy ? (
            <p className="text-xs text-slate-500">
              Issuing puts stock into a person's custody, so it needs the deploy grant; your role cannot do that.
            </p>
          ) : (
            <div className="space-y-2">
              <label className="block">
                <span className={labelClass}>To</span>
                <select
                  className={inputClass}
                  value={issueForm.employeeId}
                  onChange={(event) => setIssueForm((prev) => ({ ...prev, employeeId: event.target.value }))}
                >
                  <option value="">Select a person…</option>
                  {roster.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                      {person.employee_code ? ` (${person.employee_code})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className={labelClass}>Product</span>
                <select
                  className={inputClass}
                  value={issueForm.productId}
                  onChange={(event) => setIssueForm((prev) => ({ ...prev, productId: event.target.value }))}
                >
                  <option value="">Select a product…</option>
                  {productList.map((product) => (
                    <option key={String(product.id)} value={String(product.id)}>
                      {product.name}
                      {product.sku ? ` (${product.sku})` : ''}
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className={labelClass}>Quantity</span>
                  <input
                    className={inputClass}
                    inputMode="numeric"
                    value={issueForm.quantity}
                    onChange={(event) => setIssueForm((prev) => ({ ...prev, quantity: event.target.value }))}
                  />
                </label>
                <label className="block">
                  <span className={labelClass}>Reason (optional)</span>
                  <input
                    className={inputClass}
                    value={issueForm.reason}
                    placeholder="e.g. new install kit"
                    onChange={(event) => setIssueForm((prev) => ({ ...prev, reason: event.target.value }))}
                  />
                </label>
              </div>
              {issueSerialTracked && (
                <label className="block">
                  <span className={labelClass}>Device serial(s) — one per unit</span>
                  <input
                    className={inputClass}
                    value={issueForm.serials}
                    placeholder="ONT-000123, ONT-000124"
                    onChange={(event) => setIssueForm((prev) => ({ ...prev, serials: event.target.value }))}
                  />
                </label>
              )}
              <div className="flex justify-end">
                <button className={primaryButton} onClick={() => void submitIssue()} disabled={busy}>
                  {busy ? <Loader2 size={13} className="animate-spin" /> : <ArrowUpFromLine size={13} />}
                  Issue units
                </button>
              </div>
            </div>
          )}
        </div>

        <div className={panelClass}>
          <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <ArrowLeftRight size={13} /> Transfer custody
          </p>
          {!canMove ? (
            <p className="text-xs text-slate-500">Transfers move units between people; your role cannot do that.</p>
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className={labelClass}>From holder</span>
                  <select
                    className={inputClass}
                    value={transferForm.fromEmployeeId}
                    onChange={(event) => setTransferForm((prev) => ({ ...prev, fromEmployeeId: event.target.value }))}
                  >
                    <option value="">Select the holder…</option>
                    {holdings.map((row) => (
                      <option key={`${row.employee_id}-${row.product_id}`} value={row.employee_id}>
                        {row.employee_name} · {row.product_name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className={labelClass}>To receiver</span>
                  <select
                    className={inputClass}
                    value={transferForm.toEmployeeId}
                    onChange={(event) => setTransferForm((prev) => ({ ...prev, toEmployeeId: event.target.value }))}
                  >
                    <option value="">Select the receiver…</option>
                    {roster.map((person) => (
                      <option key={person.id} value={person.id}>
                        {person.name}
                        {person.employee_code ? ` (${person.employee_code})` : ''}
                        {person.branch_id !== session?.currentUser?.branchId ? ` · branch ${person.branch_id}` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="block">
                <span className={labelClass}>Product to move</span>
                <select
                  className={inputClass}
                  value={transferForm.productId}
                  onChange={(event) => setTransferForm((prev) => ({ ...prev, productId: event.target.value }))}
                >
                  <option value="">Select a product…</option>
                  {holdings.map((row) => (
                    <option key={`${row.employee_id}-${row.product_id}`} value={row.product_id}>
                      {row.product_name} · held by {row.employee_name} ({row.quantity})
                    </option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block">
                  <span className={labelClass}>Quantity</span>
                  <input
                    className={inputClass}
                    inputMode="numeric"
                    value={transferForm.quantity}
                    onChange={(event) => setTransferForm((prev) => ({ ...prev, quantity: event.target.value }))}
                  />
                </label>
                <label className="block">
                  <span className={labelClass}>Reason</span>
                  <input
                    className={inputClass}
                    value={transferForm.reason}
                    placeholder="Why custody moves"
                    onChange={(event) => setTransferForm((prev) => ({ ...prev, reason: event.target.value }))}
                  />
                </label>
              </div>
              <div className="flex justify-end">
                <button className={primaryButton} onClick={() => void submitTransfer()} disabled={busy}>
                  {busy ? <Loader2 size={13} className="animate-spin" /> : <ArrowLeftRight size={13} />}
                  Transfer units
                </button>
              </div>
              <p className="text-[10px] text-slate-400">
                A transfer stays inside one branch. Handing units to someone in another branch is a return to the
                source branch followed by an issue from the receiving one.
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

export default EquipmentCustody;
