/**
 * The read-only TSC register: one line per Nepali BS month and branch.
 *
 * It is a report, not a ledger: nothing here posts, closes or files. The figures
 * come from the documents (`sales_invoices.tsc_amount` and
 * `service_invoices.tsc_amount`), the same rows the VAT return reads — but the
 * VAT return reads `vat_amount`, never this column.
 *
 * Filing is monthly, within 25 days after the BS month ends, so every row names
 * the 25th of the following BS month as its due date. That date is a label for
 * an operator; the ERP does not file anything for the operator.
 */
import { businessDateAD } from '../../../shared/businessDate';
import { roundMoney } from '../utils/money';
import { TSC_REGISTER_ROWS_SQL } from '../models/tscRegister.repo';
import type { AccountingClient } from './accounting.service';

export interface TscRegisterRow {
  /** `YYYY-MM` of the Nepali BS month the documents were dated in. */
  bsMonth: string;
  branchId: string;
  documents: number;
  /** Net revenue on documents that carried TSC. */
  revenue: number;
  /** The telecom-service part of that net revenue (NTA reporting split). */
  telecomRevenue: number;
  /** The equipment/other part of that net revenue. */
  equipmentRevenue: number;
  tsc: number;
  /** VAT on the same documents, kept apart so TSC is never read as VAT. */
  vat: number;
  /** 25th of the next BS month: the TSC filing deadline. */
  filingDueBS: string;
}

export interface TscRegisterPayload {
  scope: 'COMPANY' | 'BRANCH';
  branchId: string | null;
  bsMonth: string | null;
  fromAD: string;
  toAD: string;
  rows: TscRegisterRow[];
  totals: {
    documents: number;
    revenue: number;
    telecomRevenue: number;
    equipmentRevenue: number;
    tsc: number;
    vat: number;
  };
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** `YYYY-MM` for the BS month after the given key. */
export function nextBsMonth(bsMonth: string): string {
  const [year, month] = bsMonth.split('-').map(Number);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return bsMonth;
  const index = year * 12 + (month - 1) + 1;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
}

/** The 25th of the next BS month — the monthly TSC filing deadline. */
export function tscFilingDueBS(bsMonth: string): string {
  return `${nextBsMonth(bsMonth)}-25`;
}

function isoDate(value: string | null, fallback: string): string {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : fallback;
}

export interface BuildTscRegisterOptions {
  /** AD bounds; the default window is the current AD month plus the 11 before it. */
  fromAD?: string | null;
  toAD?: string | null;
  branchId?: string | null;
  /** Optional `YYYY-MM` BS month filter. */
  bsMonth?: string | null;
  /** TODAY, injected so the default window is testable. */
  todayAD?: string;
}

export async function buildTscRegister(
  client: AccountingClient,
  options: BuildTscRegisterOptions = {}
): Promise<TscRegisterPayload> {
  const today = isoDate(options.todayAD ?? null, businessDateAD());
  const [year, month] = today.split('-').map(Number);
  const startIndex = year * 12 + (month - 1) - 11;
  const defaultFrom = `${Math.floor(startIndex / 12)}-${String((startIndex % 12) + 1).padStart(2, '0')}-01`;
  const fromAD = isoDate(options.fromAD ?? null, defaultFrom);
  const toAD = isoDate(options.toAD ?? null, today);
  const branchId = text(options.branchId, 50) || null;
  const bsMonth = text(options.bsMonth, 7) || null;

  const raw = (
    await client.query(TSC_REGISTER_ROWS_SQL, [fromAD, toAD, branchId, bsMonth])
  ).rows;

  const byMonth = new Map<string, TscRegisterRow>();
  for (const row of raw) {
    const key = String(row.bsMonth ?? '');
    // A document whose BS half is missing cannot be filed by BS month; it is
    // left out of the month grouping instead of being parked under an empty key.
    if (!key) continue;
    const entry = byMonth.get(key) || {
      bsMonth: key,
      branchId: '__ALL__',
      documents: 0,
      revenue: 0,
      telecomRevenue: 0,
      equipmentRevenue: 0,
      tsc: 0,
      vat: 0,
      filingDueBS: tscFilingDueBS(key),
    };
    entry.documents += Number(row.documents) || 0;
    entry.revenue += Number(row.revenue) || 0;
    entry.telecomRevenue += Number(row.telecomRevenue) || 0;
    entry.equipmentRevenue += Number(row.equipmentRevenue) || 0;
    entry.tsc += Number(row.tsc) || 0;
    entry.vat += Number(row.vat) || 0;
    byMonth.set(key, entry);
  }

  const rows = [...byMonth.values()]
    .map((row) => ({
      ...row,
      branchId: branchId || 'ALL',
      revenue: roundMoney(row.revenue),
      telecomRevenue: roundMoney(row.telecomRevenue),
      equipmentRevenue: roundMoney(row.equipmentRevenue),
      tsc: roundMoney(row.tsc),
      vat: roundMoney(row.vat),
    }))
    .sort((a, b) => a.bsMonth.localeCompare(b.bsMonth));

  const totals = rows.reduce(
    (sum, row) => ({
      documents: sum.documents + row.documents,
      revenue: roundMoney(sum.revenue + row.revenue),
      telecomRevenue: roundMoney(sum.telecomRevenue + row.telecomRevenue),
      equipmentRevenue: roundMoney(sum.equipmentRevenue + row.equipmentRevenue),
      tsc: roundMoney(sum.tsc + row.tsc),
      vat: roundMoney(sum.vat + row.vat),
    }),
    { documents: 0, revenue: 0, telecomRevenue: 0, equipmentRevenue: 0, tsc: 0, vat: 0 }
  );

  return {
    scope: branchId ? 'BRANCH' : 'COMPANY',
    branchId,
    bsMonth,
    fromAD,
    toAD,
    rows,
    totals,
  };
}
