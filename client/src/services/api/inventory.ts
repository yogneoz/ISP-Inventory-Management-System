import type {
  InventoryStock,
  Asset,
  StockOperation,
  CustomerDeviceRecord,
  CustomerRecord,
  Product,
  ApprovalRequest,
  DocumentNumberConfig,
  SerialLog,
  SerialLookupResult,
  SerialEditPayload,
  AuditLog,
  TransactionLog,
  User,
  CustomerDeviceOverview,
  CustomerDevicePage,
  FixedAssetPage,
  FixedAssetOverview,
  FixedAssetDepreciationRunResult,
} from '../../types';
import { fetchJson, getActiveBranchId } from './http';
import { buildReportingQuery, type ReportingWindowPayload } from '../../../../shared/bsReporting';

// Re-used by getSerialLogs for the history JSON column
export function safeParseHistory(v: unknown): SerialLog['history'] {
  if (Array.isArray(v)) return v as SerialLog['history'];
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Normalises one serial_log row for the screens. The server sends the movement
 * history as the JSON string `historyJson`; every screen reads `history`.
 */
function parseSerialLogRow(r: any): SerialLog {
  return {
    ...r,
    history: typeof r.history === 'string' ? safeParseHistory(r.history) : (r.historyJson ? safeParseHistory(r.historyJson) : (r.history || [])),
  };
}

// Stock
/**
 * One branch's stock rows (or every branch when the caller may read all).
 *
 * The bootstrap payload's `stock` array is scoped to the branch selected in
 * the header, but the stock-operation and dispatch forms let the operator
 * pick a DIFFERENT source branch. Availability for that branch must come
 * from its own rows, or the form compares against a snapshot that never
 * contained it and reports "0 in stock" beside a serial the register says
 * is held there.
 */
export async function getStock(branchId?: string): Promise<InventoryStock[]> {
  const query = branchId && branchId !== 'ALL' ? `?branchId=${encodeURIComponent(branchId)}` : '';
  return fetchJson<InventoryStock[]>(`/api/stock${query}`);
}

export async function updateStockLevel(stockId: string, quantityOnHand: number, reason: string, damagedQty?: number, changeType?: string): Promise<InventoryStock> {
  return fetchJson(`/api/stock/${stockId}`, {
    method: 'PATCH',
    body: JSON.stringify({ quantityOnHand, reason, damagedQty, changeType }),
  });
}

export async function updateStockReorderLevel(stockId: string, minReorderLevel: number): Promise<InventoryStock> {
  return fetchJson(`/api/stock/${stockId}/reorder-level`, {
    method: 'PATCH',
    body: JSON.stringify({ minReorderLevel }),
  });
}

export async function bulkUpdateStockReorderLevels(updates: { stockId: string; minReorderLevel: number }[]): Promise<{ success: boolean; count: number }> {
  return fetchJson('/api/stock/bulk-reorder-levels', {
    method: 'POST',
    body: JSON.stringify({ updates }),
  });
}

export async function reconcileStockAudit(payload: {
  branchId: string;
  auditRefNumber: string;
  varianceItems: any[];
  auditorName?: string;
  userEmail?: string;
  notes?: string;
}): Promise<{ success: boolean; totalAdjusted: number; netFinancialImpact: number; message: string }> {
  return fetchJson('/api/stock/reconcile-audit', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// Assets
export async function createAsset(
  asset: Omit<Asset, 'id' | 'netBookValue' | 'accumulatedDepreciation'> & {
    /** Server-side stock deduction for assets created straight into deployment. */
    deployFromStock?: boolean;
    /** Serial of the IN_STOCK unit this asset consumes (serial_log flip). */
    deviceSerial?: string;
    /** PON serial / MAC of that unit — the deploy transaction writes them onto
     *  the rental-CPE customer_device_records row it creates. */
    devicePonSerial?: string;
    deviceMacAddress?: string;
    /** WTY-4: exact supplier warranty expiry captured with the asset. */
    supplierWarrantyEndDateAD?: string;
    /** WTY-5: false declares "no supplier warranty" for this asset. */
    supplierWarrantyCovered?: boolean;
    /** WTY-5: the customer promise captured when a rental CPE is deployed. */
    sellerWarrantyEndDateAD?: string;
    sellerWarrantyCovered?: boolean;
    /** Dispatch to a technician (status IN_USE): who holds it and for which visit. */
    assignedEmployeeId?: string;
    assignedEmployeeName?: string;
    assignedWorkOrderId?: string;
  }
): Promise<Asset> {
  return fetchJson('/api/assets', {
    method: 'POST',
    body: JSON.stringify(asset),
  });
}

export async function updateAssetStatus(id: string, updates: Asset['status'] | Partial<Asset>): Promise<Asset> {
  const body = typeof updates === 'string' ? { status: updates } : updates;
  return fetchJson(`/api/assets/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/**
 * ASSET-1: `fixed_assets` is no longer on the bootstrap. These reads are
 * branch-scoped from the session; the shell's active branch is the default so a
 * branch role always names a branch the route guard accepts, and a global scope
 * sends nothing.
 */
export interface FixedAssetQueryParams {
  branchId?: string;
  query?: string;
  /** One status or a list; the server whitelists them. */
  status?: string | string[];
  category?: string;
  /** Asset Deployments: only rows assigned to a customer or location. */
  assigned?: boolean;
  assignedType?: 'CUSTOMER' | 'LOCATION';
  assignedLocationId?: string;
  acquisitionFrom?: string;
  acquisitionTo?: string;
  /** Page order: register (default) or the date-wise depreciation view. */
  sort?: 'invoiceDate';
}

/** The statement/closing/dashboard aggregate options. */
export interface FixedAssetOverviewParams extends FixedAssetQueryParams {
  /** The as-of date the totals are computed for (defaults to today, server). */
  asOf?: string;
  byBranch?: boolean;
  /** The Depreciation Register's grouped summary. */
  groupBy?: 'master';
  /** Include every category in the branch+search scope (filter dropdown). */
  categories?: boolean;
}

function fixedAssetQueryString(
  params: FixedAssetQueryParams,
  extra: Record<string, string | number | undefined> = {}
): string {
  const search = new URLSearchParams();
  // 'ALL' means no branch filter; the server still applies the session scope.
  if (params.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params.query) search.append('query', params.query);
  const statuses = Array.isArray(params.status) ? params.status.join(',') : params.status;
  if (statuses) search.append('status', statuses);
  if (params.category && params.category !== 'ALL') search.append('category', params.category);
  if (params.assigned) search.append('assigned', '1');
  if (params.assignedType) search.append('assignedType', params.assignedType);
  if (params.assignedLocationId && params.assignedLocationId !== 'ALL') {
    search.append('assignedLocationId', params.assignedLocationId);
  }
  if (params.acquisitionFrom) search.append('acquisitionFrom', params.acquisitionFrom);
  if (params.acquisitionTo) search.append('acquisitionTo', params.acquisitionTo);
  if (params.sort) search.append('sort', params.sort);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null && value !== '') search.append(key, String(value));
  }
  const queryString = search.toString();
  return queryString ? `?${queryString}` : '';
}

/** One server-paged slice of the fixed-asset register. */
export async function getFixedAssetPage(
  params: FixedAssetQueryParams = {},
  page = 1,
  pageSize = 15
): Promise<FixedAssetPage> {
  return fetchJson(`/api/fixed-assets/page${fixedAssetQueryString(params, { page, pageSize })}`);
}

/** One signed cursor page of the fixed-asset register. */
export interface FixedAssetCursorPage extends FixedAssetPage {
  items: Asset[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function getFixedAssetCursorPage(
  params: FixedAssetQueryParams = {},
  cursor: string | null = null,
  limit = 15
): Promise<FixedAssetCursorPage> {
  return fetchJson<FixedAssetCursorPage>(
    `/api/fixed-assets/page${fixedAssetQueryString(params, {
      limit,
      ...(cursor ? { cursor } : {}),
    })}`
  );
}

/** CSV/report export: every matching row, capped server-side with `truncated`. */
export async function getFixedAssetExport(params: FixedAssetQueryParams = {}): Promise<FixedAssetPage> {
  return fetchJson(`/api/fixed-assets/page${fixedAssetQueryString(params, { all: 1 })}`);
}

/** Counts, formula totals and the closing diagnostics, from one row set. */
export async function getFixedAssetOverview(params: FixedAssetOverviewParams = {}): Promise<FixedAssetOverview> {
  const search = new URLSearchParams();
  if (params.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params.query) search.append('query', params.query);
  if (params.category && params.category !== 'ALL') search.append('category', params.category);
  if (params.acquisitionFrom) search.append('acquisitionFrom', params.acquisitionFrom);
  if (params.acquisitionTo) search.append('acquisitionTo', params.acquisitionTo);
  if (params.asOf) search.append('asOf', params.asOf);
  if (params.byBranch) search.append('byBranch', '1');
  if (params.groupBy) search.append('groupBy', params.groupBy);
  if (params.categories) search.append('categories', '1');
  const queryString = search.toString();
  return fetchJson(`/api/fixed-assets/overview${queryString ? `?${queryString}` : ''}`);
}

/** Post one AD month of depreciation for every eligible asset in a branch. */
export interface PostFixedAssetDepreciationInput {
  branchId: string;
  periodKey: string;
}

export async function postFixedAssetDepreciation(
  input: PostFixedAssetDepreciationInput
): Promise<FixedAssetDepreciationRunResult> {
  return fetchJson('/api/fixed-assets/depreciation', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** The deployment pickers' bounded ACTIVE/unassigned read. */
export async function getAvailableFixedAssets(
  params: FixedAssetQueryParams = {}
): Promise<{ data: Asset[]; truncated: boolean }> {
  return fetchJson(`/api/fixed-assets/available${fixedAssetQueryString(params)}`);
}

/** Resolve one asset by id, tag number or device serial (branch-scoped). */
export async function lookupFixedAsset(
  value: { id?: string; tagNumber?: string; serial?: string },
  branchId?: string
): Promise<Asset> {
  const search = new URLSearchParams();
  if (branchId && branchId !== 'ALL') search.append('branchId', branchId);
  if (value.id) search.append('id', value.id);
  if (value.tagNumber) search.append('tag', value.tagNumber);
  if (value.serial) search.append('serial', value.serial);
  return fetchJson(`/api/fixed-assets/lookup?${search.toString()}`);
}

// Stock Operations (Pullout, Damage, Stock Out)
//
// Paged mode (params.page set): returns a { data, page, pageSize,
// totalItems, statusCounts } envelope so the Consumables Register never
// loads the whole ledger. params.all: every filtered row (CSV export).
// Without page/all the legacy full-array shape is returned.
export async function getStockOperations(params?: {
  branchId?: string; type?: string; status?: string; query?: string;
  dateFromAD?: string; dateToAD?: string;
  page?: number; pageSize?: number; all?: boolean;
  cursor?: string | null; limit?: number;
}): Promise<StockOperation[] | { data: StockOperation[]; items?: StockOperation[]; page: number; pageSize: number; totalItems?: number; statusCounts: Record<string, number>; nextCursor?: string | null; hasMore?: boolean }> {
  const search = new URLSearchParams();
  if (params?.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params?.type) search.append('type', params.type);
  // status filter is applied server-side via POST body, not as a query param
  if (params?.query) search.append('query', params.query);
  if (params?.dateFromAD) search.append('dateFromAD', params.dateFromAD);
  if (params?.dateToAD) search.append('dateToAD', params.dateToAD);
  if (params?.cursor) search.append('cursor', params.cursor);
  if (params?.limit !== undefined) search.append('limit', String(params.limit));
  if (params?.all) search.append('all', '1');
  if (params?.page !== undefined) {
    search.append('page', String(params.page));
    if (params.pageSize) search.append('pageSize', String(params.pageSize));
  }
  const query = search.toString() ? `?${search.toString()}` : '';
  return fetchJson(`/api/stock-operations${query}`);
}

/**
 * The consumables register's query: `/api/consumables/register` (one resolved
 * window). `bsMonth` / `bsQuarter` / `bsFiscalYear` travel as the canonical
 * selector; a typed range travels as `from` / `to`.
 */
export interface ConsumablesRegisterWindowQuery {
  branchId?: string;
  query?: string;
  status?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
  from?: string;
  to?: string;
}

export interface ConsumablesRegisterCounts {
  total: number;
  logged: number;
  reversed: number;
}

export interface ConsumablesRegisterWindowPage {
  items: StockOperation[];
  data: StockOperation[];
  nextCursor: string | null;
  hasMore: boolean;
  totalItems?: number;
  counts?: ConsumablesRegisterCounts;
  window?: ReportingWindowPayload;
}

function consumablesWindowParams(params: ConsumablesRegisterWindowQuery): URLSearchParams {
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
  if (params.query) search.append('query', params.query);
  if (params.status && params.status !== 'ALL') search.append('status', params.status);
  return search;
}

/**
 * One signed cursor page of the consumables issue register over ONE resolved
 * window. A periodless request is refused by the server with the coded 400
 * `EMPTY_WINDOW`; `window` names the days the page, its counts and its export
 * all read (docs/dual-date-reporting-plan.md §8).
 */
export async function fetchConsumablesRegister(
  params: ConsumablesRegisterWindowQuery = {},
  cursor: string | null,
  limit: number
): Promise<ConsumablesRegisterWindowPage> {
  const search = consumablesWindowParams(params);
  search.append('limit', String(limit));
  if (cursor) search.append('cursor', cursor);
  return fetchJson<ConsumablesRegisterWindowPage>(`/api/consumables/register?${search.toString()}`);
}

/** The `?all=1` CSV walk: every issue dated in the SAME window. */
export async function fetchConsumablesRegisterExport(
  params: ConsumablesRegisterWindowQuery = {}
): Promise<{
  data: StockOperation[];
  totalItems?: number;
  counts?: ConsumablesRegisterCounts;
  window?: ReportingWindowPayload;
}> {
  const search = consumablesWindowParams(params);
  search.append('all', '1');
  return fetchJson(`/api/consumables/register?${search.toString()}`);
}

export async function createStockOperation(op: Partial<StockOperation>): Promise<StockOperation> {
  return fetchJson('/api/stock-operations', {
    method: 'POST',
    body: JSON.stringify(op),
  });
}

export async function receiveStockOperation(id: string): Promise<StockOperation> {
  return fetchJson(`/api/stock-operations/${id}/receive`, {
    method: 'POST',
  });
}

// Reverse a DAMAGE stock operation: restores units to available stock and
// marks the damage record CANCELLED. Guarded to Super Admin / Inventory Manager.
export async function reverseStockOperation(
  id: string,
  reason?: string,
  user?: User | null
): Promise<{ message: string; operation: StockOperation }> {
  return fetchJson(`/api/stock-operations/${id}/reverse`, {
    method: 'POST',
    body: JSON.stringify({ reason, user }),
  });
}

// Reverse a CONSUMABLE_ISSUE stock operation: returns issued units to
// branch stock, marks the record CANCELLED, and writes a reversal ledger
// entry. Guarded by the 'consumable-issue-reverse' permission server-side.
export async function reverseConsumableIssue(
  id: string,
  reason?: string,
  user?: User | null
): Promise<{ message: string; operation: StockOperation }> {
  return fetchJson(`/api/stock-operations/${id}/reverse-consumable`, {
    method: 'POST',
    body: JSON.stringify({ reason, user }),
  });
}

/** SER-1/D2: reverse a pullout dispatch (units return from IN_TRANSIT). */
export async function reversePulloutOperation(
  id: string,
  reason?: string,
  user?: User | null
): Promise<{ message: string; operation: StockOperation }> {
  return fetchJson(`/api/stock-operations/${id}/reverse-pullout`, {
    method: 'POST',
    body: JSON.stringify({ reason, user }),
  });
}

/** SER-1/D2: reverse a product-sale stock-out (units return from SOLD). */
export async function reverseStockOutOperation(
  id: string,
  reason?: string,
  user?: User | null
): Promise<{ message: string; operation: StockOperation }> {
  return fetchJson(`/api/stock-operations/${id}/reverse-stock-out`, {
    method: 'POST',
    body: JSON.stringify({ reason, user }),
  });
}

// Document Numbering Configurations
export async function getDocumentNumberConfigs(): Promise<DocumentNumberConfig[]> {
  return fetchJson('/api/document-number-configs');
}

export async function updateDocumentNumberConfigs(configs: DocumentNumberConfig[]): Promise<DocumentNumberConfig[]> {
  return fetchJson('/api/document-number-configs', {
    method: 'PUT',
    body: JSON.stringify(configs),
  });
}

export interface DocumentNumberConfigInput {
  id?: string;
  documentType: string;
  prefix: string;
  notes?: string;
}

export async function createDocumentNumberConfig(
  input: DocumentNumberConfigInput
): Promise<DocumentNumberConfig> {
  return fetchJson('/api/document-number-configs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateDocumentNumberConfig(
  id: string,
  input: DocumentNumberConfigInput
): Promise<DocumentNumberConfig> {
  return fetchJson(`/api/document-number-configs/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

// Audit Logs & Transaction Logs
//
// The Audit Trail screen bootstraps the 200 newest audit rows. A serial's
// history can be older than that slice, so a serial-focused read asks the
// server for every matching row (newest first) instead of filtering locally.
export async function getAuditTrail(params: { serial?: string; branchId?: string; limit?: number } = {}): Promise<AuditLog[]> {
  const search = new URLSearchParams();
  if (params.serial) search.append('serial', params.serial);
  if (params.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params.limit) search.append('limit', String(params.limit));
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson(`/api/audit-trail${queryString}`);
}

/** SCALE-2 keyset page for the Activities Log register. */
export interface AuditTrailPage {
  items: AuditLog[];
  data?: AuditLog[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function getAuditTrailPage(params: {
  branchId?: string;
  from: string;
  to: string;
  serial?: string;
  cursor?: string | null;
  limit?: number;
}): Promise<AuditTrailPage> {
  const search = new URLSearchParams();
  if (params.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params.serial) search.append('serial', params.serial);
  search.append('from', params.from);
  search.append('to', params.to);
  if (params.cursor) search.append('cursor', params.cursor);
  search.append('limit', String(params.limit ?? 50));
  return fetchJson(`/api/audit-trail?${search.toString()}`);
}

/**
 * One page of the movement ledger. The server pins branch scope from the
 * session for non-global roles; the client cannot widen it by omitting
 * `branchId` or passing `ALL`.
 */
export interface TransactionLogPage {
  data: TransactionLog[];
  page: number;
  pageSize: number;
  totalItems: number;
  /** True when `all: true` hit the server's export/window cap. */
  capped: boolean;
}

export async function getTransactionLogs(params: {
  branchId?: string;
  productId?: string;
  dateFromAD?: string;
  dateToAD?: string;
  page?: number;
  pageSize?: number;
  all?: boolean;
  order?: 'asc' | 'desc';
} = {}): Promise<TransactionLogPage> {
  const search = new URLSearchParams();
  if (params.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params.productId && params.productId !== 'ALL') search.append('productId', params.productId);
  if (params.dateFromAD) search.append('dateFromAD', params.dateFromAD);
  if (params.dateToAD) search.append('dateToAD', params.dateToAD);
  if (params.order === 'asc') search.append('order', 'asc');
  if (params.all) {
    search.append('all', '1');
  } else {
    search.append('page', String(params.page ?? 1));
    if (params.pageSize) search.append('pageSize', String(params.pageSize));
  }
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<TransactionLogPage>(`/api/transaction-logs${queryString}`);
}

// Customer Devices & Serial Numbers
/**
 * VOL-4b: the device reads are paged and branch-scoped from the session. The
 * shell's active branch is the default so a branch role always names a branch
 * the route guard accepts; a global 'ALL' scope sends nothing.
 */
function deviceBranchParam(branchId?: string): string | undefined {
  return (branchId && branchId !== 'ALL' ? branchId : getActiveBranchId()) || undefined;
}

export interface CustomerDeviceQueryParams {
  branchId?: string;
  query?: string;
  /** Exact customer attribution (the directory's expanded-row read). */
  customerId?: string;
  /** One status or a list; the server whitelists them. */
  status?: string | string[];
  productName?: string;
  issuedFrom?: string;
  issuedTo?: string;
}

function customerDeviceQueryString(params: CustomerDeviceQueryParams, extra: Record<string, string | number | undefined> = {}): string {
  const search = new URLSearchParams();
  const branchId = deviceBranchParam(params.branchId);
  if (branchId) search.append('branchId', branchId);
  if (params.query) search.append('query', params.query);
  if (params.customerId) search.append('customerId', params.customerId);
  const statuses = Array.isArray(params.status) ? params.status.join(',') : params.status;
  if (statuses) search.append('status', statuses);
  if (params.productName) search.append('productName', params.productName);
  if (params.issuedFrom) search.append('issuedFrom', params.issuedFrom);
  if (params.issuedTo) search.append('issuedTo', params.issuedTo);
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== null && value !== '') search.append(key, String(value));
  }
  const queryString = search.toString();
  return queryString ? `?${queryString}` : '';
}

/** One server-paged slice of the device register. */
export async function getCustomerDevicePage(
  params: CustomerDeviceQueryParams = {},
  page = 1,
  pageSize = 15
): Promise<CustomerDevicePage> {
  return fetchJson(`/api/customer-devices/page${customerDeviceQueryString(params, { page, pageSize })}`);
}

/** CSV export: every matching row, capped server-side with a `truncated` flag. */
export async function getCustomerDeviceExport(params: CustomerDeviceQueryParams = {}): Promise<CustomerDevicePage> {
  return fetchJson(`/api/customer-devices/page${customerDeviceQueryString(params, { all: 1 })}`);
}

/** Exact per-status counts for the register KPIs. */
export async function getCustomerDeviceOverview(params: CustomerDeviceQueryParams = {}): Promise<CustomerDeviceOverview> {
  return fetchJson(`/api/customer-devices/overview${customerDeviceQueryString(params)}`);
}

export async function createCustomerDevice(
  record: Omit<CustomerDeviceRecord, 'id'> & {
    /** WTY-5: the seller warranty captured at issue (false = none). */
    sellerWarrantyEndDateAD?: string | null;
    sellerWarrantyCovered?: boolean;
  }
): Promise<CustomerDeviceRecord> {
  return fetchJson('/api/customer-devices', {
    method: 'POST',
    body: JSON.stringify(record),
  });
}

export async function updateCustomerDeviceStatus(id: string, status: CustomerDeviceRecord['status']): Promise<CustomerDeviceRecord> {
  return fetchJson(`/api/customer-devices/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  });
}

export async function exchangeCustomerDevice(payload: {
  oldDeviceId: string;
  exchangeReason: string;
  oldDeviceAction: 'DAMAGE' | 'RESTOCK' | 'DISPOSED';
  newProductId?: string;
  newProductName?: string;
  newDeviceSerial: string;
  newPonSerial: string;
  newMacAddress?: string;
  notes?: string;
  branchId?: string;
  /** WTY-5: the seller warranty on the replacement (false = none). */
  sellerWarrantyEndDateAD?: string;
  sellerWarrantyCovered?: boolean;
}, options?: { silentErrorToast?: boolean }): Promise<{ oldRecord: CustomerDeviceRecord; newRecord: CustomerDeviceRecord; message: string }> {
  // Both exchange dialogs show the server's refusal in their own dialog, so the
  // global toast is suppressed there: one refusal, one place, no duplicate that
  // auto-dismisses while the dialog stays open.
  return fetchJson('/api/customer-devices/exchange', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, { silent: options?.silentErrorToast });
}

// The dialogs refuse a known-bad replacement locally (fast, specific wording), so
// the attempt never reaches the exchange endpoint. Report it for the audit trail;
// a failed report must never add a second error to a refusal the operator has
// already read, hence the silent flag.
export async function reportExchangeRefusal(payload: {
  serial: string;
  reason?: string;
  branchId?: string;
}): Promise<void> {
  await fetchJson('/api/customer-devices/exchange/refusal', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, { silent: true });
}

export async function updateDeviceSerials(payload: {
  id?: string;
  sourceType?: string;
  sourceId?: string;
  oldDeviceSerial?: string;
  oldPonSerial?: string;
  oldMacAddress?: string;
  deviceSerial: string;
  ponSerial: string;
  macAddress?: string;
  branchId?: string;
}): Promise<any> {
  return fetchJson('/api/inventory/serials', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

// Resolve a typed serial value (device serial / PON / MAC) to the device
// that already holds it — powers live duplicate detection in the edit modal.
export async function lookupSerial(value: string, exclude?: string[]): Promise<SerialLookupResult> {
  const search = new URLSearchParams();
  search.append('value', value);
  (exclude || []).forEach((v) => v && search.append('exclude', v));
  return fetchJson<SerialLookupResult>(`/api/inventory/serials/lookup?${search.toString()}`);
}

// Exchange dialogs resolve a replacement serial before submitting, so a refusal
// can name the unit's actual state (assigned / damaged / other branch) instead of
// trusting a register copy loaded when the screen mounted. Its own endpoint keeps
// the edit-modal lookup's 'edit-device-serials' permission off the exchange
// audience, which includes FIELD_TECHNICIAN and BRANCH_MANAGER.
export async function lookupExchangeSerial(value: string, branchId?: string | null): Promise<SerialLookupResult> {
  // branchId is the exchange's branch: the server's branch-scoped read guard
  // requires branch-bound roles (FIELD_TECHNICIAN, BRANCH_MANAGER) to name it.
  const search = new URLSearchParams({ value: value.trim() });
  if (branchId) search.append('branchId', branchId);
  return fetchJson<SerialLookupResult>(`/api/customer-devices/exchange/lookup?${search.toString()}`);
}

// Apply two serial corrections in one operation (supports swaps).
export async function updateDeviceSerialsDual(
  a: SerialEditPayload,
  b: SerialEditPayload
): Promise<any> {
  return fetchJson('/api/inventory/serials/dual', {
    method: 'POST',
    body: JSON.stringify({ a, b }),
  });
}

// Serial Log Register (one row per unique serial)
//
// Paged mode (params.page set): returns a { data, page, pageSize, totalItems,
// statusCounts } envelope so the register never loads the whole ledger.
// params.all: fetch every filtered row (CSV export). Without page/all the
// legacy full-array shape is returned.
export async function getSerialLogs(params?: {
  branchId?: string; status?: string; query?: string;
  dateFromAD?: string; dateToAD?: string;
  page?: number; pageSize?: number; all?: boolean;
  cursor?: string | null; limit?: number;
}): Promise<SerialLog[] | { data: SerialLog[]; items?: SerialLog[]; page: number; pageSize: number; totalItems?: number; statusCounts: Record<string, number>; nextCursor?: string | null; hasMore?: boolean }> {
  const search = new URLSearchParams();
  if (params?.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params?.status) search.append('status', params.status);
  if (params?.query) search.append('query', params.query);
  if (params?.dateFromAD) search.append('dateFromAD', params.dateFromAD);
  if (params?.dateToAD) search.append('dateToAD', params.dateToAD);
  if (params?.cursor) search.append('cursor', params.cursor);
  if (params?.limit !== undefined) search.append('limit', String(params.limit));
  if (params?.all) search.append('all', '1');
  if (params?.page !== undefined) {
    search.append('page', String(params.page));
    if (params.pageSize) search.append('pageSize', String(params.pageSize));
  }
  const queryString = search.toString() ? `?${search.toString()}` : '';
  // A cursor/limit read is a page too: the server answers the keyset route with
  // an envelope, so asking for one without entering this branch made
  // `(rows || []).map` run on an object ("is not a function").
  const wantsEnvelope =
    params?.page !== undefined ||
    params?.all ||
    params?.cursor !== undefined ||
    params?.limit !== undefined;
  if (wantsEnvelope) {
    const payload = await fetchJson<any>(`/api/serial-log${queryString}`);
    // Accept both shapes: the legacy endpoint returns a bare array.
    if (Array.isArray(payload)) return payload.map(parseSerialLogRow);
    const items = (payload?.items ?? payload?.data ?? []).map(parseSerialLogRow);
    // Both aliases point at the same parsed rows, so a caller reading `items`
    // (the register) gets parsed history like a caller reading `data`.
    return { ...payload, items, data: items };
  }
  const rows = await fetchJson<any[]>(`/api/serial-log${queryString}`);
  return (rows || []).map(parseSerialLogRow);
}

// Customer Master Database (paged server-side queries)

/** The one shape `GET /api/customers` returns (never a bare array). */
export interface CustomerListEnvelope {
  data: CustomerRecord[];
  /** SCALE-2 keyset alias; `data` is kept for existing callers. */
  items?: CustomerRecord[];
  nextCursor?: string | null;
  hasMore?: boolean;
  page: number;
  pageSize: number;
  totalItems: number;
  /** ACTIVE rows under the same filters (directory KPI cards). */
  activeItems: number;
  /** Sum of credit_limit under the same filters. */
  totalCreditLimit: number;
}

export async function getCustomers(params?: {
  branchId?: string;
  query?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  page?: number;
  pageSize?: number;
  /** Keyset read: opaque anchor and a bounded page size. */
  cursor?: string | null;
  limit?: number;
  /** CSV export: one envelope containing every filtered row. */
  all?: boolean;
}): Promise<CustomerListEnvelope> {
  const search = new URLSearchParams();
  if (params?.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params?.query) search.append('query', params.query);
  if (params?.status) search.append('status', params.status);
  if (params?.cursor) search.append('cursor', params.cursor);
  if (params?.limit !== undefined) search.append('limit', String(params.limit));
  if (params?.page !== undefined) {
    search.append('page', String(params.page));
    if (params.pageSize) search.append('pageSize', String(params.pageSize));
  }
  if (params?.all) search.append('all', '1');
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<CustomerListEnvelope>(`/api/customers${queryString}`);
}

/**
 * Customer-directory search for the shared picker. Deliberately a small,
 * fixed page: the picker shows a handful of matches, never the whole 12k-row
 * directory. Screens pass this straight to <CustomerPicker search={...}> so
 * the screen-surface guards still see the read.
 *
 * VOL-4a: the request names the branch the shell is in. `/api/customers` is a
 * branch-scoped read, and the server answers 403 (not "all my branches") when a
 * branch account omits the parameter, so an unscoped search looked like an
 * empty directory to every non-global user.
 */
export async function searchCustomers(
  query: string,
  limit = 20,
  branchId?: string
): Promise<CustomerRecord[]> {
  const q = query.trim();
  if (!q) return [];
  const envelope = await getCustomers({
    branchId: branchId || getActiveBranchId() || undefined,
    query: q,
    page: 1,
    pageSize: Math.max(1, Math.min(50, limit)),
  });
  return envelope.data;
}

// Customer Master Database
export async function createCustomer(record: Omit<CustomerRecord, 'id'> | CustomerRecord): Promise<CustomerRecord> {
  return fetchJson('/api/customers', {
    method: 'POST',
    body: JSON.stringify(record),
  });
}

export async function bulkImportCustomers(customers: CustomerRecord[]): Promise<{ success: boolean; count: number }> {
  return fetchJson('/api/customers/bulk', {
    method: 'POST',
    body: JSON.stringify({ customers }),
  });
}

export async function updateCustomer(id: string, updates: Partial<CustomerRecord>): Promise<CustomerRecord> {
  return fetchJson(`/api/customers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
}

export async function getProducts(params?: {
  branchId?: string;
  query?: string;
  page?: number;
  pageSize?: number;
}):
  Promise<Product[] | { data: Product[]; page: number; pageSize: number; totalItems: number }> {
  const search = new URLSearchParams();
  if (params?.branchId && params.branchId !== 'ALL') search.append('branchId', params.branchId);
  if (params?.query) search.append('query', params.query);
  if (params?.page !== undefined) {
    search.append('page', String(params.page));
    if (params.pageSize) search.append('pageSize', String(params.pageSize));
  }
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson(`/api/products${queryString}`);
}

export async function deleteCustomer(id: string): Promise<void> {
  return fetchJson(`/api/customers/${id}`, {
    method: 'DELETE',
  });
}

// Workflow Approval Requests
export async function createApprovalRequest(request: Omit<ApprovalRequest, 'id' | 'requestNumber' | 'status' | 'requestedAtAD' | 'requestedAtBS'>): Promise<ApprovalRequest> {
  return fetchJson('/api/approval-requests', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export async function processApprovalRequest(id: string, status: 'APPROVED' | 'REJECTED', approverUser?: User | null, rejectionReason?: string): Promise<{ request: ApprovalRequest; message: string }> {
  return fetchJson(`/api/approval-requests/${id}/process`, {
    method: 'POST',
    body: JSON.stringify({ status, approverUser, rejectionReason }),
  });
}

export async function cancelApprovalRequest(id: string, user?: User | null, reason?: string): Promise<{ request: ApprovalRequest; message: string }> {
  return fetchJson(`/api/approval-requests/${id}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ user, reason }),
  });
}

// Asset lifecycle review queue (Phase 4) — typed reads and decisions.
//
// The list is branch-scoped and permission-filtered server-side; the browser
// never sends a branch it is not allowed to see, and an out-of-scope branch is
// refused rather than silently narrowed.

export type AssetReviewKind = 'LIFECYCLE' | 'CAPITALIZATION';
export type AssetLifecycleEventType =
  | 'CAPITALIZE'
  | 'INSTALL'
  | 'SWAP_OUT'
  | 'SWAP_IN'
  | 'RETURN'
  | 'TRANSFER'
  | 'WRITE_OFF'
  | 'REINSTALL';

export interface AssetReviewQueueRow {
  id: string;
  event_type: AssetLifecycleEventType | string;
  review_kind: AssetReviewKind | string;
  status: 'PENDING_REVIEW' | 'APPLIED' | 'REJECTED' | string;
  asset_id: string | null;
  device_serial: string | null;
  product_id: string | null;
  branch_id: string;
  branch_name?: string | null;
  work_order_id?: string | null;
  work_order_no?: string | null;
  customer_id?: string | null;
  customer_display_name?: string | null;
  technician_id?: string | null;
  from_location_kind?: string | null;
  from_location_id?: string | null;
  from_location_label?: string | null;
  to_location_kind?: string | null;
  to_location_id?: string | null;
  to_location_label?: string | null;
  occurred_on_ad: string;
  occurred_on_bs: string;
  quantity: number;
  unit_cost?: number | null;
  prior_event_id?: string | null;
  original_install_date_ad?: string | null;
  warranty_end_date_ad?: string | null;
  source: 'MOBILE' | 'WEB' | 'SYSTEM' | string;
  source_ref?: string | null;
  idempotency_key: string;
  requested_by: string;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  review_note?: string | null;
  rejection_reason?: string | null;
  last_error?: string | null;
  applied_at?: string | null;
  created_at: string;
  asset_tag_number?: string | null;
  asset_name?: string | null;
  alreadyApplied?: boolean;
}

export interface AssetReviewQueueCounts {
  lifecycle: number;
  capitalization: number;
  total: number;
}

export interface AssetReviewQueuePage {
  rows: AssetReviewQueueRow[];
  total: number;
  page: number;
  pageSize: number;
  counts: AssetReviewQueueCounts;
}

export interface AssetReviewQueueParams {
  status?: string;
  kind?: AssetReviewKind | 'ALL';
  eventType?: AssetLifecycleEventType | 'ALL';
  branchId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AssetCustodyTimelineRow {
  id: string;
  event_type: string;
  review_kind: string;
  status: string;
  device_serial?: string | null;
  asset_id?: string | null;
  to_location_kind?: string | null;
  to_location_id?: string | null;
  customer_id?: string | null;
  technician_id?: string | null;
  occurred_on_ad: string;
  occurred_on_bs?: string | null;
  source?: string | null;
  source_ref?: string | null;
  requested_by?: string | null;
  reviewed_by?: string | null;
  review_note?: string | null;
  rejection_reason?: string | null;
  applied_at?: string | null;
  created_at: string;
}

/**
 * `v_serial_custody` joined to the asset row: the fields match the custody view
 * plus the asset's own assignment columns. Every field is optional because the
 * same screen also reads a serial with no asset row at all.
 */
export interface AssetCustody {
  asset_id?: string | null;
  tag_number?: string | null;
  asset_name?: string | null;
  asset_status?: string | null;
  branch_id?: string | null;
  assigned_type?: string | null;
  assigned_customer_id?: string | null;
  assigned_customer_name?: string | null;
  assigned_location_id?: string | null;
  assigned_employee_id?: string | null;
  assignment_date_ad?: string | null;
  device_serial?: string | null;
  product_name?: string | null;
  serial_status?: string | null;
  status?: string | null;
  location_kind?: string | null;
  location_id?: string | null;
  location_name?: string | null;
  customer_id?: string | null;
  customer_name?: string | null;
  holder_employee_id?: string | null;
  installed_date_ad?: string | null;
  installed_date_bs?: string | null;
  vendor_warranty_expiry_ad?: string | null;
  seller_warranty_expiry_ad?: string | null;
  timeline?: AssetCustodyTimelineRow[];
}

function assetReviewQueryString(params: AssetReviewQueueParams): string {
  const q = new URLSearchParams();
  if (params.status && params.status !== 'ALL') q.set('status', params.status);
  if (params.kind && params.kind !== 'ALL') q.set('kind', params.kind);
  if (params.eventType && params.eventType !== 'ALL') q.set('eventType', params.eventType);
  if (params.branchId && params.branchId !== 'ALL') q.set('branchId', params.branchId);
  if (params.search && params.search.trim()) q.set('search', params.search.trim());
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString();
  return qs ? `?${qs}` : '';
}

/** One server-paged slice of the review queue, with the actionable counts. */
export async function getAssetReviewQueue(
  params: AssetReviewQueueParams = {}
): Promise<AssetReviewQueuePage> {
  return fetchJson(`/api/assets/review-queue${assetReviewQueryString(params)}`);
}

export async function getAssetReviewEvent(id: string): Promise<AssetReviewQueueRow> {
  return fetchJson(`/api/assets/review-queue/${encodeURIComponent(id)}`);
}

/**
 * The decision is silent at the transport boundary: a refusal (including the
 * expected CAPITALIZATION 409) is shown inline by the panel, not as a generic
 * toast over a dialog.
 */
export async function applyAssetReviewEvent(
  id: string,
  note?: string
): Promise<AssetReviewQueueRow> {
  return fetchJson(
    `/api/assets/review-queue/${encodeURIComponent(id)}/apply`,
    { method: 'POST', body: JSON.stringify({ note: note || null }) },
    { silent: true }
  );
}

export async function rejectAssetReviewEvent(
  id: string,
  reason: string
): Promise<AssetReviewQueueRow> {
  return fetchJson(
    `/api/assets/review-queue/${encodeURIComponent(id)}/reject`,
    { method: 'POST', body: JSON.stringify({ reason }) },
    { silent: true }
  );
}

/** Current custody for one asset, including its recent lifecycle timeline. */
export async function getAssetCustody(assetId: string): Promise<AssetCustody> {
  return fetchJson(`/api/assets/custody/${encodeURIComponent(assetId)}`);
}

/** Current custody resolved from the serial register (a unit may have no asset). */
export async function getAssetCustodyBySerial(serial: string): Promise<AssetCustody> {
  return fetchJson(`/api/assets/custody-by-serial/${encodeURIComponent(serial)}`);
}


/** The canonical period of a serial-register read (`buildReportingQuery` order). */
export interface SerialRegisterQuery {
  branchId?: string;
  status?: string;
  query?: string;
  cursor?: string | null;
  limit?: number;
  all?: boolean;
  from?: string;
  to?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
}

export interface SerialRegisterPage {
  items?: SerialLog[];
  data?: SerialLog[];
  nextCursor?: string | null;
  hasMore?: boolean;
  statusCounts?: Record<string, number>;
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

/**
 * The serial register's own period read: `/api/serial-log/register`.
 *
 * The array/meta pairs the register pages and exports are the same lists the
 * server read inside ONE resolved window — a BS month, quarter or fiscal year
 * resolves to its AD bounds before any SQL runs, and a periodless request is
 * refused with the coded 400 `EMPTY_WINDOW` (docs/dual-date-reporting-plan.md §8).
 * The periodless `/api/serial-log` stays as it is for the cache, the sellable
 * lookup and the customer form.
 */
export async function getSerialRegisterPage(params: SerialRegisterQuery = {}): Promise<SerialRegisterPage> {
  const search = new URLSearchParams(buildReportingQuery({
    branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
    calendar: params.calendar,
    bsMonth: params.bsMonth,
    bsQuarter: params.bsQuarter,
    bsFiscalYear: params.bsFiscalYear,
    from: params.from,
    to: params.to,
  }));
  if (params.status && params.status !== 'ALL') search.append('status', params.status);
  if (params.query) search.append('query', params.query);
  if (params.all) {
    search.append('all', '1');
  } else {
    if (params.cursor) search.append('cursor', params.cursor);
    if (params.limit !== undefined) search.append('limit', String(params.limit));
  }
  const queryString = search.toString() ? `?${search.toString()}` : '';
  const payload = await fetchJson<SerialRegisterPage>(`/api/serial-log/register${queryString}`);
  const items = (payload?.items ?? payload?.data ?? []).map(parseSerialLogRow);
  // The register page renders `history`; both row aliases carry the parsed list.
  return { ...payload, items, data: items };
}

/** One product/branch opening balance for the movement window. */
export interface MovementOpeningRow {
  productId: string | null;
  branchId: string | null;
  openingQty: number;
}

/** The window's own movement totals, per product/branch. */
export interface MovementWindowTotalsRow {
  productId: string | null;
  branchId: string | null;
  receivedQty: number;
  deliveredQty: number;
  damagedQty: number;
}

export interface StockMovementRegisterQuery {
  branchId?: string;
  cursor?: string | null;
  limit?: number;
  all?: boolean;
  from?: string;
  to?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
}

export interface StockMovementRegisterPage {
  items?: TransactionLog[];
  data?: TransactionLog[];
  nextCursor?: string | null;
  hasMore?: boolean;
  opening?: MovementOpeningRow[];
  totals?: MovementWindowTotalsRow[];
  totalItems?: number;
  capped?: boolean;
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

/**
 * The movement ledger's own period read: `/api/stock-movements/register`.
 *
 * Opening balances are computed in SQL for the WHOLE window (stock on hand minus
 * every later movement), so paging or the export cap can never move them. A
 * periodless request is the coded 400 `EMPTY_WINDOW`; the periodless
 * `/api/transaction-logs` stays as it is for the dashboard and the audit trail.
 */
export async function getStockMovementRegister(
  params: StockMovementRegisterQuery = {}
): Promise<StockMovementRegisterPage> {
  const search = new URLSearchParams(buildReportingQuery({
    branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
    calendar: params.calendar,
    bsMonth: params.bsMonth,
    bsQuarter: params.bsQuarter,
    bsFiscalYear: params.bsFiscalYear,
    from: params.from,
    to: params.to,
  }));
  if (params.all) {
    search.append('all', '1');
  } else {
    if (params.cursor) search.append('cursor', params.cursor);
    if (params.limit !== undefined) search.append('limit', String(params.limit));
  }
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<StockMovementRegisterPage>(`/api/stock-movements/register${queryString}`);
}

/** One product/branch pair, valued over the resolved window. */
export interface StockValuationRow {
  productId: string;
  branchId: string;
  openingQty: number;
  receivedQty: number;
  deliveredQty: number;
  damagedQty: number;
  closingQty: number;
  closingDamagedQty: number;
}

export interface StockValuationRegisterQuery {
  branchId?: string;
  from?: string;
  to?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
}

export interface StockValuationRegisterPayload {
  rows?: StockValuationRow[];
  capped?: boolean;
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

/**
 * The stock valuation's own period read: `/api/stock-valuation/register`.
 *
 * Opening and closing quantities are computed in SQL from the authoritative
 * stock baseline, so the window owns the figures instead of a client-side
 * "latest movement day" filter. A periodless request is the coded 400
 * `EMPTY_WINDOW`.
 */
export async function getStockValuationRegister(
  params: StockValuationRegisterQuery = {}
): Promise<StockValuationRegisterPayload> {
  const search = new URLSearchParams(buildReportingQuery({
    branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
    calendar: params.calendar,
    bsMonth: params.bsMonth,
    bsQuarter: params.bsQuarter,
    bsFiscalYear: params.bsFiscalYear,
    from: params.from,
    to: params.to,
  }));
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<StockValuationRegisterPayload>(`/api/stock-valuation/register${queryString}`);
}

/** One product/branch pair of the damaged-stock matrix, read over the window. */
export interface DamagedStockRow {
  productId: string;
  branchId: string;
  /** The stock row the adjust/dispose actions act on, when the pair has one. */
  stockId: string | null;
  /** Usable quantity at the window end (stock on hand minus later movements). */
  usableQty: number;
  /** Damaged quantity at the window end (damaged stock minus later damage). */
  damagedOnHandQty: number;
  /** Units IDENTIFIED or UNDER_REVIEW inside the window. */
  identifiedQty: number;
  /** Units DISPOSED or WRITTEN_OFF inside the window. */
  disposedQty: number;
  /** Damage records still open inside the window. */
  openRecords: number;
  /** Every damage record inside the window, whatever its status. */
  recordedQty: number;
}

export interface DamagedStockRegisterQuery {
  branchId?: string;
  from?: string;
  to?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
}

export interface DamagedStockRegisterPayload {
  rows?: DamagedStockRow[];
  capped?: boolean;
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

/**
 * The damaged-stock matrix's own period read: `/api/damaged-stock/register`.
 *
 * The usable and damaged quantities are computed in SQL for the window END, and
 * the identified/disposed units for the window itself, so a BS month, quarter or
 * fiscal year moves the figures instead of a client-side date filter. A
 * periodless request is the coded 400 `EMPTY_WINDOW`.
 */
export async function getDamagedStockRegister(
  params: DamagedStockRegisterQuery = {}
): Promise<DamagedStockRegisterPayload> {
  const search = new URLSearchParams(buildReportingQuery({
    branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
    calendar: params.calendar,
    bsMonth: params.bsMonth,
    bsQuarter: params.bsQuarter,
    bsFiscalYear: params.bsFiscalYear,
    from: params.from,
    to: params.to,
  }));
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<DamagedStockRegisterPayload>(`/api/damaged-stock/register${queryString}`);
}

/** One product/branch pair of the stock audit matrix, read over the window. */
export interface StockAuditRegisterRow {
  productId: string;
  branchId: string;
  /** Book quantity at the window end (stock on hand minus later movements). */
  bookQty: number;
  /** Physical count from the latest audit INSIDE the window, else the book. */
  countedQty: number;
  /** countedQty - bookQty. */
  varianceQty: number;
  /** True when an audit submission inside the window named this pair. */
  audited: boolean;
  /** Audit submissions inside the window for this row's branch. */
  requestCount: number;
  /** Day of the branch's latest audit inside the window, or null. */
  lastRequestedAtAd: string | null;
}

/** One audit submission filed inside the resolved window. */
export interface StockAuditWindowAudit {
  id: string;
  requestNumber: string;
  branchId: string | null;
  branchName: string | null;
  status: string;
  auditRefNumber: string | null;
  discrepancyCount: number;
  requestedAtAd: string;
}

export interface StockAuditRegisterQuery {
  branchId?: string;
  from?: string;
  to?: string;
  calendar?: 'BS' | 'AD';
  bsMonth?: string;
  bsQuarter?: string;
  bsFiscalYear?: string;
}

export interface StockAuditRegisterPayload {
  rows?: StockAuditRegisterRow[];
  audits?: StockAuditWindowAudit[];
  capped?: boolean;
  /** The window the server resolved before it ran its SQL. */
  window?: ReportingWindowPayload;
}

/**
 * The physical stock audit matrix's own period read:
 * `/api/stock-audit/register`.
 *
 * Book quantities are computed in SQL for the window END (stock on hand minus
 * every later movement), and the counted quantities come from the audit
 * submissions whose request date falls INSIDE the window. A periodless request
 * is the coded 400 `EMPTY_WINDOW`.
 */
export async function getStockAuditRegister(
  params: StockAuditRegisterQuery = {}
): Promise<StockAuditRegisterPayload> {
  const search = new URLSearchParams(buildReportingQuery({
    branchId: params.branchId && params.branchId !== 'ALL' ? params.branchId : undefined,
    calendar: params.calendar,
    bsMonth: params.bsMonth,
    bsQuarter: params.bsQuarter,
    bsFiscalYear: params.bsFiscalYear,
    from: params.from,
    to: params.to,
  }));
  const queryString = search.toString() ? `?${search.toString()}` : '';
  return fetchJson<StockAuditRegisterPayload>(`/api/stock-audit/register${queryString}`);
}

/** One recorded price change, newest first. */
export interface ProductPriceHistoryEntry {
  id: string;
  field: 'COST_PRICE' | 'SELLING_PRICE';
  oldValue: number;
  newValue: number;
  changedBy: string | null;
  changedAt: string;
}

export async function getProductPriceHistory(productId: string): Promise<ProductPriceHistoryEntry[]> {
  return fetchJson(`/api/products/${encodeURIComponent(productId)}/price-history`);
}
