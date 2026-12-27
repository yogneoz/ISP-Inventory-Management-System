/**
 * Party reconciliation — compare our posted party ledger with the statement the
 * party sent, line by line, then lock the working paper.
 *
 * The session snapshots its lines when it starts, so a posting made afterwards
 * cannot silently change what was compared. The screen never edits the ledger;
 * a match is only a statement that the party agrees with an existing entry.
 */
import React, { useEffect, useState } from 'react';
import { Lock, Printer, RefreshCw, Users } from 'lucide-react';
import {
  createPartyReconciliation,
  getPartyReconciliation,
  listPartyReconciliations,
  lockPartyReconciliation,
  setPartyReconciliationLine,
  type PartyReconciliationDetail,
  type PartyReconciliationSession,
  type PartyReconciliationType,
} from '../../services/api/partyReconciliation';
import {
  AccountingRegisterShell,
  RegisterEmpty,
  useAccountingScope,
} from '../../components/accounting/AccountingRegisterShell';
import type { AccountingScreenProps } from '../../components/accounting/AccountingRegisterShell';
import { useActivationKey, useTabActive } from '../../components/common/KeepMounted';
import { useBootstrapData } from '../../contexts/AppProviders';
import { useAccountingCalendarScope } from '../../hooks/useAccountingCalendarScope';
import { formatNPR } from '../../utils/nprFormat';
import { invalidateReportCache } from '../../utils/reportCache';
import { isOperationAllowed } from '../../utils/permissions';
import { inputClass, labelClass, btnPrimary } from '../../components/common/styleConstants';

