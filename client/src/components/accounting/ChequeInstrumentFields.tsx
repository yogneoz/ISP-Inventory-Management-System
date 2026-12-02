/**
 * ChequeInstrumentFields — the exact cheque-entry panel of the Cheque
 * Register's "Add cheque" dialog, extracted so a sale or a vendor bill captures
 * the same details instead of three loose fields (number/date/bank).
 *
 * The register keeps its own copy of this markup because it also owns the
 * lifecycle controls (status / cleared-on) around it; the field order, labels,
 * placeholders and classes here are identical to that dialog, so an operator
 * moving between the register and an invoice sees the same form.
 *
 * Sales only receive a customer cheque and a purchase only issues one, so the
 * direction is shown (as the dialog shows it) but locked: an "issued" cheque on
 * a sale would post against AP and corrupt the settlement.
 */
import React from 'react';
import { DateField, type DateMode } from '../DateField';

export type ChequeDirection = 'ISSUED' | 'RECEIVED';

export interface ChequeInstrumentDraft {
  chequeNo: string;
  chequeDateAD: string;
  direction: ChequeDirection;
  party: string;
  bankName: string;
  amount: string;
  memo: string;
}

export function emptyChequeDraft(direction: ChequeDirection): ChequeInstrumentDraft {
  return {
    chequeNo: '',
    chequeDateAD: '',
    direction,
    party: '',
    bankName: '',
    amount: '',
    memo: '',
  };
}

const labelClass = 'text-[11px] font-semibold text-slate-500 dark:text-slate-400';
const fieldClass =
  'mt-1 h-9 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-800 dark:border-slate-600 dark:bg-slate-900 dark:text-white disabled:opacity-60';

interface ChequeInstrumentFieldsProps {
  value: ChequeInstrumentDraft;
  onChange: (patch: Partial<ChequeInstrumentDraft>) => void;
  /** The branch the document posts to; shown read-only, as in the register. */
  branchName?: string;
  /** Sales receive / purchases issue: display the direction without offering it. */
  directionLocked?: boolean;
  /** The header calendar: the date picker must follow it, never a raw AD input. */
  dateMode?: DateMode;
  /** e.g. "Invoice total NPR 12,500.00" — the amount the cheque may settle. */
  amountHint?: string;
  disabled?: boolean;
}

export const ChequeInstrumentFields: React.FC<ChequeInstrumentFieldsProps> = ({
  value,
  onChange,
  branchName,
  directionLocked = false,
  dateMode = 'AD',
  amountHint,
  disabled = false,
}) => (
  <div className="space-y-3">
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label className={labelClass}>Cheque no. *</label>
        <input
          value={value.chequeNo}
          disabled={disabled}
          onChange={(event) => onChange({ chequeNo: event.target.value })}
          placeholder="012345"
          className={`${fieldClass} font-mono`}
        />
      </div>
      <div>
        <label className={labelClass}>Cheque date *</label>
        <DateField
          value={value.chequeDateAD}
          onChange={(ad) => onChange({ chequeDateAD: ad })}
          mode={dateMode}
          ariaLabel="Cheque date"
          compact
          disabled={disabled}
        />
      </div>
    </div>

    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label className={labelClass}>Direction</label>
        <select
          value={value.direction}
          disabled={disabled || directionLocked}
          onChange={(event) => onChange({ direction: event.target.value as ChequeDirection })}
          className={fieldClass}
          title={directionLocked ? 'A sale receives a cheque; a vendor bill issues one.' : undefined}
        >
          <option value="ISSUED">Issued</option>
          <option value="RECEIVED">Received</option>
        </select>
      </div>
      <div>
        <label className={labelClass}>Branch *</label>
        <input
          value={branchName || ''}
          readOnly
          disabled
          placeholder="The document's branch"
          className={fieldClass}
          title="The cheque is filed under the branch the document posts to."
        />
      </div>
    </div>

    <div>
      <label className={labelClass}>Payee / drawer *</label>
      <input
        value={value.party}
        disabled={disabled}
        onChange={(event) => onChange({ party: event.target.value })}
        placeholder="Who the cheque is written to, or who wrote it"
        className={fieldClass}
      />
    </div>

    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div>
        <label className={labelClass}>Bank</label>
        <input
          value={value.bankName}
          disabled={disabled}
          onChange={(event) => onChange({ bankName: event.target.value })}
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
          value={value.amount}
          disabled={disabled}
          onChange={(event) => onChange({ amount: event.target.value })}
          placeholder="0.00"
          className={`${fieldClass} font-mono`}
        />
      </div>
    </div>

    <div>
      <label className={labelClass}>Notes</label>
      <input
        value={value.memo}
        disabled={disabled}
        onChange={(event) => onChange({ memo: event.target.value })}
        placeholder="Optional"
        className={fieldClass}
      />
    </div>

    {amountHint ? (
      <p className="text-[11px] text-slate-500 dark:text-slate-400">{amountHint}</p>
    ) : null}
  </div>
);
