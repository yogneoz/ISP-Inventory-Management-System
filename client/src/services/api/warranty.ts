/**
 * WTY-6: the two warranty registers and their audited correction.
 *
 * Both reads hit the WTY-1 coverage API, which owns branch scoping, the
 * server-computed state and the exact stored expiry. The browser never
 * reconstructs a warranty end date from a term, and the correction PATCH is
 * the only write: a supersede + audit, not an in-place overwrite.
 */
import type { WarrantyCoveragePage, WarrantyCoverageRow } from '../../types';
import { buildReportingQuery, type ReportingWindowPayload } from '../../../../shared/bsReporting';
import { fetchJson, getActiveBranchId } from './http';

export interface WarrantyRegisterQuery {
  /** 'ALL' / empty means the account's whole scope, resolved server-side. */
  branchId?: string;
  query?: string;
  /** VALID | EXPIRING_SOON | EXPIRED | RETURNED; omit or ALL for every current state. */
  status?: string;
  /** VENDOR: CPE | FIXED_ASSET. SELLER: CPE | SOLD_PRODUCT. */
  category?: string;
  startFrom?: string;
  startTo?: string;
  /** `true` reads every filtered row (CSV export), ignoring page/pageSize. */
  all?: boolean;
}

export interface WarrantyCorrectionInput {
  startDateAD: string;
  endDateAD: string;
  /** The catalogue term snapshot; the exact dates above are authoritative. */
  termMonths?: number | null;
  notes?: string | null;
}

function warrantyFilterParams(params: WarrantyRegisterQuery): URLSearchParams {
  const search = new URLSearchParams();
  const branchId =
    params.branchId && params.branchId !== 'ALL' ? params.branchId : getActiveBranchId();
  if (branchId && branchId !== 'ALL') search.append('branchId', branchId);
  if (params.query) search.append('query', params.query);
  if (params.status && params.status !== 'ALL') search.append('status', params.status);
  if (params.category && params.category !== 'ALL') search.append('category', params.category);
  if (params.startFrom) search.append('startFrom', params.startFrom);
  if (params.startTo) search.append('startTo', params.startTo);
  if (params.all) search.append('all', '1');
  return search;
}

function warrantyQueryString(
  params: WarrantyRegisterQuery,
  page: number,
  pageSize: number
): string {
  const search = warrantyFilterParams(params);
  search.append('page', String(page));
  search.append('pageSize', String(pageSize));
  const queryString = search.toString();
  return queryString ? `?${queryString}` : '';
}

/** One signed cursor page; `limit` is the only page-size input. */
export interface WarrantyCursorPage extends WarrantyCoveragePage {
  items: WarrantyCoverageRow[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function fetchWarrantyCursorPage(
  params: WarrantyRegisterQuery = {},
  cursor: string | null,
  limit: number,
  coverageType: 'VENDOR' | 'SELLER'
): Promise<WarrantyCursorPage> {
  const search = warrantyFilterParams(params);
  search.append('limit', String(limit));
  if (cursor) search.append('cursor', cursor);
  return fetchJson<WarrantyCursorPage>(
    `/api/warranties/${coverageType === 'VENDOR' ? 'vendor' : 'seller'}?${search.toString()}`
  );
}

/** The inbound side: what our suppliers owe us on each purchased unit. */
export async function fetchVendorWarranties(
  params: WarrantyRegisterQuery = {},
  page = 1,
  pageSize = 15
): Promise<WarrantyCoveragePage> {
  return fetchJson(`/api/warranties/vendor${warrantyQueryString(params, page, pageSize)}`);
}

/** The outbound side: the promise we made to each customer or assignee. */
export async function fetchSellerWarranties(
  params: WarrantyRegisterQuery = {},
  page = 1,
  pageSize = 15
): Promise<WarrantyCoveragePage> {
  return fetchJson(`/api/warranties/seller${warrantyQueryString(params, page, pageSize)}`);
}

/**
 * The period register's query: `/api/warranties/register` (one resolved
 * window). `bsMonth` / `bsQuarter` / `bsFiscalYear` travel as the canonical
 * selector; a typed range travels as `from` / `to`.
 */
export interface WarrantyRegisterWindowQuery {
  branchId?: string;
  query?: string;
  status?: string;
  category?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
  from?: string;
  to?: string;
}

export interface WarrantyRegisterWindowPage extends WarrantyCursorPage {
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

function warrantyWindowParams(
  params: WarrantyRegisterWindowQuery,
  coverageType: 'VENDOR' | 'SELLER'
): URLSearchParams {
  const search = new URLSearchParams(
    buildReportingQuery({
      branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
      calendar: params.calendar,
      bsMonth: params.bsMonth,
      bsQuarter: params.bsQuarter,
      bsFiscalYear: params.bsFiscalYear,
      from: params.from,
      to: params.to,
    })
  );
  search.append('coverageType', coverageType);
  if (params.query) search.append('query', params.query);
  if (params.status && params.status !== 'ALL') search.append('status', params.status);
  if (params.category && params.category !== 'ALL') search.append('category', params.category);
  return search;
}

/**
 * One signed cursor page of the warranty register over ONE resolved window.
 * A periodless request is refused by the server with the coded 400
 * `EMPTY_WINDOW`; `window` names the days the page, its counts and its export
 * all read (docs/dual-date-reporting-plan.md §8).
 */
export async function fetchWarrantyRegister(
  params: WarrantyRegisterWindowQuery = {},
  cursor: string | null,
  limit: number,
  coverageType: 'VENDOR' | 'SELLER'
): Promise<WarrantyRegisterWindowPage> {
  const search = warrantyWindowParams(params, coverageType);
  search.append('limit', String(limit));
  if (cursor) search.append('cursor', cursor);
  return fetchJson<WarrantyRegisterWindowPage>(`/api/warranties/register?${search.toString()}`);
}

/** The `?all=1` CSV walk: every covered unit started in the SAME window. */
export async function fetchWarrantyRegisterExport(
  params: WarrantyRegisterWindowQuery = {},
  coverageType: 'VENDOR' | 'SELLER'
): Promise<WarrantyCoveragePage & { window?: ReportingWindowPayload }> {
  const search = warrantyWindowParams(params, coverageType);
  search.append('all', '1');
  return fetchJson(`/api/warranties/register?${search.toString()}`);
}

/**
 * Corrects the stored period. The server supersedes the current row, audits
 * the change and returns the replacement — so callers must refetch, never
 * assume the returned row keeps the old id.
 */
export async function updateWarrantyCoverage(
  id: string,
  input: WarrantyCorrectionInput
): Promise<WarrantyCoverageRow> {
  return fetchJson(`/api/warranties/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}
