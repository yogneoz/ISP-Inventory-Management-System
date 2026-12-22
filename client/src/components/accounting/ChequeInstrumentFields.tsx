/**
 * ChequeInstrumentFields — the one definition of the cheque-instrument form:
 * cheque number, date, direction, branch, payee/drawer, bank, amount and notes.
 *
 * The Cheque Register's "Add cheque" / "Edit cheque" dialog renders it, and the
 * sales and vendor-bill forms render it for the cheque they capture, so the
 * field order, labels, placeholders and classes live here once. Each caller
 * adds only what it owns: the register passes the branch chooser and its
 * status/clearance row through `extraFields`, and the invoice forms pass a
 * locked direction and the branch the document posts to.
 *
 * Sales only receive a customer cheque and a purchase only issues one, so
 * `directionLocked` shows the direction without offering it: an "issued" cheque
 * on a sale would post against AP and corrupt the settlement.
 */
import React from 'react';
import { DateField, type DateMode } from '../DateField';
import { CustomerPicker } from '../common/CustomerPicker';
import type { CustomerRecord } from '../../types';

export type ChequeDirection = 'ISSUED' | 'RECEIVED';

export interface ChequeInstrumentDraft {
  chequeNo: string;
  chequeDateAD: string;
  direction: ChequeDirection;
  party: string;
  partyId?: string;
  bankName: string;
  amount: string;
  memo: string;
}

export interface ChequePartyOption {
  id: string;
  name: string;
}

export interface ChequeBranchOption {
  id: string;
  name: string;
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
  /** The branch the document posts to; shown read-only when no options are given. */
  branchName?: string;
  /** The register files a standalone instrument, so it chooses the branch. */
  branchOptions?: ChequeBranchOption[];
  branchId?: string;
  onBranchChange?: (branchId: string) => void;
  /** A filed cheque stays in its branch: the chooser is shown but not editable. */
  branchLocked?: boolean;
  /** Sales receive / purchases issue: display the direction without offering it. */
  directionLocked?: boolean;
  /** The header calendar: the date picker must follow it, never a raw AD input. */
  dateMode?: DateMode;
  /** e.g. "Invoice total NPR 12,500.00" — the amount the cheque may settle. */
  amountHint?: string;
  /** Caller-owned controls that sit with these fields, e.g. the register's status row. */
  extraFields?: React.ReactNode;
  /** Supplier options for an issued cheque; received cheques use the customer picker. */
  partyOptions?: ChequePartyOption[];
  /** Search from the customer directory for a received cheque. */
  customerSearch?: (query: string) => Promise<CustomerRecord[]>;
  disabled?: boolean;
}

export const ChequeInstrumentFields: React.FC<ChequeInstrumentFieldsProps> = ({
  value,
  onChange,
  branchName,
  branchOptions,
  branchId,
  onBranchChange,
  branchLocked = false,
  directionLocked = false,
  dateMode = 'AD',
  amountHint,
  extraFields,
  partyOptions,
  customerSearch,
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
        {branchOptions ? (
          <select
            value={branchId || ''}
            disabled={disabled || branchLocked}
            onChange={(event) => onBranchChange?.(event.target.value)}
            className={fieldClass}
            title={branchLocked ? 'A cheque stays in the branch it was filed under' : undefined}
          >
            <option value="">Choose a branch…</option>
            {branchOptions.map((branch) => (
              <option key={branch.id} value={branch.id}>
                {branch.name}
              </option>
            ))}
          </select>
        ) : (
          <input
            value={branchName || ''}
            readOnly
            disabled
            placeholder="The document's branch"
            className={fieldClass}
            title="The cheque is filed under the branch the document posts to."
          />
        )}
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

    {value.direction === 'RECEIVED' && customerSearch ? (
      <div>
        <label className={labelClass}>Linked customer</label>
        <CustomerPicker
          value={value.partyId ? { id: value.partyId, label: value.party || value.partyId } : null}
          onSelect={(customer) =>
            onChange(
              customer
                ? { partyId: customer.id, party: customer.customerName }
                : { partyId: '', party: value.party }
            )
          }
          search={customerSearch}
          inputId="cheque-linked-customer"
          placeholder="Search customer name, code, phone, or address…"
          inputClassName="h-9 text-xs font-semibold"
          ariaLabel="Linked customer"
          disabled={disabled}
          portal
        />
        <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
          Links the ledger/subledger entry to this customer instead of matching by name.
        </p>
      </div>
    ) : partyOptions ? (
      <div>
        <label className={labelClass}>Linked supplier</label>
        <select
          value={value.partyId || ''}
          disabled={disabled}
          onChange={(event) => {
            const partyId = event.target.value;
            const chosen = partyOptions.find((option) => option.id === partyId);
            onChange(chosen ? { partyId, party: chosen.name } : { partyId: '', party: value.party });
          }}
          className={fieldClass}
        >
          <option value="">No linked party (name matching only)</option>
          {partyOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
        <p className="mt-1 text-[10px] text-slate-500 dark:text-slate-400">
          Links the ledger/subledger entry to this party instead of matching by name.
        </p>
      </div>
    ) : null}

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

    {extraFields}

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
