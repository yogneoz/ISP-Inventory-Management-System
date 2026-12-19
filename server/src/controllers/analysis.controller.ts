/**
 * Item-level analysis HTTP surface — Sales Analysis, Purchase Analysis and
 * Product Analysis.
 *
 * These registers answer "what did we sell/buy, at what rate, and what came
 * back", grouped by product group, product, customer, agent, area, branch or
 * supplier. Every figure is aggregated by PostgreSQL from the invoice LINES
 * (the `items` JSONB of each document), so the browser never sums a document
 * list and the totals cannot drift from the registers the documents came from.
 *
 * Branch scope comes from the session, never the query string alone: the
 * controller repeats the check the app-level middleware makes so a future
 * route registration mistake cannot widen one branch's figures to the company.
 */
import type { Response } from 'express';
import { getPgConnected, pgPool } from '../app';
import { withReadReplay } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { roundMoney } from '../utils/money';
import { resolveBranchScope, withStatementWindow } from './accounting.controller';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { hasBsPeriodSelector } from '../../../shared/bsReporting';
import { parseRequestedWindow } from '../services/bsReporting.service';
import {
  ANALYSIS_GROUPS,
  buildInvoiceAnalysisQuery,
  buildProductAnalysisQuery,
  isAnalysisGroupBy,
  type AnalysisGroupBy,
  type AnalysisSide,
} from '../models/reports.repo';

/** One group (or one product inside a group) of an invoice analysis. */
export interface AnalysisRow {
  key: string;
  /** Product-group code, party id, branch code… — whatever identifies the row. */
  code: string | null;
  name: string;
  /** Unit of measure; only a product row has one. */
  unit: string | null;
  /** Invoiced quantity and pre-tax value on this side (sales or purchase). */
  qty: number;
  value: number;
  returnQty: number;
  returnValue: number;
  netQty: number;
  netValue: number;
  avgRate: number;
  /** Most recent invoiced document date (AD ISO), for "is this still moving?". */
  lastDate: string | null;
  /** Product detail inside the group; absent for a product-level grouping. */
  children?: AnalysisRow[];
}

export interface InvoiceAnalysisResponse {
  side: AnalysisSide;
  groupBy: AnalysisGroupBy;
  branchId: string | null;
  from: string | null;
  to: string | null;
  includeProducts: boolean;
  rows: AnalysisRow[];
  totals: AnalysisRow;
  /** Present only when the caller asked for a comparison window. */
  comparison: { from: string; to: string; totals: AnalysisRow } | null;
  generatedAt: string;
}

export interface ProductAnalysisRow {
  productId: string;
  code: string | null;
  name: string;
  productGroup: string | null;
  unit: string | null;
  soldQty: number;
  soldValue: number;
  returnQty: number;
  returnValue: number;
  netQty: number;
  netValue: number;
  avgRate: number;
  purchasedQty: number;
  purchasedValue: number;
  purchaseReturnQty: number;
  purchaseReturnValue: number;
  netPurchaseQty: number;
  netPurchaseValue: number;
  /** Weighted average purchase cost; falls back to the product's cost price. */
  avgCost: number;
  stockOnHand: number;
  grossMargin: number;
  marginPct: number;
  lastSoldDate: string | null;
  lastPurchasedDate: string | null;
}

export interface ProductAnalysisResponse {
  branchId: string | null;
  from: string | null;
  to: string | null;
  rows: ProductAnalysisRow[];
  totals: {
    soldQty: number;
    soldValue: number;
    returnValue: number;
    netQty: number;
    netValue: number;
    purchasedQty: number;
    purchasedValue: number;
    stockOnHand: number;
    grossMargin: number;
    marginPct: number;
  };
  generatedAt: string;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Quantity keeps three decimals; money rounds to paisa. */
const round = (value: number, decimals: number): number => {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
};

const rateOf = (netValue: number, netQty: number): number =>
  netQty === 0 ? 0 : round(netValue / netQty, 4);

/** pg returns DATE as a Date; the wire wants the ISO day. */
function isoDay(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const raw = String(value);
  return ISO_DAY.test(raw.slice(0, 10)) ? raw.slice(0, 10) : null;
}

function optionalDay(value: unknown, label: string): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  if (!ISO_DAY.test(raw)) throw new ApiError(400, `${label} must be a YYYY-MM-DD date.`);
  // A syntactically valid but impossible day (2026-13-01) would otherwise reach
  // the DATE cast and surface as a 500 from PostgreSQL.
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw new ApiError(400, `${label} must be a real calendar date.`);
  }
  return raw;
}

