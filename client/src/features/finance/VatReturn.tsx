/**
 * Monthly VAT return.
 *
 * The screen is a read of `/api/accounting/vat-return`, plus the two filing
 * actions. It never computes a total: every figure, including the ledger
 * difference, arrives from the server, so what an operator files is exactly
 * what the server stored.
 *
 * A filed month shows the snapshot it filed and keeps the current documents
 * beside it. If the period is reopened and a document changes, the two no
 * longer agree and that is visible instead of silently overwritten.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { DocumentLetterhead } from '../../components/common/DocumentLetterhead';
import { useBootstrapData } from '../../contexts/AppProviders';
import {
  fetchTscRegister,
  fetchVatReturn,
  fileVatReturn,
  unfileVatReturn,
  type TscRegisterPayload,
  type VatReturnPayload,
} from '../../services/api/accounting';
import { BsPeriodPicker } from '../../components/common/BsPeriodPicker';
import { DateField } from '../../components/DateField';
import { PeriodRangeField } from '../../components/common/PeriodRangeField';
import { useRegisterPeriodFilter } from '../../hooks/useRegisterPeriodFilter';
import { periodSelectionParams } from '../../utils/periodSelection';
import { exportToCSV } from '../../utils/exportUtils';
import { formatNPR } from '../../utils/nprFormat';
import { invalidateReportCache } from '../../utils/reportCache';
import { isOperationAllowed } from '../../utils/permissions';

interface VatReturnProps {
  currentUser?: { role?: string } | null;
  /** The header's BS/AD choice for the typed range and its date fields. */
  dateMode?: 'BS' | 'AD';
}

const KIND_LABEL: Record<string, string> = {
  SALES_INVOICE: 'Sales invoice',
  SALES_RETURN: 'Sales return',
  PURCHASE_INVOICE: 'Purchase invoice',
  PURCHASE_RETURN: 'Purchase return',
};

const BUCKET_LABEL: Record<string, string> = {
  STANDARD: 'Standard',
  NON_TAXABLE: 'Non-taxable',
};

/**
 * The label the return shows for the period it read. The server names the
 * window (a BS month/quarter/fiscal year, or an AD range); the filing month is
 * named only when the window is exactly one accounting month.
 */
function windowLabel(payload: VatReturnPayload | null): string {
  if (!payload) return 'No period';
  return payload.period.key || payload.window?.label || `${payload.period.startDateAD} → ${payload.period.endDateAD}`;
}

function signedDiff(value: number): string {
  if (value === 0) return '0.00';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
}

