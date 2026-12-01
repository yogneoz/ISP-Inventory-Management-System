/**
 * Analysis read API — Sales Analysis, Purchase Analysis and Product Analysis.
 *
 * Every figure is aggregated by the server from the invoice lines; the client
 * only groups, sorts and formats what it receives. The pivot parameters
 * (`groupBy`, `productGroup`, `includeProducts`) travel to the server because
 * the alternative — shipping every invoice line to the browser — is the cost
 * this register exists to avoid.
 */
import { fetchJson } from './http';

export type AnalysisSide = 'SALES' | 'PURCHASE';

export type AnalysisGroupBy =
  | 'PRODUCT_GROUP'
  | 'PRODUCT'
  | 'CUSTOMER'
  | 'AGENT'
  | 'AREA'
  | 'BRANCH'
  | 'SUPPLIER'
  | 'NONE';

/** One group, or one product inside a group. */
export interface AnalysisRow {
  key: string;
  code: string | null;
  name: string;
  unit: string | null;
  /** Invoiced quantity and pre-tax value on this side (sales or purchase). */
  qty: number;
  value: number;
  returnQty: number;
  returnValue: number;
  netQty: number;
  netValue: number;
  avgRate: number;
  lastDate: string | null;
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
  /** The previous period, when one was requested. */
  comparison?: { from: string; to: string; totals: AnalysisRow } | null;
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

export interface AnalysisQuery {
  from?: string;
  to?: string;
  branchId?: string;
  groupBy?: AnalysisGroupBy;
  /** Product-group NAME; products.product_group stores the name. */
  productGroup?: string;
  /** Compare against this window; both bounds travel together. */
  compareFrom?: string;
  compareTo?: string;
  includeProducts?: boolean;
}

function analysisQuery(query: AnalysisQuery): string {
  const params = new URLSearchParams();
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.branchId && query.branchId !== 'ALL') params.set('branchId', query.branchId);
  if (query.groupBy) params.set('groupBy', query.groupBy);
  if (query.productGroup && query.productGroup !== 'ALL') {
    params.set('productGroup', query.productGroup);
  }
  if (query.includeProducts) params.set('includeProducts', '1');
  if (query.compareFrom) params.set('compareFrom', query.compareFrom);
  if (query.compareTo) params.set('compareTo', query.compareTo);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

export async function getSalesAnalysis(query: AnalysisQuery = {}): Promise<InvoiceAnalysisResponse> {
  return fetchJson(`/api/accounting/analysis/sales${analysisQuery(query)}`);
}

export async function getPurchaseAnalysis(query: AnalysisQuery = {}): Promise<InvoiceAnalysisResponse> {
  return fetchJson(`/api/accounting/analysis/purchase${analysisQuery(query)}`);
}

export async function getProductAnalysis(query: AnalysisQuery = {}): Promise<ProductAnalysisResponse> {
  return fetchJson(`/api/accounting/analysis/products${analysisQuery(query)}`);
}