/**
 * The period both analysis registers read, resolved by the shared statement
 * window: a BS month, quarter or fiscal year is translated to its AD bounds
 * BEFORE any SQL runs, so the invoice predicates keep filtering the same DATE
 * columns (docs/dual-date-reporting-plan.md §7). A plain AD range resolves to
 * itself and gains the same `window` every statement returns.
 *
 * These registers read a PERIOD, so a request that names no end at all stays
 * the 400 it always was: the shared resolver would take today, which is never
 * the period an operator asked to compare.
 */
async function analysisWindow(req: any, scope: { branchId: string | null; empty: boolean }) {
  const requested = parseRequestedWindow(req.query || {});
  if (!hasBsPeriodSelector(requested)) {
    const from = optionalDay(req.query?.from, 'From date');
    const to = optionalDay(req.query?.to, 'To date');
    if (!to) throw new ApiError(400, 'A to date is required for the analysis registers.');
    if (from && from > to) throw new ApiError(400, 'The from date must not be after the to date.');
  }
  return resolveStatementWindow(pgPool, req.query || {}, 'TRIAL_BALANCE', {
    branchId: scope.branchId,
    empty: scope.empty,
  });
}

/**
 * The optional comparison window. Either both bounds are supplied or neither:
 * a half-specified window would silently compare against a range the operator
 * never asked for. It stays an AD range — the two days the operator picked —
 * even when the primary window is a BS preset, so the comparison is never a
 * second calendar spelled differently.
 */
function comparisonWindow(req: any): { from: string; to: string } | null {
  const rawFrom = optionalDay(req.query?.compareFrom, 'Comparison from date');
  const rawTo = optionalDay(req.query?.compareTo, 'Comparison to date');
  if (!rawFrom && !rawTo) return null;
  if (!rawFrom || !rawTo) {
    throw new ApiError(400, 'A comparison needs both compareFrom and compareTo.');
  }
  if (rawFrom > rawTo) {
    throw new ApiError(400, 'The comparison from date must not be after its to date.');
  }
  return { from: rawFrom, to: rawTo };
}

function resolveGroupBy(side: AnalysisSide, value: unknown): AnalysisGroupBy {
  const raw = typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : 'PRODUCT_GROUP';
  if (!isAnalysisGroupBy(raw, side)) {
    throw new ApiError(
      400,
      `${raw} is not a ${side.toLowerCase()} analysis grouping. Use one of ${ANALYSIS_GROUPS[side].join(', ')}.`
    );
  }
  return raw;
}

function optionalText(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : '';
  return raw && raw !== 'ALL' ? raw : undefined;
}

interface InvoiceAnalysisSqlRow {
  group_key: string | null;
  group_code: string | null;
  group_name: string | null;
  product_id: string | null;
  product_code: string | null;
  product_name: string | null;
  unit: string | null;
  main_qty: number;
  main_value: number;
  return_qty: number;
  return_value: number;
  last_date: string | Date | null;
}

/** Finalises the derived columns so every consumer sees the same arithmetic. */
function finishRow(row: Omit<AnalysisRow, 'netQty' | 'netValue' | 'avgRate'>): AnalysisRow {
  const netQty = round(row.qty - row.returnQty, 3);
  const netValue = roundMoney(row.value - row.returnValue);
  return {
    ...row,
    qty: round(row.qty, 3),
    value: roundMoney(row.value),
    returnQty: round(row.returnQty, 3),
    returnValue: roundMoney(row.returnValue),
    netQty,
    netValue,
    avgRate: rateOf(netValue, netQty),
  };
}

/**
 * Builds the group → product tree from the (group, product) rows.
 *
 * A group's figures are the sum of its product rows, never a second query, so
 * expanding a group can never add or lose a rupee against the collapsed view.
 */
function assembleInvoiceAnalysis(
  raw: InvoiceAnalysisSqlRow[],
  includeProducts: boolean,
  groupBy: AnalysisGroupBy
): AnalysisRow[] {
  const groups = new Map<string, AnalysisRow & { children: AnalysisRow[] }>();
  for (const row of raw) {
    const key = row.group_key || 'ALL';
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        code: row.group_code || null,
        name: row.group_name || key,
        unit: null,
        qty: 0,
        value: 0,
        returnQty: 0,
        returnValue: 0,
        netQty: 0,
        netValue: 0,
        avgRate: 0,
        lastDate: null,
        children: [],
      };
      groups.set(key, group);
    }
    const qty = Number(row.main_qty) || 0;
    const value = Number(row.main_value) || 0;
    const returnQty = Number(row.return_qty) || 0;
    const returnValue = Number(row.return_value) || 0;
    const day = isoDay(row.last_date);

    group.qty += qty;
    group.value += value;
    group.returnQty += returnQty;
    group.returnValue += returnValue;
    if (day && (!group.lastDate || day > group.lastDate)) group.lastDate = day;

    if (includeProducts && groupBy !== 'PRODUCT') {
      group.children.push(
        finishRow({
          key: `${key}::${row.product_id || row.product_code || 'UNKNOWN'}`,
          code: row.product_code || null,
          name: row.product_name || 'Unknown product',
          unit: row.unit || null,
          qty,
          value,
          returnQty,
          returnValue,
          lastDate: day,
        })
      );
    }
  }

  const rows = [...groups.values()].map((group) => {
    // `children` never rides along on the finished row: a group without
    // product detail must not ship an empty array the client has to learn to
    // ignore, and no row may look expandable when it has nothing inside.
    const { children: groupChildren, ...base } = group;
    const finished = finishRow(base);
    if (!includeProducts || groupBy === 'PRODUCT') return finished;
    const children = groupChildren
      .slice()
      .sort((a, b) => b.netValue - a.netValue || a.name.localeCompare(b.name));
    return { ...finished, children };
  });

  return rows.sort((a, b) => b.netValue - a.netValue || a.name.localeCompare(b.name));
}

