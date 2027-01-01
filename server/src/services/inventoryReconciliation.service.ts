/**
 * ACC-4 inventory-to-finance reconciliation.
 *
 * Two independent records must agree:
 *   - `inventory_stock.quantity_on_hand * average_cost` is the register value
 *     per branch and product;
 *   - the posted INVENTORY account is the ledger value per branch.
 *
 * The same report also compares period COGS with the sale/return movement rows
 * that supplied the issue cost, and stock expense with the adjustment/damage
 * movement rows. The inventory tie is the hard close guard; the other two are
 * evidence sections with explicit differences rather than invented values.
 */
import { businessDateAD } from '../../../shared/businessDate';
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import {
  ACCOUNTS_BY_POSTING_ROLES_SQL,
} from '../models/accounting.repo';
import {
  INVENTORY_BRANCHES_SQL,
  INVENTORY_COGS_GL_SQL,
  INVENTORY_COGS_SOURCE_SQL,
  INVENTORY_CONTROL_SQL,
  INVENTORY_INTEGRITY_COST_MISMATCH_SQL,
  INVENTORY_INTEGRITY_DOCUMENT_JOURNALS_SQL,
  INVENTORY_INTEGRITY_MOVEMENTS_SQL,
  INVENTORY_RECONCILIATION_JOURNAL_LINES_SQL,
  INVENTORY_RECONCILIATION_MOVEMENTS_SQL,
  INVENTORY_STOCK_EXPENSE_GL_SQL,
  INVENTORY_STOCK_EXPENSE_SOURCE_SQL,
  INVENTORY_VALUATION_ROWS_SQL,
} from '../models/inventoryReconciliation.repo';
import { isAccountingDate, type AccountingClient } from './accounting.service';

const MONEY_TOLERANCE = 0.005;

export interface InventoryReconciliationQuery {
  branchId?: string | null;
  from?: unknown;
  to?: unknown;
  asOf?: unknown;
}

interface BranchFigure {
  branchId: string;
  branchCode: string;
  branchName: string;
  valuation: number;
  control: number;
  difference: number;
  reconciled: boolean;
}

interface SourceFigure {
  posted: number;
  sourceAmount: number;
  difference: number;
  reconciled: boolean;
}

function dateValue(value: unknown, label: string): string {
  const date = typeof value === 'string' ? value.trim().slice(0, 10) : '';
  if (!isAccountingDate(date)) throw new ApiError(400, `${label} must be a real date (YYYY-MM-DD).`);
  return date;
}

function money(value: unknown): number {
  return roundMoney(Number(value) || 0);
}

function todayAD(): string {
  return businessDateAD();
}

function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function amountsByBranch(rows: any[]): Map<string, number> {
  return new Map(rows.map((row) => [String(row.branchId), money(row.amount ?? row.balance)]));
}

function tie(posted: number, sourceAmount: number): SourceFigure {
  const difference = roundMoney(posted - sourceAmount);
  return {
    posted,
    sourceAmount,
    difference,
    reconciled: Math.abs(difference) < MONEY_TOLERANCE,
  };
}

async function loadAccount(
  client: AccountingClient,
  role: 'INVENTORY' | 'COGS' | 'STOCK_EXPENSE'
): Promise<{ id: string; code: string; name: string }> {
  const row = (await client.query(ACCOUNTS_BY_POSTING_ROLES_SQL, [[role]])).rows[0];
  if (!row) {
    throw new ApiError(
      400,
      `Accounting is not configured for inventory reconciliation: no active account has the ${role} posting default. Set it in Accounting → Posting defaults.`
    );
  }
  return { id: String(row.id), code: String(row.code), name: String(row.name) };
}