export const PartyReconciliationRegister: React.FC<AccountingScreenProps> = ({
  dateMode,
  currentUser,
  fiscalYearStartAD,
}) => {
  const { branches, suppliers } = useBootstrapData();
  // The tenant's seeded months are what the period presets offer, so this screen
  // carries the same calendar scope as every other accounting register.
  const calendarScope = useAccountingCalendarScope();
  const scope = useAccountingScope(branches, currentUser, {
    defaultFrom: fiscalYearStartAD,
    tab: 'party-reconciliation',
    ...calendarScope,
  });
  // Reconciliation writes are ledger-posting work: gl-view alone is read-only.
  const canWrite = isOperationAllowed('gl-post', currentUser?.role);
  const [partyType, setPartyType] = useState<PartyReconciliationType>('CUSTOMER');
  const [partyId, setPartyId] = useState('');
  const [partyName, setPartyName] = useState('');
  const [statementBalance, setStatementBalance] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<PartyReconciliationSession[]>([]);
  const [selected, setSelected] = useState<PartyReconciliationDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const activationKey = useActivationKey('party-reconciliation');
  const isVisible = useTabActive('party-reconciliation') && scope.allowed;

  // The list itself is branch-scoped, but `scope.rangeQuery` is in its
  // dependencies on purpose: a period change is a scope change, so the panel
  // reloads with the session the operator can start for the new window.
  useEffect(() => {
    if (!isVisible) return;
    let live = true;
    setLoading(true);
    setError('');
    void listPartyReconciliations({ branchId: scope.branchId })
      .then((next) => {
        if (!live) return;
        setRows(next);
        if (selected && !next.some((row) => row.id === selected.session.id)) setSelected(null);
      })
      .catch((err: any) => {
        if (!live) return;
        setError(err?.message || 'Failed to load the reconciliation sessions.');
        setRows([]);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVisible, scope.branchId, scope.rangeQuery, activationKey, reloadKey]);

  const openSession = (id: string) => {
    setError('');
    void getPartyReconciliation(id)
      .then((next) => setSelected(next))
      .catch((err: any) => setError(err?.message || 'Failed to open the reconciliation.'));
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!partyId.trim()) {
      setError('Enter the party id the ledger is kept under.');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      // The applied window travels whole: a BS month, quarter or fiscal year as
      // its canonical selector, a plain AD range as `from`/`to`. The server
      // resolves it and snapshots exactly those days, so the working paper the
      // operator starts is the period on screen.
      const created = await createPartyReconciliation({
        partyType,
        partyId: partyId.trim(),
        partyName: partyName.trim() || undefined,
        ...scope.rangeQuery,
        statementClosingBalance: statementBalance === '' ? null : Number(statementBalance),
        notes: notes.trim() || undefined,
        branchId: scope.branchId,
      });
      setSelected(created);
      setPartyId('');
      setPartyName('');
      setStatementBalance('');
      setNotes('');
      setNotice('Reconciliation started from the posted ledger lines.');
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Failed to start the reconciliation.');
    } finally {
      setSaving(false);
    }
  };

  const toggleMatch = async (lineId: string, matched: boolean) => {
    if (!selected) return;
    setSaving(true);
    setError('');
    try {
      const next = await setPartyReconciliationLine(selected.session.id, lineId, matched);
      setSelected(next);
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Failed to update the match.');
    } finally {
      setSaving(false);
    }
  };

  const handleLock = async () => {
    if (!selected) return;
    setSaving(true);
    setError('');
    try {
      const next = await lockPartyReconciliation(selected.session.id);
      setSelected(next);
      setNotice('Reconciliation locked.');
      setReloadKey((key) => key + 1);
    } catch (err: any) {
      setError(err?.message || 'Failed to lock the reconciliation.');
    } finally {
      setSaving(false);
    }
  };

  const supplierOptions = (suppliers || []).map((supplier: any) => ({
    id: String(supplier.id),
    name: String(supplier.name || supplier.id),
  }));

  return (
    <AccountingRegisterShell
      title="Party Reconciliation"
      description="Compare the posted party ledger with the balance the party's statement claims, line by line, then lock the working paper."
      icon={<Users className="h-5 w-5 text-indigo-500" />}
      registerName="party reconciliation"
      scope={scope}
      dateMode={dateMode}
      printable
      loading={loading}
      error={error}
      onRefresh={() => setReloadKey((key) => key + 1)}
      onRetry={() => setReloadKey((key) => key + 1)}
      headerActions={
        <button
          type="button"
          onClick={() => window.print()}
          className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-200 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <Printer className="h-3.5 w-3.5 text-slate-400" />
          Print
        </button>
      }
    >
      {!canWrite ? (
        <p className="print:hidden rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 dark:border-amber-500/30 dark:bg-amber-950/30 dark:text-amber-300">
          Read-only: starting, matching or locking a reconciliation needs the Post journals (gl-post) permission.
        </p>
      ) : (
      <form
        onSubmit={handleCreate}
        className="print:hidden space-y-2 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900/40"
      >
        <div className="grid gap-2 md:grid-cols-5">
          <label className={labelClass}>
            Party type
            <select
              aria-label="Party type"
              value={partyType}
              onChange={(event) => setPartyType(event.target.value as PartyReconciliationType)}
              className={inputClass}
            >
              <option value="CUSTOMER">Customer</option>
              <option value="SUPPLIER">Supplier</option>
            </select>
          </label>
          <label className={labelClass}>
            Party id
            <input
              aria-label="Party id"
              list="party-reconciliation-suppliers"
              value={partyId}
              onChange={(event) => {
                setPartyId(event.target.value);
                if (partyType === 'SUPPLIER') {
                  const match = supplierOptions.find((entry) => entry.id === event.target.value);
                  if (match) setPartyName(match.name);
                }
              }}
              placeholder={partyType === 'CUSTOMER' ? 'e.g. CUS-KTM-01' : 'e.g. V-KTM-1'}
              className={inputClass}
            />
            {partyType === 'SUPPLIER' && (
              <datalist id="party-reconciliation-suppliers">
                {supplierOptions.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
              </datalist>
            )}
          </label>
          <label className={labelClass}>
            Party name
            <input
              aria-label="Party name"
              value={partyName}
              onChange={(event) => setPartyName(event.target.value)}
              placeholder="Optional label"
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Statement closing balance
            <input
              aria-label="Statement closing balance"
              type="number"
              step="0.01"
              value={statementBalance}
              onChange={(event) => setStatementBalance(event.target.value)}
              placeholder="From the party's statement"
              className={inputClass}
            />
          </label>
          <label className={labelClass}>
            Notes
            <input
              aria-label="Reconciliation notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Optional"
              className={inputClass}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Period {scope.fromDate || 'inception'} → {scope.asOfDate}. The lines are snapshotted
            from posted subledger entries.
          </p>
          <button type="submit" disabled={saving} className={btnPrimary}>
            {saving ? 'Working…' : 'Start reconciliation'}
          </button>
        </div>
        {notice && <p className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">{notice}</p>}
      </form>
      )}

      <div className="grid gap-3 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
          <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
            <span>Sessions</span>
            <button
              type="button"
              onClick={() => {
                invalidateReportCache();
                setReloadKey((key) => key + 1);
              }}
              className="print:hidden text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              aria-label="Refresh sessions"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>
          {loading && rows.length === 0 ? (
            <p className="p-3 text-xs text-slate-500 dark:text-slate-400">Loading sessions…</p>
          ) : rows.length === 0 ? (
            <p className="p-3 text-xs text-slate-500 dark:text-slate-400">
              No reconciliation sessions for this branch yet.
            </p>
          ) : (
            <ul className="max-h-[26rem] divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
              {rows.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => openSession(row.id)}
                    className={`w-full px-2.5 py-2 text-left transition-colors hover:bg-slate-50 dark:hover:bg-slate-800/60 ${
                      selected?.session.id === row.id ? 'bg-indigo-50 dark:bg-indigo-950/30' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100">
                        {row.partyName}
                      </span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                          row.status === 'LOCKED'
                            ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300'
                            : 'bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300'
                        }`}
                      >
                        {row.status}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                      <span className="font-mono">
                        {row.from} → {row.to}
                      </span>
                      <span className="font-mono">
                        {row.matchedCount}/{row.lineCount}
                      </span>
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                      Ledger {formatNPR(row.ledgerBalance)}
                      {row.statementClosingBalance !== null && (
                        <> · Statement {formatNPR(row.statementClosingBalance)}</>
                      )}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {selected ? (
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/40">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 dark:border-slate-800 dark:bg-slate-900">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {selected.session.partyName}{' '}
                  <span className="font-mono text-[10px] text-slate-400">{selected.session.partyId}</span>
                </h3>
                <p className="text-[10px] text-slate-500 dark:text-slate-400">
                  {selected.session.partyType} · {selected.session.from} → {selected.session.to}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-slate-500 dark:text-slate-400">
                  Matched {selected.totals.matchedCount}/{selected.totals.lineCount}
                </span>
                {selected.session.status === 'OPEN' && !canWrite ? (
                  <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                    OPEN · read-only
                  </span>
                ) : selected.session.status === 'OPEN' ? (
                  <button
                    type="button"
                    onClick={handleLock}
                    disabled={saving}
                    className={`${btnPrimary} flex items-center gap-1.5`}
                  >
                    <Lock className="h-3.5 w-3.5" />
                    Lock
                  </button>
                ) : (
                  <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                    LOCKED by {selected.session.lockedBy || '—'}
                  </span>
                )}
              </div>
            </div>

            <div className="grid gap-2 border-b border-slate-200 px-3 py-2 text-xs sm:grid-cols-4 dark:border-slate-800">
              <div>
                <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Our ledger</div>
                <div className="font-mono font-semibold">{formatNPR(selected.totals.ledgerBalance)}</div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Statement</div>
                <div className="font-mono font-semibold">
                  {selected.totals.statementBalance === null
                    ? '—'
                    : formatNPR(selected.totals.statementBalance)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Difference</div>
                <div
                  className={`font-mono font-semibold ${
                    selected.totals.difference === null
                      ? ''
                      : selected.totals.difference === 0
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {selected.totals.difference === null ? '—' : formatNPR(selected.totals.difference)}
                </div>
              </div>
              <div>
                <div className="text-[10px] uppercase text-slate-500 dark:text-slate-400">Debit / Credit</div>
                <div className="whitespace-nowrap font-mono">
                  {formatNPR(selected.totals.debit)} / {formatNPR(selected.totals.credit)}
                </div>
              </div>
            </div>

            {selected.lines.length === 0 ? (
              <p className="p-3 text-xs text-slate-500 dark:text-slate-400">
                This party has no posted subledger entries in the period.
              </p>
            ) : (
              <div className="bg-white dark:bg-[#0f1218] max-h-[26rem] overflow-auto">
                <table className="print-table w-full text-xs">
                  <thead className="sticky top-0 bg-slate-100 text-[10px] uppercase tracking-wide text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    <tr>
                      <th className="px-2 py-1.5 text-left">Agree</th>
                      <th className="px-2 py-1.5 text-left">Date (AD)</th>
                      <th className="px-2 py-1.5 text-left">Date (BS)</th>
                      <th className="px-2 py-1.5 text-left">Reference</th>
                      <th className="px-2 py-1.5 text-left">Particulars</th>
                      <th className="px-2 py-1.5 text-right">Debit</th>
                      <th className="px-2 py-1.5 text-right">Credit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.lines.map((line) => (
                      <tr key={line.id} className="border-t border-slate-100 dark:border-slate-800">
                        <td className="px-2 py-1.5">
                          <input
                            type="checkbox"
                            aria-label={`Party agrees with ${line.reference || line.entryDateAD}`}
                            checked={line.matched}
                            disabled={selected.session.status === 'LOCKED' || saving || !canWrite}
                            onChange={(event) => void toggleMatch(line.id, event.target.checked)}
                            className="h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                          />
                        </td>
                        <td className="px-2 py-1.5 font-mono whitespace-nowrap">{line.entryDateAD}</td>
                        <td className="px-2 py-1.5 font-mono whitespace-nowrap">{line.entryDateBS}</td>
                        <td className="px-2 py-1.5 font-mono whitespace-nowrap">{line.reference || '—'}</td>
                        <td className="px-2 py-1.5">{line.particulars || '—'}</td>
                        <td className="px-2 py-1.5 text-right font-mono whitespace-nowrap">
                          {line.debit ? formatNPR(line.debit) : '—'}
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono whitespace-nowrap">
                          {line.credit ? formatNPR(line.credit) : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ) : (
          <RegisterEmpty message="Choose a session on the left, or start one above." />
        )}
      </div>
    </AccountingRegisterShell>
  );
};

export default PartyReconciliationRegister;