export const VatReturn: React.FC<VatReturnProps> = ({ currentUser, dateMode = 'AD' }) => {
  const { companyProfile } = useBootstrapData();
  /**
   * The ONE period this return reads, from the same controller every register
   * uses: the header fiscal year opens it, the shared BS selector replaces that
   * window with one canonical month/quarter/fiscal year, and a typed range
   * clears the preset. Nothing is read until both bounds exist.
   */
  const period = useRegisterPeriodFilter();
  const windowParams = period.selection
    ? periodSelectionParams(period.selection)
    : { from: period.from || undefined, to: period.to || undefined };
  const hasPeriod = Boolean(period.selection || (period.from && period.to));
  const [payload, setPayload] = useState<VatReturnPayload | null>(null);
  // Read-only TSC summary for the same month. It reads `tsc_amount`, a column
  // the VAT return never touches, so the two panels cannot double-count.
  const [tsc, setTsc] = useState<TscRegisterPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [acknowledgementNo, setAcknowledgementNo] = useState('');
  const [filedOnAD, setFiledOnAD] = useState('');
  const [note, setNote] = useState('');
  const [unfileReason, setUnfileReason] = useState('');

  const canFile = isOperationAllowed('gl-close', currentUser?.role);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchVatReturn(windowParams);
      setPayload(next);
      // The TSC register is grouped by BS month inside the SAME resolved window.
      // It is optional to the return: a failure there must not hide it.
      setTsc(
        await fetchTscRegister({ fromAD: next.period.startDateAD, toAD: next.period.endDateAD }).catch(
          () => null
        )
      );
    } catch (err: any) {
      setPayload(null);
      setTsc(null);
      setError(err?.message || 'The VAT return could not be loaded.');
    } finally {
      setLoading(false);
    }
    // `windowParams` is rebuilt each render; its fields are the applied period.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [period.selection, period.from, period.to]);

  useEffect(() => {
    if (period.scopePending || !hasPeriod) {
      // Nothing is read until the return has a period: the header year answers
      // both bounds in the same render, and a preset is its own window.
      setLoading(false);
      return;
    }
    void load();
  }, [load, period.scopePending, hasPeriod]);

  const filingKey = payload?.period.key ?? null;

  const onFile = async () => {
    if (!payload || !filingKey) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const filed = await fileVatReturn(filingKey, {
        acknowledgementNo: acknowledgementNo.trim() || undefined,
        filedOnAD: filedOnAD || undefined,
        note: note.trim() || undefined,
      });
      setPayload(filed);
      setNotice(`Filed ${filingKey}. The month cannot change while it stays filed.`);
      setNote('');
      setFiledOnAD('');
    } catch (err: any) {
      setError(err?.message || 'The return could not be filed.');
    } finally {
      setBusy(false);
    }
  };

  const onUnfile = async () => {
    if (!filingKey) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await unfileVatReturn(filingKey, unfileReason.trim());
      setUnfileReason('');
      setNotice(`Unfiled ${filingKey}. The period stays closed; correct the documents and file again.`);
      await load();
    } catch (err: any) {
      setError(err?.message || 'The return could not be unfiled.');
    } finally {
      setBusy(false);
    }
  };

  const onExport = () => {
    if (!payload) return;
    const rows = payload.annex.rows.map((row) => ({
      Kind: KIND_LABEL[row.kind] || row.kind,
      Document: row.docNumber,
      DateAD: row.docDateAD,
      DateBS: row.docDateBS || '',
      Party: row.partyName,
      PAN: row.partyPan,
      Bucket: BUCKET_LABEL[row.rateBucket] || row.rateBucket,
      Taxable: row.taxable * row.sign,
      VAT: row.vat * row.sign,
      NonTaxable: row.nonTaxable * row.sign,
      Total: row.total * row.sign,
    }));
    exportToCSV(
      `IRD_VAT_Return_${payload.period.key || payload.period.startDateAD}`,
      rows,
      [
        { key: 'Kind', label: 'Document Type' },
        { key: 'Document', label: 'Tax Document #' },
        { key: 'DateAD', label: 'Date (AD)' },
        { key: 'DateBS', label: 'Date (BS)' },
        { key: 'Party', label: 'Party Name' },
        { key: 'PAN', label: 'PAN / VAT #' },
        { key: 'Bucket', label: 'VAT Treatment' },
        { key: 'Taxable', label: 'Taxable Amount' },
        { key: 'VAT', label: 'VAT Amount' },
        { key: 'NonTaxable', label: 'Non-Taxable Amount' },
        { key: 'Total', label: 'Document Total' },
      ],
      companyProfile
    );
  };

  const totals = payload?.totals;
  const recon = payload?.reconciliation;
  const filing = payload?.filing;
  const filed = payload?.filed;

  return (
    <div className="printable-document space-y-6">
      <DocumentLetterhead
        companyProfile={companyProfile}
        title="Value Added Tax (VAT) Return"
        subtitle={
          payload
            ? `${windowLabel(payload)} · ${payload.period.startDateAD} → ${payload.period.endDateAD}`
            : 'One resolved period'
        }
      />

      <div className="print:hidden flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-800 dark:text-slate-100">VAT Return</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Output VAT minus input VAT for one resolved period, tied to accounts 5210 and 2210. Filing
            needs one accounting month closed and records exactly the figures shown here.
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <PeriodRangeField
            mode={dateMode}
            label="Document date"
            startAriaLabel="VAT return date from"
            endAriaLabel="VAT return date to"
            requireEnd
            from={period.draft.from}
            to={period.draft.to}
            onChange={(next) => {
              period.setFrom(next.from);
              period.setTo(next.to);
            }}
            onApply={period.applyPeriod}
            pending={period.pending}
          />
          <BsPeriodPicker
            enabled={period.dualDateEnabled}
            months={period.bsMonths}
            fiscalYear={period.bsFiscalYear}
            selection={period.pickerSelection}
            onSelect={period.selectBsPeriod}
          />
          <button
            type="button"
            className="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-[#0f1218] dark:text-slate-200 dark:hover:bg-slate-800"
            onClick={() => {
              invalidateReportCache();
              void load();
            }}
            disabled={loading || period.scopePending || !hasPeriod}
          >
            {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button
            type="button"
            className="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-[#0f1218] dark:text-slate-200 dark:hover:bg-slate-800"
            onClick={onExport}
            disabled={!payload}
          >
            Export CSV
          </button>
          <button
            type="button"
            className="inline-flex h-8 items-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-[#0f1218] dark:text-slate-200 dark:hover:bg-slate-800"
            onClick={() => window.print()}
          >
            Print
          </button>
        </div>
      </div>

      {error && (
        <p className="rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-950 dark:text-red-200">
          {error}
        </p>
      )}
      {notice && (
        <p className="rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
          {notice}
        </p>
      )}

      {payload && (
        <>
          {filed && filed.status === 'FILED' && (
            <div className="rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100">
              <p className="font-medium">
                Filed {filed.returnNumber} on {filed.filedOnAD || '—'}
                {filed.filedBy ? ` by ${filed.filedBy}` : ''}
                {filed.acknowledgementNo ? ` · IRD ack ${filed.acknowledgementNo}` : ''}
              </p>
              <p className="text-xs">
                Filed figures: output {formatNPR(filed.outputVat)} · input {formatNPR(filed.inputVat)} ·
                payable {formatNPR(filed.netPayable)} · credit c/f {formatNPR(filed.creditCarriedForward)}.
              </p>
              {(filed.outputVat !== payload.totals.outputVat || filed.inputVat !== payload.totals.inputVat) && (
                <p className="mt-1 text-xs font-medium text-amber-800 dark:text-amber-200">
                  The documents have moved since filing (now output {formatNPR(payload.totals.outputVat)} ·
                  input {formatNPR(payload.totals.inputVat)}). The filed figures above are what was filed.
                </p>
              )}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              { label: 'Output VAT (5210)', value: totals?.outputVat ?? 0 },
              { label: 'Input VAT (2210)', value: totals?.inputVat ?? 0 },
              { label: 'Credit brought forward', value: totals?.creditBroughtForward ?? 0 },
              {
                label: (totals?.netPayable ?? 0) > 0 ? 'Net payable' : 'Credit carried forward',
                value: (totals?.netPayable ?? 0) > 0 ? totals!.netPayable : totals?.creditCarriedForward ?? 0,
              },
            ].map((card) => (
              <div
                key={card.label}
                className="rounded border border-slate-200 bg-white px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
              >
                <p className="text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">{card.label}</p>
                <p className="text-lg font-semibold text-slate-800 dark:text-slate-100">{formatNPR(card.value)}</p>
              </div>
            ))}
          </div>

          <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Ledger tie-out</h3>
              <span
                className={
                  recon?.tiedOut
                    ? 'rounded bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:bg-emerald-900 dark:text-emerald-100'
                    : 'rounded bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 dark:bg-red-900 dark:text-red-100'
                }
              >
                {recon?.tiedOut ? 'Documents agree with the ledger' : 'Difference — investigate before filing'}
              </span>
            </div>
            <table className="mt-2 w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">
                  <th className="py-1">Side</th>
                  <th className="py-1 text-right">From documents</th>
                  <th className="py-1 text-right">From ledger</th>
                  <th className="py-1 text-right">Difference</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1">Output VAT ({recon?.glAccounts.output || '5210'})</td>
                  <td className="py-1 text-right">{formatNPR(recon?.documentOutput ?? 0)}</td>
                  <td className="py-1 text-right">{formatNPR(recon?.glOutput ?? 0)}</td>
                  <td className="py-1 text-right">{signedDiff(recon?.outputDifference ?? 0)}</td>
                </tr>
                <tr className="border-t border-slate-100 dark:border-slate-800">
                  <td className="py-1">Input VAT ({recon?.glAccounts.input || '2210'})</td>
                  <td className="py-1 text-right">{formatNPR(recon?.documentInput ?? 0)}</td>
                  <td className="py-1 text-right">{formatNPR(recon?.glInput ?? 0)}</td>
                  <td className="py-1 text-right">{signedDiff(recon?.inputDifference ?? 0)}</td>
                </tr>
              </tbody>
            </table>
            {!recon?.tiedOut && (
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                A difference is expected when an invoice was cancelled in a later month: the ledger keeps the
                original journal, the document list no longer counts it. Correct the month with a credit note
                rather than netting the difference away.
              </p>
            )}
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Sales</h3>
              <table className="mt-2 w-full text-sm">
                <tbody>
                  {[
                    ['Standard-rated', totals?.taxableSales ?? 0],
                    ['Exempt / non-taxable', totals?.exemptSales ?? 0],
                  ].map(([label, value]) => (
                    <tr key={String(label)} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-1">{label}</td>
                      <td className="py-1 text-right">{formatNPR(Number(value))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Purchases</h3>
              <table className="mt-2 w-full text-sm">
                <tbody>
                  {[
                    ['Standard-rated', totals?.taxablePurchases ?? 0],
                    ['Exempt / non-taxable', totals?.exemptPurchases ?? 0],
                  ].map(([label, value]) => (
                    <tr key={String(label)} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-1">{label}</td>
                      <td className="py-1 text-right">{formatNPR(Number(value))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {payload.branches.length > 1 && (
            <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">By branch</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Informational: a VAT registration is one PAN, so the return itself is company-wide.
              </p>
              <table className="mt-2 w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    <th className="py-1">Branch</th>
                    <th className="py-1 text-right">Output</th>
                    <th className="py-1 text-right">Input</th>
                    <th className="py-1 text-right">Net</th>
                  </tr>
                </thead>
                <tbody>
                  {payload.branches.map((branch) => (
                    <tr key={branch.branchId} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-1">{branch.branchId}</td>
                      <td className="py-1 text-right">{formatNPR(branch.outputVat)}</td>
                      <td className="py-1 text-right">{formatNPR(branch.inputVat)}</td>
                      <td className="py-1 text-right">{formatNPR(branch.netPayable)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {tsc && (
            <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                  Telecommunication Service Charge (TSC) register
                </h3>
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  Read-only · remit by the 25th of the following BS month
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                TSC is 10% on end-user telecom service and has no input credit, so it is never part of
                the VAT figure above. Revenue is split into telecom service and equipment/other for NTA
                reporting.
              </p>
              <table className="mt-2 w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    <th className="py-1">BS month</th>
                    <th className="py-1 text-right">Documents</th>
                    <th className="py-1 text-right">Telecom revenue</th>
                    <th className="py-1 text-right">Equipment / other</th>
                    <th className="py-1 text-right">TSC (10%)</th>
                    <th className="py-1 text-right">VAT (not TSC)</th>
                    <th className="py-1">Filing due</th>
                  </tr>
                </thead>
                <tbody>
                  {tsc.rows.length === 0 && (
                    <tr>
                      <td colSpan={7} className="py-3 text-center text-slate-500 dark:text-slate-400">
                        No document in this period carried TSC.
                      </td>
                    </tr>
                  )}
                  {tsc.rows.map((row) => (
                    <tr key={row.bsMonth} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-1 font-mono">{row.bsMonth}</td>
                      <td className="py-1 text-right">{row.documents}</td>
                      <td className="py-1 text-right">{formatNPR(row.telecomRevenue)}</td>
                      <td className="py-1 text-right">{formatNPR(row.equipmentRevenue)}</td>
                      <td className="py-1 text-right">{formatNPR(row.tsc)}</td>
                      <td className="py-1 text-right">{formatNPR(row.vat)}</td>
                      <td className="py-1 font-mono">{row.filingDueBS}</td>
                    </tr>
                  ))}
                  {tsc.rows.length > 0 && (
                    <tr className="border-t font-semibold border-slate-300 dark:border-slate-700">
                      <td className="py-1">Total</td>
                      <td className="py-1 text-right">{tsc.totals.documents}</td>
                      <td className="py-1 text-right">{formatNPR(tsc.totals.telecomRevenue)}</td>
                      <td className="py-1 text-right">{formatNPR(tsc.totals.equipmentRevenue)}</td>
                      <td className="py-1 text-right">{formatNPR(tsc.totals.tsc)}</td>
                      <td className="py-1 text-right">{formatNPR(tsc.totals.vat)}</td>
                      <td className="py-1" />
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                Documents in {windowLabel(payload)} ({payload.annex.rows.length})
              </h3>
              {payload.annex.missingPan > 0 && (
                <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-900 dark:bg-amber-900 dark:text-amber-100">
                  {payload.annex.missingPan} purchase document(s) without a supplier PAN
                </span>
              )}
            </div>
            <div className="mt-2 max-h-[28rem] overflow-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-white dark:bg-slate-900">
                  <tr className="text-left uppercase tracking-wide text-slate-500 dark:text-slate-400">
                    <th className="py-1 pr-2">Type</th>
                    <th className="py-1 pr-2">Document</th>
                    <th className="py-1 pr-2">Date</th>
                    <th className="py-1 pr-2">Party</th>
                    <th className="py-1 pr-2">PAN</th>
                    <th className="py-1 pr-2">Treatment</th>
                    <th className="py-1 pr-2 text-right">Taxable</th>
                    <th className="py-1 pr-2 text-right">VAT</th>
                    <th className="py-1 text-right">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {payload.annex.rows.length === 0 && (
                    <tr>
                      <td colSpan={9} className="py-4 text-center text-slate-500 dark:text-slate-400">
                        No VAT documents in this month.
                      </td>
                    </tr>
                  )}
                  {payload.annex.rows.map((row) => (
                    <tr key={`${row.kind}-${row.docNumber}`} className="border-t border-slate-100 dark:border-slate-800">
                      <td className="py-1 pr-2">{KIND_LABEL[row.kind] || row.kind}</td>
                      <td className="py-1 pr-2 font-mono">{row.docNumber}</td>
                      <td className="py-1 pr-2">{row.docDateAD}{row.docDateBS ? ` / ${row.docDateBS}` : ''}</td>
                      <td className="py-1 pr-2">{row.partyName}</td>
                      <td className="py-1 pr-2 font-mono">{row.partyPan || '—'}</td>
                      <td className="py-1 pr-2">{BUCKET_LABEL[row.rateBucket] || row.rateBucket}</td>
                      <td className="py-1 pr-2 text-right">{(row.taxable * row.sign).toFixed(2)}</td>
                      <td className="py-1 pr-2 text-right">{(row.vat * row.sign).toFixed(2)}</td>
                      <td className="py-1 text-right">{(row.total * row.sign).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded border border-slate-200 bg-white p-3 dark:border-slate-700 dark:bg-slate-900">
            <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-200">Filing</h3>
            {!filed && (
              <>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {canFile
                    ? 'Filing stores these figures against the month. It needs the month closed and can be undone only with a reason.'
                    : 'Filing needs the Close periods (gl-close) permission.'}
                </p>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <div>
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400" htmlFor="vat-filed-on">
                      Filing date (AD)
                    </label>
                    <DateField
                      id="vat-filed-on"
                      value={filedOnAD}
                      onChange={setFiledOnAD}
                      mode={dateMode}
                      ariaLabel="VAT filing date"
                      compact
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400" htmlFor="vat-ack">
                      IRD acknowledgement
                    </label>
                    <input
                      id="vat-ack"
                      className="rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-600 dark:bg-slate-800"
                      value={acknowledgementNo}
                      onChange={(event) => setAcknowledgementNo(event.target.value)}
                      placeholder="Optional"
                    />
                  </div>
                  <div className="min-w-[16rem] flex-1">
                    <label className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400" htmlFor="vat-note">
                      Note (required when a supplier PAN is missing)
                    </label>
                    <input
                      id="vat-note"
                      className="w-full rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-600 dark:bg-slate-800"
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="rounded bg-emerald-600 px-3 py-1 text-sm font-medium text-white disabled:opacity-50"
                    onClick={() => void onFile()}
                    disabled={busy || !canFile || !filing?.allowed}
                    title={filing?.allowed ? 'File this month' : filing?.reason || ''}
                  >
                    File return
                  </button>
                </div>
                {!filing?.allowed && filing?.reason && (
                  <p className="mt-2 text-xs text-amber-800 dark:text-amber-200">{filing.reason}</p>
                )}
              </>
            )}
            {filed && (
              <div className="mt-2 flex flex-wrap items-end gap-2">
                <div className="min-w-[16rem] flex-1">
                  <label className="block text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400" htmlFor="vat-unfile">
                    Reason to unfile
                  </label>
                  <input
                    id="vat-unfile"
                    className="w-full rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-600 dark:bg-slate-800"
                    value={unfileReason}
                    onChange={(event) => setUnfileReason(event.target.value)}
                  />
                </div>
                <button
                  type="button"
                  className="rounded border border-red-400 px-3 py-1 text-sm font-medium text-red-700 disabled:opacity-50 dark:text-red-300"
                  onClick={() => void onUnfile()}
                  disabled={busy || !canFile || unfileReason.trim().length === 0}
                >
                  Unfile
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