export async function readInventoryReconciliation(
  client: AccountingClient,
  query: InventoryReconciliationQuery
) {
  const asOf = dateValue(query.asOf || query.to || todayAD(), 'The inventory reconciliation date');
  const from = dateValue(query.from || monthStart(asOf), 'The inventory reconciliation period start');
  const to = dateValue(query.to || asOf, 'The inventory reconciliation period end');
  if (from > to) throw new ApiError(400, 'The inventory reconciliation period start must not be after its end.');
  const branchId =
    typeof query.branchId === 'string' && query.branchId.trim() && query.branchId !== 'ALL'
      ? query.branchId.trim()
      : null;

  const inventoryAccount = await loadAccount(client, 'INVENTORY');
  const cogsAccount = await loadAccount(client, 'COGS');
  const stockExpenseAccount = await loadAccount(client, 'STOCK_EXPENSE');

  const valuationRows = (await client.query(INVENTORY_VALUATION_ROWS_SQL, [branchId])).rows as any[];
  const controlRows = (await client.query(INVENTORY_CONTROL_SQL, [
    inventoryAccount.id,
    branchId,
    asOf,
  ])).rows as any[];
  const branches = (await client.query(INVENTORY_BRANCHES_SQL, [branchId])).rows as any[];
  const cogsGlRows = (await client.query(INVENTORY_COGS_GL_SQL, [
    cogsAccount.id,
    branchId,
    from,
    to,
  ])).rows as any[];
  const cogsSourceRows = (await client.query(INVENTORY_COGS_SOURCE_SQL, [
    branchId,
    from,
    to,
  ])).rows as any[];
  const expenseGlRows = (await client.query(INVENTORY_STOCK_EXPENSE_GL_SQL, [
    stockExpenseAccount.id,
    branchId,
    from,
    to,
  ])).rows as any[];
  const expenseSourceRows = (await client.query(INVENTORY_STOCK_EXPENSE_SOURCE_SQL, [
    branchId,
    from,
    to,
  ])).rows as any[];
  const movementRows = (await client.query(INVENTORY_RECONCILIATION_MOVEMENTS_SQL, [
    branchId,
    from,
    to,
  ])).rows as any[];
  const journalLineRows = (await client.query(INVENTORY_RECONCILIATION_JOURNAL_LINES_SQL, [
    branchId,
    inventoryAccount.id,
    cogsAccount.id,
    stockExpenseAccount.id,
    asOf,
    from,
    to,
  ])).rows as any[];
  const integrityMovementRows = (await client.query(INVENTORY_INTEGRITY_MOVEMENTS_SQL, [
    branchId,
  ])).rows as any[];
  const integrityCostRows = (await client.query(INVENTORY_INTEGRITY_COST_MISMATCH_SQL, [
    branchId,
  ])).rows as any[];
  const integrityDocumentRows = (await client.query(INVENTORY_INTEGRITY_DOCUMENT_JOURNALS_SQL, [
    branchId,
    inventoryAccount.id,
  ])).rows as any[];

  const valuation = valuationRows.map((row) => ({
    branchId: String(row.branchId),
    branchCode: String(row.branchCode),
    branchName: String(row.branchName),
    productId: String(row.productId),
    sku: String(row.sku || ''),
    productName: String(row.productName),
    quantity: Number(row.quantity) || 0,
    averageCost: money(row.averageCost),
    value: money(row.value),
  }));
  const valuationByBranch = new Map<string, number>();
  for (const row of valuation) {
    valuationByBranch.set(row.branchId, roundMoney((valuationByBranch.get(row.branchId) || 0) + row.value));
  }
  const controlByBranch = new Map(controlRows.map((row) => [String(row.branchId), money(row.balance)]));
  const cogsGl = amountsByBranch(cogsGlRows);
  const cogsSource = amountsByBranch(cogsSourceRows);
  const expenseGl = amountsByBranch(expenseGlRows);
  const expenseSource = amountsByBranch(expenseSourceRows);

  const branchRows: BranchFigure[] = branches
    .map((branch: any) => {
      const id = String(branch.branchId);
      const branchValuation = money(valuationByBranch.get(id));
      const control = money(controlByBranch.get(id));
      const difference = roundMoney(branchValuation - control);
      return {
        branchId: id,
        branchCode: String(branch.branchCode),
        branchName: String(branch.branchName),
        valuation: branchValuation,
        control,
        difference,
        reconciled: Math.abs(difference) < MONEY_TOLERANCE,
      };
    })
    .filter((row) => row.valuation !== 0 || row.control !== 0 || branches.length === 1);

  const totalValuation = money(valuation.reduce((sum, row) => sum + row.value, 0));
  const totalControl = money(controlRows.reduce((sum, row) => sum + money(row.balance), 0));
  const difference = roundMoney(totalValuation - totalControl);
  const totalCogsPosted = money(cogsGlRows.reduce((sum, row) => sum + money(row.amount), 0));
  const totalCogsSource = money(cogsSourceRows.reduce((sum, row) => sum + money(row.amount), 0));
  const totalExpensePosted = money(expenseGlRows.reduce((sum, row) => sum + money(row.amount), 0));
  const totalExpenseSource = money(expenseSourceRows.reduce((sum, row) => sum + money(row.amount), 0));

  const movements = movementRows.map((row) => ({
    id: String(row.id),
    transactionNumber: String(row.transactionNumber || ''),
    productId: String(row.productId || ''),
    sku: String(row.sku || ''),
    productName: String(row.productName || ''),
    branchId: String(row.branchId || ''),
    changeType: String(row.changeType || ''),
    quantityBefore: Number(row.quantityBefore) || 0,
    quantityChanged: Number(row.quantityChanged) || 0,
    quantityAfter: Number(row.quantityAfter) || 0,
    unitCost: money(row.unitCost),
    value: money(row.value),
    referenceDocId: row.referenceDocId == null ? null : String(row.referenceDocId),
    timestampAD: row.timestampAD,
    timestampBS: row.timestampBS,
    recordedAt: row.recordedAt,
  }));
  const journalLines = journalLineRows.map((row) => ({
    id: String(row.id),
    journalId: String(row.journalId),
    journalNo: String(row.journalNo || ''),
    journalDateAD: row.journalDateAD,
    branchId: String(row.branchId || ''),
    accountId: String(row.accountId),
    accountCode: String(row.accountCode || ''),
    accountName: String(row.accountName || ''),
    debit: money(row.debit),
    credit: money(row.credit),
    memo: row.memo == null ? null : String(row.memo),
    sourceType: String(row.sourceType || ''),
    sourceId: row.sourceId == null ? null : String(row.sourceId),
    status: String(row.status || ''),
    postedAt: row.postedAt,
  }));

  interface IntegrityIssue {
    code: string;
    message: string;
    branchId: string | null;
    transactionId?: string;
    documentId?: string | null;
    referenceDocId?: string | null;
    changeType?: string;
    expected?: number | null;
    actual?: number | null;
  }
  const issues: IntegrityIssue[] = [];
  for (const row of integrityMovementRows) {
    const before = Number(row.quantityBefore) || 0;
    const changed = Number(row.quantityChanged) || 0;
    const after = Number(row.quantityAfter) || 0;
    if (before + changed !== after) {
      issues.push({
        code: 'MOVEMENT_BALANCE',
        message: `Movement ${row.id}: before ${before} + changed ${changed} does not equal after ${after}.`,
        branchId: row.branchId ? String(row.branchId) : null,
        transactionId: String(row.id),
        referenceDocId: row.referenceDocId == null ? null : String(row.referenceDocId),
        changeType: String(row.changeType || ''),
        expected: before + changed,
        actual: after,
      });
    }
    if (before < 0 || after < 0) {
      issues.push({
        code: 'NEGATIVE_QUANTITY',
        message: `Movement ${row.id}: quantity is negative (before ${before}, after ${after}).`,
        branchId: row.branchId ? String(row.branchId) : null,
        transactionId: String(row.id),
        referenceDocId: row.referenceDocId == null ? null : String(row.referenceDocId),
        changeType: String(row.changeType || ''),
        expected: 0,
        actual: Math.min(before, after),
      });
    }
    if (row.unitCost == null || Number(row.unitCost) <= 0) {
      issues.push({
        code: 'MISSING_COST',
        message: `Movement ${row.id}: unit cost is ${row.unitCost == null ? 'missing' : row.unitCost}.`,
        branchId: row.branchId ? String(row.branchId) : null,
        transactionId: String(row.id),
        referenceDocId: row.referenceDocId == null ? null : String(row.referenceDocId),
        changeType: String(row.changeType || ''),
        expected: null,
        actual: row.unitCost == null ? null : Number(row.unitCost),
      });
    }
  }
  for (const row of integrityCostRows) {
    issues.push({
      code: 'COST_MISMATCH',
      message: `Movement ${row.id} for ${row.referenceNumber || row.documentId} uses cost ${row.actualCost}, but the stored item cost is ${row.expectedCost}.`,
      branchId: row.branchId ? String(row.branchId) : null,
      transactionId: String(row.id),
      documentId: String(row.documentId),
      referenceDocId: row.referenceNumber == null ? null : String(row.referenceNumber),
      changeType: String(row.changeType || ''),
      expected: Number(row.expectedCost),
      actual: Number(row.actualCost),
    });
  }
  for (const row of integrityDocumentRows) {
    const movementValue = money(row.movementValue);
    const journalValue = money(row.journalValue);
    const journalCount = Number(row.journalCount) || 0;
    const missingJournal = journalCount === 0 && Math.abs(movementValue) >= MONEY_TOLERANCE;
    issues.push({
      code: missingJournal ? 'MISSING_JOURNAL' : 'JOURNAL_MISMATCH',
      message: missingJournal
        ? `Stock document ${row.referenceNumber || row.documentId} moves value ${movementValue}, but has no posted inventory journal.`
        : `Stock document ${row.referenceNumber || row.documentId} movement value ${movementValue} does not equal GL inventory movement ${journalValue}.`,
      branchId: row.branchId ? String(row.branchId) : null,
      documentId: String(row.documentId),
      referenceDocId: row.referenceNumber == null ? null : String(row.referenceNumber),
      expected: movementValue,
      actual: journalValue,
    });
  }
  for (const branch of branchRows) {
    if (branch.reconciled) continue;
    issues.push({
      code: 'VALUATION_CONTROL_MISMATCH',
      message:
        `Branch ${branch.branchCode} (${branch.branchName}) stock valuation ${branch.valuation.toFixed(2)} ` +
        `does not match INVENTORY control ${branch.control.toFixed(2)} ` +
        `(difference ${branch.difference.toFixed(2)}).`,
      branchId: branch.branchId,
      expected: branch.control,
      actual: branch.valuation,
    });
  }

  return {
    from,
    to,
    asOf,
    branchId,
    accounts: {
      inventory: inventoryAccount,
      cogs: cogsAccount,
      stockExpense: stockExpenseAccount,
    },
    branches: branchRows,
    products: valuation,
    totals: {
      valuation: totalValuation,
      control: totalControl,
      difference,
      reconciled: Math.abs(difference) < MONEY_TOLERANCE,
    },
    cogs: {
      ...tie(totalCogsPosted, totalCogsSource),
      branches: branches.map((branch: any) => {
        const id = String(branch.branchId);
        return {
          branchId: id,
          branchCode: String(branch.branchCode),
          ...tie(money(cogsGl.get(id)), money(cogsSource.get(id))),
        };
      }),
    },
    stockExpense: {
      ...tie(totalExpensePosted, totalExpenseSource),
      branches: branches.map((branch: any) => {
        const id = String(branch.branchId);
        return {
          branchId: id,
          branchCode: String(branch.branchCode),
          ...tie(money(expenseGl.get(id)), money(expenseSource.get(id))),
        };
      }),
    },
    movements,
    journalLines,
    integrity: {
      ok: issues.length === 0,
      issueCount: issues.length,
      issues,
    },
  };
}

/**
 * Close guard used by the period close transaction. A non-zero inventory
 * valuation/control difference refuses the close unless the caller supplies
 * the same audited override reason the checklist already supports.
 */
export async function inventoryCloseDifference(
  client: AccountingClient,
  period: { startDateAD: string; endDateAD: string }
): Promise<number> {
  const report = await readInventoryReconciliation(client, {
    asOf: period.endDateAD,
    from: period.startDateAD,
    to: period.endDateAD,
  });
  return report.totals.difference;
}