function totalOfRows(rows: AnalysisRow[]): AnalysisRow {
  const total = rows.reduce(
    (sum, row) => ({
      qty: sum.qty + row.qty,
      value: sum.value + row.value,
      returnQty: sum.returnQty + row.returnQty,
      returnValue: sum.returnValue + row.returnValue,
    }),
    { qty: 0, value: 0, returnQty: 0, returnValue: 0 }
  );
  return finishRow({
    key: 'TOTAL',
    code: null,
    name: 'Grand total',
    unit: null,
    lastDate: null,
    ...total,
  });
}

async function respondInvoiceAnalysis(req: any, res: Response, side: AnalysisSide): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  const window = await analysisWindow(req, {
    branchId: scope.branchId || null,
    empty: Boolean(scope.empty),
  });
  const groupBy = resolveGroupBy(side, req.query?.groupBy);
  const includeProducts =
    String(req.query?.includeProducts ?? '') === '1' || String(req.query?.includeProducts ?? '') === 'true';
  const productGroup = optionalText(req.query?.productGroup);
  const branchId = scope.empty ? '' : scope.branchId || '';
  // A branch-bound account with no branch at all reads nothing; asking the
  // database would need a sentinel, so the empty answer is built here.
  const emptyScope = Boolean(scope.empty);

  const query = buildInvoiceAnalysisQuery({
    side,
    groupBy,
    fromDateAD: window.from ?? undefined,
    toDateAD: window.to,
    branchId: branchId || undefined,
    productGroup,
  });

  const compare = comparisonWindow(req);
  const compareQuery = compare
    ? buildInvoiceAnalysisQuery({
        side,
        groupBy,
        fromDateAD: compare.from,
        toDateAD: compare.to,
        branchId: branchId || undefined,
        productGroup,
      })
    : null;
  // The comparison window is independent of the main window; ask both in
  // parallel instead of awaiting the second query after the first finishes.
  const [result, compareResult] = await Promise.all([
    emptyScope
      ? Promise.resolve({ rows: [] as InvoiceAnalysisSqlRow[] })
      : withReadReplay(() => pgPool.query(query.sql, query.params as any[])),
    compareQuery && !emptyScope
      ? withReadReplay(() => pgPool.query(compareQuery.sql, compareQuery.params as any[]))
      : Promise.resolve({ rows: [] as InvoiceAnalysisSqlRow[] }),
  ]);

  const rows = assembleInvoiceAnalysis(result.rows as InvoiceAnalysisSqlRow[], includeProducts, groupBy);

  let comparison: InvoiceAnalysisResponse['comparison'] = null;
  if (compare) {
    const compareRows = compareResult.rows as InvoiceAnalysisSqlRow[];
    comparison = {
      from: compare.from,
      to: compare.to,
      totals: totalOfRows(assembleInvoiceAnalysis(compareRows, includeProducts, groupBy)),
    };
  }

  const body: InvoiceAnalysisResponse = {
    side,
    groupBy,
    branchId: scope.branchId || null,
    from: window.from || null,
    to: window.to || null,
    includeProducts,
    rows,
    totals: totalOfRows(rows),
    comparison,
    generatedAt: new Date().toISOString(),
  };
  return res.json(withStatementWindow(body, window));
}

/** GET /api/accounting/analysis/sales */
export async function get_salesAnalysis(req: any, res: Response): Promise<any> {
  return respondInvoiceAnalysis(req, res, 'SALES');
}

/** GET /api/accounting/analysis/purchase */
export async function get_purchaseAnalysis(req: any, res: Response): Promise<any> {
  return respondInvoiceAnalysis(req, res, 'PURCHASE');
}

interface ProductAnalysisSqlRow {
  product_id: string;
  product_code: string | null;
  product_name: string | null;
  product_group: string | null;
  unit: string | null;
  sold_qty: number;
  sold_value: number;
  sales_return_qty: number;
  sales_return_value: number;
  purchased_qty: number;
  purchased_value: number;
  purchase_return_qty: number;
  purchase_return_value: number;
  last_sold_date: string | Date | null;
  last_purchased_date: string | Date | null;
  product_cost_price: number;
  stock_on_hand: number;
}

/**
 * GET /api/accounting/analysis/products — one row per product with both sides
 * of its movement, the live stock balance and the margin at the average
 * purchase cost. Gross margin uses that average (not the catalogue selling
 * price) because discounts are already inside the sold value.
 */
export async function get_productAnalysis(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const scope = resolveBranchScope(req, res);
  if (!scope) return;
  const window = await analysisWindow(req, {
    branchId: scope.branchId || null,
    empty: Boolean(scope.empty),
  });
  const productGroup = optionalText(req.query?.productGroup);
  const emptyScope = Boolean(scope.empty);

  const query = buildProductAnalysisQuery({
    fromDateAD: window.from ?? undefined,
    toDateAD: window.to,
    branchId: scope.branchId || undefined,
    productGroup,
  });

  const result = emptyScope
    ? { rows: [] as ProductAnalysisSqlRow[] }
    : await withReadReplay(() => pgPool.query(query.sql, query.params as any[]));

  const rows: ProductAnalysisRow[] = (result.rows as ProductAnalysisSqlRow[]).map((row) => {
    const soldQty = round(Number(row.sold_qty) || 0, 3);
    const soldValue = roundMoney(Number(row.sold_value) || 0);
    const returnQty = round(Number(row.sales_return_qty) || 0, 3);
    const returnValue = roundMoney(Number(row.sales_return_value) || 0);
    const netQty = round(soldQty - returnQty, 3);
    const netValue = roundMoney(soldValue - returnValue);
    const purchasedQty = round(Number(row.purchased_qty) || 0, 3);
    const purchasedValue = roundMoney(Number(row.purchased_value) || 0);
    const purchaseReturnQty = round(Number(row.purchase_return_qty) || 0, 3);
    const purchaseReturnValue = roundMoney(Number(row.purchase_return_value) || 0);
    const netPurchaseQty = round(purchasedQty - purchaseReturnQty, 3);
    const netPurchaseValue = roundMoney(purchasedValue - purchaseReturnValue);
    const productCostPrice = roundMoney(Number(row.product_cost_price) || 0);
    const avgCost =
      netPurchaseQty > 0 ? round(netPurchaseValue / netPurchaseQty, 4) : productCostPrice;
    const grossMargin = roundMoney(netValue - netQty * avgCost);
    return {
      productId: row.product_id,
      code: row.product_code || null,
      name: row.product_name || 'Unknown product',
      productGroup: row.product_group || null,
      unit: row.unit || null,
      soldQty,
      soldValue,
      returnQty,
      returnValue,
      netQty,
      netValue,
      avgRate: rateOf(netValue, netQty),
      purchasedQty,
      purchasedValue,
      purchaseReturnQty,
      purchaseReturnValue,
      netPurchaseQty,
      netPurchaseValue,
      avgCost,
      stockOnHand: round(Number(row.stock_on_hand) || 0, 3),
      grossMargin,
      marginPct: netValue === 0 ? 0 : round((grossMargin / netValue) * 100, 2),
      lastSoldDate: isoDay(row.last_sold_date),
      lastPurchasedDate: isoDay(row.last_purchased_date),
    };
  });

  const sum = (pick: (row: ProductAnalysisRow) => number): number =>
    rows.reduce((total, row) => total + pick(row), 0);
  const netValue = roundMoney(sum((row) => row.netValue));
  const grossMargin = roundMoney(sum((row) => row.grossMargin));

  const body: ProductAnalysisResponse = {
    branchId: scope.branchId || null,
    from: window.from || null,
    to: window.to || null,
    rows,
    totals: {
      soldQty: round(sum((row) => row.soldQty), 3),
      soldValue: roundMoney(sum((row) => row.soldValue)),
      returnValue: roundMoney(sum((row) => row.returnValue)),
      netQty: round(sum((row) => row.netQty), 3),
      netValue,
      purchasedQty: round(sum((row) => row.purchasedQty), 3),
      purchasedValue: roundMoney(sum((row) => row.purchasedValue)),
      stockOnHand: round(sum((row) => row.stockOnHand), 3),
      grossMargin,
      marginPct: netValue === 0 ? 0 : round((grossMargin / netValue) * 100, 2),
    },
    generatedAt: new Date().toISOString(),
  };
  return res.json(withStatementWindow(body, window));
}
