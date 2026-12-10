/**
 * Fixed-asset read endpoints (ASSET-1).
 *
 * `fixed_assets` left the login payload. The registers page through
 * `/api/fixed-assets/page`, the dashboard/statement/closing aggregates read
 * `/api/fixed-assets/overview`, the deployment pickers read `/available`, and a
 * panel that knows one tag/id/serial resolves it with `/lookup`.
 *
 * Branch scope is a server decision: the controller resolves the session's
 * allowed branches and the SQL applies them (`branch_id = ANY(...)`), exactly
 * like the paged shipment/customer/device reads. A PG-down demo mirror applies
 * the same scope, filters and paging rules over the operational cache.
 */
import { randomUUID } from 'node:crypto';
import { businessDateAD } from '../../../shared/businessDate';
import type { Response } from 'express';
import { assetRegister, getPgConnected, pgPool } from '../app';
import { withTransaction } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import { getUserFromReq } from '../middleware/auth';
import { allowedBranchScope } from '../middleware/branchScope';
import { logAuditEvent } from '../services/audit.service';
import { isAccountingDate, periodBounds } from '../services/accounting.service';
import { periodDepreciation } from '../../../shared/fixedAssetSchedule';
import {
  postFixedAssetAcquisitionJournal,
  postFixedAssetDepreciationJournal,
  postFixedAssetVoidJournal,
  readFixedAssetCostValue,
  readFixedAssetDepreciationPosted,
} from '../services/cpePosting.service';
import { DEPRECIATION_RUN_LOCK_SQL, JOURNAL_FIND_BY_SOURCE_SQL } from '../models/accounting.repo';
import {
  FIXED_ASSET_AVAILABLE_MAX,
  FIXED_ASSET_EXPORT_MAX,
  FIXED_ASSET_DEPRECIATION_CANDIDATES_SQL,
  FIXED_ASSET_DEPRECIATION_POSTING_EXISTS_SQL,
  FIXED_ASSET_DEPRECIATION_POSTING_INSERT_SQL,
  FIXED_ASSET_DEPRECIATION_POSTING_UPDATE_SQL,
  GL_PERIOD_STATUS_BY_KEY_SQL,
  FIXED_ASSET_SET_DEPRECIATION_SQL,
  FIXED_ASSET_BY_SOURCE_KEYS_SQL,
  FIXED_ASSET_DEPRECIATION_TOTAL_POSTED_SQL,
  GRN_CAPITALIZATION_LOCK_SQL,
  PRODUCT_ASSET_PROFILES_SQL,
  FIXED_ASSET_TRANSFER_LOCK_SQL,
  FIXED_ASSET_SET_BRANCH_SQL,
  buildFixedAssetAggregateQuery,
  buildFixedAssetAvailableQuery,
  buildFixedAssetCountQuery,
  buildFixedAssetExportQuery,
  buildFixedAssetLookupQuery,
  buildFixedAssetKeysetQuery,
  buildFixedAssetPageQuery,
  buildFixedAssetWhere,
  normalizeFixedAssetPaging,
  normalizeFixedAssetStatuses,
  type FixedAssetQueryOptions,
} from '../models/fixedAssets.repo';
import {
  ASSET_UPSERT_SQL,
  assetUpsertParams,
  FIXED_ASSET_DEPRECIATION_POSTINGS_COUNT_SQL,
  FIXED_ASSET_MARK_VOIDED_SQL,
  FIXED_ASSET_VOID_LOCK_SQL,
  SERIAL_LOG_RESTORE_ON_VOID_SQL,
  STOCK_RETURN_FROM_ASSET_SQL,
} from '../models/inventory.repo';
import { cursorTimestamp, decodeKeysetCursor, encodeKeysetCursor, keysetEnvelope, keysetLimit, keysetRowsSoFar, requireLargeTableScope } from '../utils/keysetCursor';
import { calculateFixedAssetValues } from '../../../shared/depreciation';
import { bsDateOr400 } from '../utils/bsDate';
import { generateNextDocNumberForServer } from '../services/serverDocNumber';
import { roundMoney } from '../utils/money';

interface FixedAssetTotals {
  acquisitionCost: number;
  accumulatedDepreciation: number;
  netBookValue: number;
}

interface FixedAssetClosing {
  activeCount: number;
  annualDepreciation: number;
  missingRateCount: number;
  missingRateTags: string[];
}

/** A depreciation-summary row: one master title inside one category. */
interface FixedAssetGroup {
  key: string;
  masterName: string;
  category: string;
  depreciationMethod: string;
  depreciationRatePercent: number;
  lotCount: number;
  totals: FixedAssetTotals;
}

/** Strip the register's "(Lot Qty: N)" suffix to find the master title. */
function cleanMasterName(name: unknown): string {
  const raw = String(name || '').trim();
  if (!raw) return 'Uncategorized Asset';
  return raw.replace(/\s*\(Lot Qty:\s*\d+\)/i, '').trim() || 'Uncategorized Asset';
}

const ZERO_TOTALS = (): FixedAssetTotals => ({ acquisitionCost: 0, accumulatedDepreciation: 0, netBookValue: 0 });

const todayAD = (): string => businessDateAD();

export function resolveFixedAssetScope(
  req: any,
  res: Response
): { branchId?: unknown; branchScope?: string[]; empty?: boolean } | null {
  const user = req.user;
  const branchId = req.query?.branchId;
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requested =
      typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requested && !allowed.has(requested)) {
      res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
      return null;
    }
    if (allowed.size === 0) return { empty: true };
    return requested ? { branchId: requested } : { branchScope: [...allowed] };
  }
  return { branchId };
}

function fixedAssetQueryOptions(
  req: any,
  scope: { branchId?: unknown; branchScope?: string[] }
): FixedAssetQueryOptions {
  return {
    branchId: scope.branchId,
    branchScope: scope.branchScope,
    status: req.query?.status,
    category: req.query?.category,
    assigned: req.query?.assigned === '1' || req.query?.assigned === 'true',
    assignedType: req.query?.assignedType,
    assignedLocationId: req.query?.assignedLocationId,
    query: req.query?.query,
    acquisitionFrom: req.query?.acquisitionFrom,
    acquisitionTo: req.query?.acquisitionTo,
  };
}

const faNumber = (value: unknown): number => {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
};

/** The shared rule, with the effective in-service date the registers use. */
function valuesFor(row: any, asOfDateAD: string) {
  return calculateFixedAssetValues({
    acquisitionCost: faNumber(row.acquisitionCost),
    acquisitionDateAD: String(row.placedInServiceDateAD || row.acquisitionDateAD || ''),
    asOfDateAD,
    depreciationMethod: row.depreciationMethod,
    depreciationRatePercent: faNumber(row.depreciationRatePercent),
    accumulatedDepreciation: faNumber(row.accumulatedDepreciation),
    netBookValue: faNumber(row.netBookValue),
  });
}

/**
 * Demo mirror of buildFixedAssetWhere: the same scope, status/category,
 * assigned/available, indexed search columns and in-service date window.
 */
function filterFixedAssetMirror(
  opts: FixedAssetQueryOptions,
  list: readonly any[] = assetRegister
): any[] {
  const statuses = normalizeFixedAssetStatuses(opts.status);
  const statusSet = new Set<string>(statuses);
  const scope = Array.isArray(opts.branchScope) ? new Set<string>(opts.branchScope) : null;
  const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const category =
    typeof opts.category === 'string' && opts.category.trim() && opts.category !== 'ALL'
      ? opts.category.trim()
      : '';
  const from =
    typeof opts.acquisitionFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.acquisitionFrom.trim())
      ? opts.acquisitionFrom.trim()
      : '';
  const to =
    typeof opts.acquisitionTo === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.acquisitionTo.trim())
      ? opts.acquisitionTo.trim()
      : '';

  return list
    .filter((asset) => {
      if (scope) {
        if (scope.size === 0 || !scope.has(String(asset.branchId || ''))) return false;
      } else if (opts.branchId && opts.branchId !== 'ALL' && asset.branchId !== opts.branchId) {
        return false;
      }
      if (statusSet.size > 0 && !statusSet.has(String(asset.status || '').toUpperCase())) return false;
      if (category && String(asset.category || '') !== category) return false;
      if (
        (opts.assignedType === 'CUSTOMER' || opts.assignedType === 'LOCATION') &&
        String(asset.assignedType || '').toUpperCase() !== opts.assignedType
      ) {
        return false;
      }
      if (
        typeof opts.assignedLocationId === 'string' &&
        opts.assignedLocationId.trim() &&
        opts.assignedLocationId !== 'ALL' &&
        String(asset.assignedLocationId || '') !== opts.assignedLocationId.trim()
      ) {
        return false;
      }
      if (
        opts.assigned &&
        !(
          asset.assignedType ||
          String(asset.status || '').toUpperCase() === 'ASSIGNED_TO_CUSTOMER' ||
          String(asset.status || '').toUpperCase() === 'ASSIGNED_TO_LOCATION'
        )
      ) {
        return false;
      }
      if (
        opts.available &&
        !(
          String(asset.status || '').toUpperCase() === 'ACTIVE' &&
          !asset.assignedType &&
          !asset.assignedCustomerId &&
          !asset.assignedLocationId
        )
      ) {
        return false;
      }
      const date = String(asset.placedInServiceDateAD || asset.acquisitionDateAD || '').slice(0, 10);
      if (from && (!date || date < from)) return false;
      if (to && (!date || date > to)) return false;
      if (q) {
        const hay = [
          asset.tagNumber,
          asset.name,
          asset.category,
          asset.assignedCustomerName,
          asset.invoiceNo,
          asset.supplierName,
        ]
          .map((value) => String(value || '').toLowerCase())
          .join(' ');
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.id).localeCompare(String(a.id)));
}

/** Counts + formula totals + the FY-closing diagnostics, from one row set. */
function summarizeFixedAssetRows(
  rows: readonly any[],
  asOfDateAD: string,
  byBranch = false,
  groupByMaster = false
) {
  const counts: Record<string, number> = {};
  const groupMap = new Map<string, FixedAssetGroup>();
  const totals = ZERO_TOTALS();
  const closing: FixedAssetClosing = {
    activeCount: 0,
    annualDepreciation: 0,
    missingRateCount: 0,
    missingRateTags: [],
  };
  const branchMap = new Map<string, { branchId: string; total: number; totals: FixedAssetTotals }>();

  for (const row of rows) {
    const status = String(row.status || '').toUpperCase();
    if (status) counts[status] = (counts[status] || 0) + 1;

    const cost = faNumber(row.acquisitionCost);
    const rate = faNumber(row.depreciationRatePercent);
    const values = valuesFor(row, asOfDateAD);
    totals.acquisitionCost += cost;
    totals.accumulatedDepreciation += faNumber(values.accumulatedDepreciation);
    totals.netBookValue += faNumber(values.netBookValue);

    // The closing wizard's journal uses the 15% statutory fallback for a
    // missing rate, over EVERY asset; its precondition only looks at active
    // (non-disposed, non-maintenance) rows. Preserve both rules exactly.
    closing.annualDepreciation += cost * ((rate || 15) / 100);
    if (status !== 'DISPOSED' && status !== 'MAINTENANCE') {
      closing.activeCount += 1;
      if (!rate || rate <= 0 || !row.depreciationMethod) {
        closing.missingRateCount += 1;
        if (closing.missingRateTags.length < 3) {
          closing.missingRateTags.push(String(row.tagNumber || row.id || ''));
        }
      }
    }

    if (groupByMaster) {
      const masterName = cleanMasterName(row.name);
      const category = String(row.category || '');
      const key = `${category}___${masterName}`;
      let group = groupMap.get(key);
      if (!group) {
        group = {
          key,
          masterName,
          category,
          depreciationMethod: String(row.depreciationMethod || 'STRAIGHT_LINE'),
          depreciationRatePercent: rate,
          lotCount: 0,
          totals: ZERO_TOTALS(),
        };
        groupMap.set(key, group);
      }
      group.lotCount += 1;
      group.totals.acquisitionCost += cost;
      group.totals.accumulatedDepreciation += faNumber(values.accumulatedDepreciation);
      group.totals.netBookValue += faNumber(values.netBookValue);
    }

    if (byBranch) {
      const branchId = String(row.branchId || '');
      let entry = branchMap.get(branchId);
      if (!entry) {
        entry = { branchId, total: 0, totals: ZERO_TOTALS() };
        branchMap.set(branchId, entry);
      }
      entry.total += 1;
      entry.totals.acquisitionCost += cost;
      entry.totals.accumulatedDepreciation += faNumber(values.accumulatedDepreciation);
      entry.totals.netBookValue += faNumber(values.netBookValue);
    }
  }

  return {
    total: rows.length,
    counts,
    totals,
    closing,
    ...(byBranch ? { byBranch: [...branchMap.values()] } : {}),
    ...(groupByMaster ? { groups: [...groupMap.values()] } : {}),
  };
}

/** ASSET-1: the register's paged read; `all=1` is the bounded export. */
export async function get_fixedAssetsPage(req: any, res: Response): Promise<any> {
  const scope = resolveFixedAssetScope(req, res);
  if (!scope) return;
  const opts = fixedAssetQueryOptions(req, scope);
  const exportAll = req.query?.all === '1' || req.query?.all === 'true';
  const paging = normalizeFixedAssetPaging(req.query?.page, req.query?.pageSize);
  const { cursor, limit } = req.query;
  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId: req.query?.branchId,
    dateFrom: req.query?.acquisitionFrom,
    dateTo: req.query?.acquisitionTo,
    report: true,
    table: 'fixed_assets', cursor, limit,
  })) return;
  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'fixed_assets', 2);
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The fixed-asset cursor is invalid. Reload the register and retry.' });
  }

  if (scope.empty) {
    return res.json({ data: [], page: 1, pageSize: paging.pageSize, totalItems: 0 });
  }

  if (getPgConnected()) {
    try {
      if (wantsCursor && !exportAll) {
        const size = keysetLimit(limit, paging.pageSize, 500);
        const list = buildFixedAssetKeysetQuery(
          opts,
          parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
          size
        );
        const count = buildFixedAssetCountQuery(opts);
        const [rows, totals] = await Promise.all([
          pgPool.query(list.sql, list.params as any[]),
          pgPool.query(count.sql, count.params as any[]),
        ]);
        const hasMore = rows.rows.length > size;
        const items = hasMore ? rows.rows.slice(0, size) : rows.rows;
        const last = items[items.length - 1];
        const nextCursor = hasMore && last
          ? encodeKeysetCursor(
              'fixed_assets',
              [cursorTimestamp(last.createdAt), String(last.id)],
              keysetRowsSoFar(cursor, 'fixed_assets') + items.length
            )
          : null;
        return res.json(keysetEnvelope(items, nextCursor, hasMore, {
          totalItems: Number(totals.rows[0]?.count) || 0,
        }));
      }
      const list = exportAll ? buildFixedAssetExportQuery(opts) : buildFixedAssetPageQuery(opts, paging.page, paging.pageSize);
      const count = buildFixedAssetCountQuery(opts);
      const [rows, totals] = await Promise.all([
        pgPool.query(list.sql, list.params as any[]),
        pgPool.query(count.sql, count.params as any[]),
      ]);
      let data = rows.rows;
      const truncated = exportAll && data.length > FIXED_ASSET_EXPORT_MAX;
      if (truncated) data = data.slice(0, FIXED_ASSET_EXPORT_MAX);
      res.json({
        data,
        page: exportAll ? 1 : paging.page,
        pageSize: exportAll ? data.length : paging.pageSize,
        totalItems: Number(totals.rows[0]?.count) || 0,
        ...(exportAll ? { truncated } : {}),
      });
      return;
    } catch (err: any) {
      console.error('Error paging fixed assets from DB:', err);
      return res.status(500).json({ message: 'Could not load the fixed-asset register from the database. Reload to retry.' });
    }
  }

  const matching = filterFixedAssetMirror(opts);
  if (exportAll) {
    const truncated = matching.length > FIXED_ASSET_EXPORT_MAX;
    const data = truncated ? matching.slice(0, FIXED_ASSET_EXPORT_MAX) : matching;
    return res.json({ data, page: 1, pageSize: data.length, totalItems: matching.length, truncated });
  }
  const offset = (paging.page - 1) * paging.pageSize;
  res.json({
    data: matching.slice(offset, offset + paging.pageSize),
    page: paging.page,
    pageSize: paging.pageSize,
    totalItems: matching.length,
  });
}

/**
 * Exact status counts plus formula totals. The register KPIs, the dashboard,
 * Financial Statements (`byBranch=1`) and the FY closing diagnostics read it.
 */
export async function get_fixedAssetsOverview(req: any, res: Response): Promise<any> {
  const scope = resolveFixedAssetScope(req, res);
  if (!scope) return;
  const opts = { ...fixedAssetQueryOptions(req, scope), status: undefined };
  const asOfDateAD =
    typeof req.query?.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf.trim())
      ? req.query.asOf.trim()
      : todayAD();
  const byBranch = req.query?.byBranch === '1' || req.query?.byBranch === 'true';
  const groupByMaster = req.query?.groupBy === 'master';
  const withCategories = req.query?.categories === '1' || req.query?.categories === 'true';

  if (scope.empty) {
    return res.json({
      total: 0,
      counts: {},
      totals: ZERO_TOTALS(),
      closing: { activeCount: 0, annualDepreciation: 0, missingRateCount: 0, missingRateTags: [] },
      ...(byBranch ? { byBranch: [] } : {}),
    });
  }

  if (getPgConnected()) {
    try {
      const aggregate = buildFixedAssetAggregateQuery(opts);
      const categoryAggregate = withCategories
        ? buildFixedAssetAggregateQuery({ ...opts, category: undefined })
        : null;
      const [r, categoryRows] = await Promise.all([
        pgPool.query(aggregate.sql, aggregate.params as any[]),
        categoryAggregate
          ? pgPool.query(categoryAggregate.sql, categoryAggregate.params as any[])
          : Promise.resolve({ rows: [] as any[] }),
      ]);
      res.json({
        ...summarizeFixedAssetRows(r.rows, asOfDateAD, byBranch, groupByMaster),
        ...(withCategories
          ? { categories: [...new Set(categoryRows.rows.map((row: any) => String(row.category || '')).filter(Boolean))].sort() }
          : {}),
      });
      return;
    } catch (err: any) {
      console.error('Error aggregating fixed assets from DB:', err);
      return res.status(500).json({ message: 'Could not summarise the fixed-asset register. Reload to retry.' });
    }
  }

  const mirrorRows = filterFixedAssetMirror(opts);
  res.json({
    ...summarizeFixedAssetRows(mirrorRows, asOfDateAD, byBranch, groupByMaster),
    ...(withCategories
      ? {
          categories: [
            ...new Set(
              filterFixedAssetMirror({ ...opts, category: undefined }).map((row) => String(row.category || ''))
            ),
          ]
            .filter(Boolean)
            .sort(),
        }
      : {}),
  });
}

/** Deployment pickers: the branch's ACTIVE, unassigned units (bounded). */
export async function get_fixedAssetsAvailable(req: any, res: Response): Promise<any> {
  const scope = resolveFixedAssetScope(req, res);
  if (!scope) return;
  const opts = fixedAssetQueryOptions(req, scope);
  if (scope.empty) return res.json({ data: [], truncated: false });

  if (getPgConnected()) {
    try {
      const query = buildFixedAssetAvailableQuery(opts);
      const r = await pgPool.query(query.sql, query.params as any[]);
      const truncated = r.rows.length > FIXED_ASSET_AVAILABLE_MAX;
      res.json({ data: truncated ? r.rows.slice(0, FIXED_ASSET_AVAILABLE_MAX) : r.rows, truncated });
      return;
    } catch (err: any) {
      console.error('Error reading available fixed assets from DB:', err);
      return res.status(500).json({ message: 'Could not load the assignable fixed assets. Reload to retry.' });
    }
  }

  const matching = filterFixedAssetMirror({ ...opts, available: true }).sort((a, b) =>
    String(a.tagNumber || '').localeCompare(String(b.tagNumber || '')) || String(a.id).localeCompare(String(b.id))
  );
  const truncated = matching.length > FIXED_ASSET_AVAILABLE_MAX;
  res.json({ data: truncated ? matching.slice(0, FIXED_ASSET_AVAILABLE_MAX) : matching, truncated });
}

/** Resolve one asset by id, tag number or device serial, under the branch scope. */
export async function get_fixedAssetsLookup(req: any, res: Response): Promise<any> {
  const scope = resolveFixedAssetScope(req, res);
  if (!scope) return;
  const value = { id: req.query?.id, tagNumber: req.query?.tag ?? req.query?.tagNumber, serial: req.query?.serial };
  const hasValue = [value.id, value.tagNumber, value.serial].some(
    (candidate) => typeof candidate === 'string' && candidate.trim()
  );
  if (!hasValue) {
    return res.status(400).json({ message: 'Name an asset id, tag number or device serial.' });
  }
  if (scope.empty) return res.status(404).json({ message: 'Fixed asset not found.' });

  if (getPgConnected()) {
    try {
      const query = buildFixedAssetLookupQuery(fixedAssetQueryOptions(req, scope), value);
      const r = await pgPool.query(query.sql, query.params as any[]);
      if (!r.rows.length) return res.status(404).json({ message: 'Fixed asset not found.' });
      return res.json(r.rows[0]);
    } catch (err: any) {
      console.error('Error looking up a fixed asset from DB:', err);
      return res.status(500).json({ message: 'Could not look up the fixed asset. Retry shortly.' });
    }
  }

  const row = filterFixedAssetMirror(fixedAssetQueryOptions(req, scope)).find((asset) => {
    const matchesId = value.id && String(asset.id) === String(value.id).trim();
    const matchesTag = value.tagNumber && String(asset.tagNumber) === String(value.tagNumber).trim();
    const matchesSerial = value.serial && String(asset.deviceSerial) === String(value.serial).trim();
    return Boolean(matchesId || matchesTag || matchesSerial);
  });
  if (!row) return res.status(404).json({ message: 'Fixed asset not found.' });
  res.json(row);
}

/**
 * Void a capitalization that was made by mistake. Allowed only while no
 * depreciation period has posted; the acquisition journal is mirrored and the
 * serialized unit goes back to IN_STOCK.
 */
export async function voidFixedAsset(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const assetId = String(req.params?.id || '').trim();
  if (!assetId) return res.status(400).json({ message: 'Name the asset to void.' });
  const reason = String(req.body?.reason || '').trim();
  if (!reason) return res.status(400).json({ message: 'A void reason is required.' });
  const actor = getUserFromReq(req)?.email || null;

  const result = await withTransaction(async (client) => {
    const asset = (await client.query(FIXED_ASSET_VOID_LOCK_SQL, [assetId])).rows[0];
    if (!asset) throw new ApiError(404, 'Fixed asset not found.');
    if (String(asset.status) === 'VOIDED') {
      return { asset, journal: null, alreadyVoided: true };
    }
    const posted = (await client.query(FIXED_ASSET_DEPRECIATION_POSTINGS_COUNT_SQL, [assetId])).rows[0];
    if (Number(posted?.count || 0) > 0) {
      throw new ApiError(
        409,
        `Asset ${asset.tagNumber} already has posted depreciation. Reverse those periods before voiding the capitalization.`
      );
    }
    const journal = await postFixedAssetVoidJournal(client, {
      assetId,
      tagNumber: String(asset.tagNumber),
      branchId: String(asset.branchId),
      dateAD: businessDateAD(),
      reason,
      actor,
    });

    // A serialized unit that left the shelf returns to it. Quantity-only
    // assets have no unit to restore.
    if (asset.deviceSerial && asset.productId && asset.branchId) {
      await client.query(STOCK_RETURN_FROM_ASSET_SQL, [
        String(asset.productId),
        String(asset.branchId),
        1,
        `stk-void-${assetId}`,
        Number(asset.acquisitionCost) || 0,
      ]);
      await client.query(SERIAL_LOG_RESTORE_ON_VOID_SQL, [String(asset.deviceSerial)]);
    }

    const updated = (await client.query(FIXED_ASSET_MARK_VOIDED_SQL, [assetId, actor, reason])).rows[0];
    await logAuditEvent(
      req,
      'VOID_FIXED_ASSET',
      'FIXED_ASSETS',
      `Voided capitalization of asset ${asset.tagNumber} (${assetId}): ${reason}`,
      String(asset.branchId),
      client
    );
    return { asset: updated, journal, alreadyVoided: false };
  });

  return res.json(result);
}
/**
 * POST /api/fixed-assets/depreciation — one branch's monthly NFRS run.
 *
 * The run is exact-day, not whole-month: each asset's target accumulated
 * depreciation is the schedule's cumulative value at period end (prorated from
 * its capitalisation date and stopped at its disposal day or life end), and the
 * charge is that target minus what the ledger already posted. The final period
 * therefore lands exactly on cost minus salvage and absorbs any rounding cents.
 *
 * Idempotency is two-layered: the whole branch/period holds a transaction
 * advisory lock, and each asset claims `(asset_id, gl_period_key)` in
 * `fixed_asset_depreciation_postings` before its journal. A repeat run finds the
 * claim and reports the asset as already posted; a concurrent run loses the
 * unique conflict and posts nothing, so no duplicate journal can exist.
 */
export async function postFixedAssetDepreciation(req: any, res: Response): Promise<any> {
  if (!getPgConnected()) throw new ApiError(503, 'PostgreSQL is unavailable.');
  const branchId = typeof req.body?.branchId === 'string' ? req.body.branchId.trim() : '';
  if (!branchId || branchId === 'ALL') {
    return res.status(400).json({ message: 'Name the branch whose depreciation should run.' });
  }
  const scope = allowedBranchScope(req.user);
  if (scope && !scope.has(branchId)) {
    return res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
  }
  const rawPeriod =
    typeof req.body?.periodKey === 'string' && req.body.periodKey.trim()
      ? req.body.periodKey.trim()
      : typeof req.body?.dateAD === 'string'
        ? req.body.dateAD.trim().slice(0, 7)
        : '';
  if (!rawPeriod) {
    return res.status(400).json({ message: 'Name the period to depreciate as YYYY-MM.' });
  }
  const { periodKey, startDateAD, endDateAD } = periodBounds(rawPeriod);
  const actor = getUserFromReq(req)?.email || null;

  const run = await withTransaction(async (client) => {
    // A closed period refuses the whole run before any asset is touched. The
    // journal path enforces the same rule again, so neither entry point can
    // slip a posting into a closed month.
    const periodState = (await client.query(GL_PERIOD_STATUS_BY_KEY_SQL, [periodKey, endDateAD])).rows[0];
    if (periodState && String(periodState.status).toUpperCase() !== 'OPEN') {
      throw new ApiError(409, `Accounting period ${periodKey} is closed. Reopen it before running depreciation.`);
    }

    // Serialize the same branch+month across requests before the posting
    // claim, so a concurrent run cannot pass the per-asset check together.
    await client.query(DEPRECIATION_RUN_LOCK_SQL, [`fixed-asset-depreciation:${branchId}:${periodKey}`]);

    const candidates = (
      await client.query(FIXED_ASSET_DEPRECIATION_CANDIDATES_SQL, [branchId, endDateAD])
    ).rows as any[];

    const posted: Array<{
      assetId: string;
      tagNumber: string;
      amount: number;
      journalNo: string;
      accumulatedBefore: number;
      accumulatedAfter: number;
      base: number;
      netBookValueAfter: number;
    }> = [];
    const alreadyPosted: Array<{ assetId: string; tagNumber: string }> = [];
    const skipped: Array<{ assetId: string; tagNumber: string; reason: string }> = [];
    const updates: Array<{ assetId: string; accumulated: number; netBookValue: number }> = [];

    for (const asset of candidates) {
      const assetId = String(asset.id);
      const tagNumber = String(asset.tagNumber || '');

      // A row in the Phase 1 lock table means this period is already posted;
      // rerunning must not post a second journal.
      const claimedBefore = (
        await client.query(FIXED_ASSET_DEPRECIATION_POSTING_EXISTS_SQL, [assetId, periodKey])
      ).rows[0];
      if (claimedBefore) {
        alreadyPosted.push({ assetId, tagNumber });
        continue;
      }

      const cost = await readFixedAssetCostValue(client, assetId);
      if (cost < 0.005) {
        skipped.push({ assetId, tagNumber, reason: 'no posted acquisition cost in the ledger' });
        continue;
      }

      // A disposed or written-off unit stops on its disposal date; a legacy
      // row without one uses the day it was last changed. VOIDED rows never
      // reach this query.
      const status = String(asset.status || '').toUpperCase();
      const serviceEndAD = asset.disposedDateAD
        ? String(asset.disposedDateAD).slice(0, 10)
        : status === 'DISPOSED' || status === 'WRITTEN_OFF'
          ? String(asset.updatedDateAD || '').slice(0, 10) || null
          : null;

      const values = periodDepreciation(
        {
          acquisitionCost: cost,
          salvageValuePercent: faNumber(asset.salvageValuePercent),
          depreciationMethod: asset.depreciationMethod,
          depreciationRatePercent: faNumber(asset.depreciationRatePercent),
          usefulLifeYears: faNumber(asset.usefulLifeYears) > 0 ? faNumber(asset.usefulLifeYears) : null,
          serviceStartAD: String(asset.serviceStartAD || '').slice(0, 10),
          serviceEndAD,
        },
        startDateAD,
        endDateAD
      );
      const already = await readFixedAssetDepreciationPosted(client, assetId);
      if (already > values.base + 0.005) {
        skipped.push({ assetId, tagNumber, reason: 'already at or above the depreciable base' });
        continue;
      }
      // At end of life the target is the base exactly, so this period's
      // amount absorbs any cents left by earlier period rounding.
      const target = roundMoney(Math.min(values.targetAccumulated, values.base));
      const amount = roundMoney(Math.max(0, target - already));
      if (amount < 0.005) {
        skipped.push({ assetId, tagNumber, reason: 'no further depreciation is due this period' });
        continue;
      }

      // Claim (asset, period) before the journal. Losing the unique conflict
      // means a concurrent run already posted it, so this run posts nothing.
      const claimed = (
        await client.query(FIXED_ASSET_DEPRECIATION_POSTING_INSERT_SQL, [assetId, periodKey])
      ).rows[0];
      if (!claimed) {
        alreadyPosted.push({ assetId, tagNumber });
        continue;
      }

      const journal = await postFixedAssetDepreciationJournal(client, {
        assetId,
        tagNumber,
        branchId,
        periodKey,
        dateAD: endDateAD,
        amount,
        actor,
      });
      if (!journal) continue;
      await client.query(FIXED_ASSET_DEPRECIATION_POSTING_UPDATE_SQL, [
        amount,
        journal.id,
        journal.journalNo,
        assetId,
        periodKey,
      ]);

      const accumulated = roundMoney(Math.min(already + amount, values.base));
      const netBookValue = roundMoney(Math.max(0, cost - accumulated));
      await client.query(FIXED_ASSET_SET_DEPRECIATION_SQL, [accumulated, netBookValue, assetId]);
      posted.push({
        assetId,
        tagNumber,
        amount,
        journalNo: journal.journalNo,
        accumulatedBefore: already,
        accumulatedAfter: accumulated,
        base: roundMoney(values.base),
        netBookValueAfter: netBookValue,
      });
      updates.push({ assetId, accumulated, netBookValue });
    }

    const total = roundMoney(posted.reduce((sum, entry) => sum + entry.amount, 0));
    if (posted.length > 0) {
      await logAuditEvent(
        req,
        'RUN_FIXED_ASSET_DEPRECIATION',
        'FIXED_ASSETS',
        `Posted depreciation for ${periodKey} at ${branchId}: ${posted.length} asset(s), NPR ${total.toFixed(2)} total.`,
        branchId,
        client
      );
    }
    return { posted, alreadyPosted, skipped, updates, total };
  });

  // The register reads its cached columns; keep the mirror equal to the
  // ledger immediately instead of waiting for the next cache refresh.
  for (const update of run.updates) {
    const row = assetRegister.find((asset) => String(asset.id) === update.assetId);
    if (row) {
      row.accumulatedDepreciation = update.accumulated;
      row.netBookValue = update.netBookValue;
    }
  }

  return res.status(run.posted.length > 0 ? 201 : 200).json({
    periodKey,
    branchId,
    journalDateAD: endDateAD,
    posted: run.posted,
    alreadyPosted: run.alreadyPosted,
    skipped: run.skipped,
    total: run.total,
    // The journal lines post exactly one amount per posted asset, so the
    // aggregate equals both the per-asset sum and the ledger charge.
    journalTotal: run.total,
    assetCount: run.posted.length,
    message:
      run.posted.length > 0
        ? `Posted depreciation of NPR ${run.total.toFixed(2)} for ${run.posted.length} asset(s) in ${periodKey}.`
        : run.alreadyPosted.length > 0
          ? `Depreciation for ${periodKey} was already posted for ${run.alreadyPosted.length} asset(s); nothing new was posted.`
          : run.skipped.length > 0
            ? `Nothing was posted for ${periodKey}: ${run.skipped.length} asset(s) had no depreciation due.`
            : `No eligible assets for ${periodKey}.`,
  });
}

// Re-exported for tests that pin the shared WHERE and the aggregate rules
// without hitting a database.
export { buildFixedAssetWhere, summarizeFixedAssetRows };


/**
 * Phase 3 — bulk GRN capitalization.
 *
 * One goods receipt can bring in many serialized or quantity-tracked units at
 * once. This endpoint takes the whole receipt and writes every asset, its
 * acquisition journal and its tag number inside one transaction, so a partial
 * receipt can never leave half a batch in the register.
 *
 * Identity: this repo has no separate GRN ledger (receipts are stock
 * operations / purchase invoices), so the caller's receipt number plus each
 * line's id (or serial) is the stable source key. A retry with the same
 * `grnId` returns the rows already created and creates only the missing ones;
 * the advisory lock closes the concurrent-retry race.
 *
 * Cost, useful life, salvage and method come from the product master (or an
 * explicit line override), which is exactly the profile
 * `shared/fixedAssetSchedule.ts` reads, so the assets depreciate from their
 * own capitalization date without a follow-up patch.
 */
export async function postBulkGrnCapitalization(req: any, res: Response): Promise<any> {
  try {
    if (!getPgConnected()) {
      return res.status(503).json({ message: 'Bulk GRN capitalization needs the PostgreSQL register.' });
    }
    const body = req.body || {};
    const grnId = String(body.grnId || '').trim().slice(0, 64);
    const branchId = String(body.branchId || '').trim();
    if (!grnId) return res.status(400).json({ message: 'A GRN number is required for bulk capitalization.' });
    if (!branchId) return res.status(400).json({ message: 'A branch is required for bulk capitalization.' });
    const scope = allowedBranchScope(getUserFromReq(req));
    if (scope && !scope.has(branchId)) {
      return res.status(403).json({ message: 'Forbidden: you cannot capitalize a receipt outside your branches.' });
    }
    const capitalizationDateAD = String(body.capitalizationDateAD || businessDateAD()).split('T')[0];
    if (!isAccountingDate(capitalizationDateAD)) {
      return res.status(400).json({ message: 'Capitalization date must be a real date in YYYY-MM-DD form.' });
    }
    const purchaseInvoiceDateAD = String(body.purchaseInvoiceDateAD || capitalizationDateAD).split('T')[0];
    if (!isAccountingDate(purchaseInvoiceDateAD)) {
      return res.status(400).json({ message: 'Purchase invoice date must be a real date in YYYY-MM-DD form.' });
    }
    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    if (rawLines.length === 0) return res.status(400).json({ message: 'At least one GRN line is required.' });
    if (rawLines.length > 50) return res.status(400).json({ message: 'A GRN batch is capped at 50 lines.' });

    const numberOrNull = (value: unknown, min: number, max: number): number | null => {
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric >= min && numeric <= max ? numeric : null;
    };
    const lineUnits: Array<{
      lineIndex: number;
      sourceId: string;
      serial: string | null;
      productId: string;
      quantity: number;
      unitCost: number | null;
      name: string | null;
      category: string | null;
      usefulLifeYears: number | null;
      salvageValuePercent: number | null;
      depreciationMethod: string | null;
      depreciationRatePercent: number | null;
    }> = [];
    const productIds = new Set<string>();
    for (let index = 0; index < rawLines.length; index += 1) {
      const line = rawLines[index] || {};
      const productId = String(line.productId || '').trim();
      if (!productId) return res.status(400).json({ message: `GRN line ${index + 1} is missing its product.` });
      if (!productIds.has(productId)) productIds.add(productId);
      const serials: string[] = Array.isArray(line.serials)
        ? ([...new Set(line.serials.map((serial: unknown) => String(serial || '').trim()).filter(Boolean))] as string[])
        : [];
      const quantity = serials.length > 0 ? serials.length : Math.trunc(Number(line.quantity));
      if (!Number.isInteger(quantity) || quantity < 1) {
        return res.status(400).json({ message: `GRN line ${index + 1} needs a positive quantity or serial list.` });
      }
      if (quantity > 50) return res.status(400).json({ message: `GRN line ${index + 1} is capped at 50 units.` });
      if (serials.length > 0 && Array.isArray(line.serials) && line.serials.length !== serials.length) {
        return res.status(400).json({ message: `GRN line ${index + 1} repeats a serial.` });
      }
      const lineId = String(line.lineId || `L${index + 1}`).trim().slice(0, 40) || `L${index + 1}`;
      for (let unit = 0; unit < quantity; unit += 1) {
        const serial = serials[unit] || null;
        lineUnits.push({
          lineIndex: index,
          sourceId: `GRN:${grnId}:${lineId}:${serial || `U${unit + 1}`}`.slice(0, 200),
          serial,
          productId,
          quantity: 1,
          unitCost: numberOrNull(line.unitCost, 0, 1_000_000_000),
          name: line.name ? String(line.name).slice(0, 200) : null,
          category: line.category ? String(line.category).slice(0, 120) : null,
          usefulLifeYears: numberOrNull(line.usefulLifeYears, 1, 100),
          salvageValuePercent: numberOrNull(line.salvageValuePercent, 0, 100),
          depreciationMethod: ['STRAIGHT_LINE', 'DECLINING_BALANCE', 'WRITTEN_DOWN_VALUE'].includes(
            String(line.depreciationMethod || '').toUpperCase()
          )
            ? String(line.depreciationMethod).toUpperCase()
            : null,
          depreciationRatePercent: numberOrNull(line.depreciationRatePercent ?? line.depreciationRate, 0, 100),
        });
      }
    }
    if (lineUnits.length > 200) {
      return res.status(400).json({ message: 'A GRN batch is capped at 200 capitalized units.' });
    }

    const capitalizationDateBS = await bsDateOr400(res, capitalizationDateAD);
    if (!capitalizationDateBS) return;
    const purchaseInvoiceDateBS = await bsDateOr400(res, purchaseInvoiceDateAD);
    if (!purchaseInvoiceDateBS) return;

    const actor = getUserFromReq(req)?.email || null;
    const purchaseInvoiceId = body.purchaseInvoiceId ? String(body.purchaseInvoiceId) : null;
    const created: any[] = [];
    const skipped: any[] = [];

    await withTransaction(async (client) => {
      await client.query(GRN_CAPITALIZATION_LOCK_SQL, [`GRN-CAP:${grnId}`]);
      const sourceIds = lineUnits.map((unit) => unit.sourceId);
      const existing = await client.query(FIXED_ASSET_BY_SOURCE_KEYS_SQL, ['GRN', sourceIds]);
      const existingBySource = new Map<string, any>(
        (existing.rows as any[]).map((row) => [String(row.capitalizationSourceId), row])
      );
      const profiles = await client.query(PRODUCT_ASSET_PROFILES_SQL, [[...productIds]]);
      const profileById = new Map<string, any>(
        (profiles.rows as any[]).map((row) => [String(row.id), row])
      );
      for (const productId of productIds) {
        if (!profileById.has(productId)) {
          throw new ApiError(400, `Product ${productId} was not found; nothing was capitalized.`);
        }
      }
      const invoicePosted = purchaseInvoiceId
        ? Boolean(
            (await client.query(JOURNAL_FIND_BY_SOURCE_SQL, ['PURCHASE_INVOICE', purchaseInvoiceId])).rows[0]
          )
        : false;

      for (const unit of lineUnits) {
        const duplicate = existingBySource.get(unit.sourceId);
        if (duplicate) {
          skipped.push(duplicate);
          continue;
        }
        const profile = profileById.get(unit.productId);
        const cost = Number(unit.unitCost ?? profile?.costPrice ?? 0);
        if (!Number.isFinite(cost) || cost <= 0) {
          throw new ApiError(
            400,
            `GRN line ${unit.lineIndex + 1} needs a unit cost (the product master has none).`
          );
        }
        let tagNumber: string;
        try {
          tagNumber = await generateNextDocNumberForServer('FAR', client);
        } catch (err: any) {
          // A deployment that has not configured the FAR sequence still has to
          // be able to capitalize a receipt: fall back to a deterministic tag
          // derived from the receipt, never a time/random value.
          if (err instanceof ApiError && Number(err.status) === 404) {
            tagNumber = `FAR-${grnId}-${unit.lineIndex + 1}-${unit.sourceId.split(':').pop()}`.slice(0, 100);
          } else {
            throw err;
          }
        }
        const method = [String(profile?.depreciationMethod || '').toUpperCase(), String(unit.depreciationMethod || '')]
          .find((value) => ['STRAIGHT_LINE', 'DECLINING_BALANCE', 'WRITTEN_DOWN_VALUE'].includes(value)) || 'STRAIGHT_LINE';
        const rate = numberOrNull(profile?.depreciationRate, 0, 100) ?? unit.depreciationRatePercent ?? 15;
        const usefulLifeYears = numberOrNull(profile?.usefulLifeYears, 1, 100) ?? unit.usefulLifeYears;
        const salvageValuePercent = numberOrNull(profile?.salvageValuePercent, 0, 100) ?? unit.salvageValuePercent;
        const newAsset: Record<string, any> = {
          id: `ast-${randomUUID()}`,
          tagNumber,
          name: unit.name || String(profile?.name || 'Fixed Asset'),
          category: unit.category || String(profile?.category || 'Fixed Asset'),
          branchId,
          acquisitionDateAD: capitalizationDateAD,
          acquisitionDateBS: capitalizationDateBS,
          purchaseInvoiceDateAD,
          purchaseInvoiceDateBS,
          capitalizationDateAD,
          capitalizationDateBS,
          placedInServiceDateAD: capitalizationDateAD,
          placedInServiceDateBS: capitalizationDateBS,
          acquisitionCost: cost,
          depreciationMethod: method,
          depreciationRatePercent: rate,
          usefulLifeYears,
          salvageValuePercent,
          accumulatedDepreciation: 0,
          netBookValue: cost,
          status: 'ACTIVE',
          supplierName: body.supplierName ? String(body.supplierName) : '',
          invoiceNo: body.invoiceNo ? String(body.invoiceNo) : '',
          purchaseInvoiceId,
          productId: unit.productId,
          deviceSerial: unit.serial,
          capitalizationSourceType: 'GRN',
          capitalizationSourceId: unit.sourceId,
          capitalizationIdempotencyKey: unit.sourceId,
        };
        await client.query(ASSET_UPSERT_SQL, assetUpsertParams(newAsset));
        await postFixedAssetAcquisitionJournal(client, {
          assetId: String(newAsset.id),
          tagNumber,
          branchId,
          dateAD: capitalizationDateAD,
          cost,
          purchaseInvoiceId,
          purchaseInvoiceNumber: body.purchaseInvoiceNumber ? String(body.purchaseInvoiceNumber) : null,
          invoicePosted,
          supplierId: body.supplierId ? String(body.supplierId) : null,
          supplierName: newAsset.supplierName || null,
          paymentMethod: body.paymentMethod ? String(body.paymentMethod) : null,
          actor,
        });
        created.push({
          id: newAsset.id,
          tagNumber,
          name: newAsset.name,
          serial: unit.serial,
          acquisitionCost: cost,
          usefulLifeYears,
          salvageValuePercent,
          capitalizationDateAD,
          capitalizationDateBS,
        });
      }
    });

    await logAuditEvent(
      req,
      'CAPITALIZE_GRN_ASSETS',
      'FIXED_ASSETS',
      `Capitalized GRN ${grnId}: ${created.length} new asset(s), ${skipped.length} already existed, at branch ${branchId}`
    );
    res.status(created.length > 0 ? 201 : 200).json({
      grnId,
      branchId,
      capitalizationDateAD,
      created,
      skipped,
      createdCount: created.length,
      skippedCount: skipped.length,
      total: created.length + skipped.length,
    });
  } catch (err: any) {
    const { status, message } = (() => {
      if (err instanceof ApiError) return { status: err.status, message: err.message };
      return { status: 500, message: 'Bulk GRN capitalization failed; nothing was written.' };
    })();
    if (status >= 500) console.error('Error capitalizing GRN assets:', err);
    res.status(status).json({ message });
  }
}


/**
 * Phase 3 — branch transfer.
 *
 * History semantics: the accumulated depreciation and the posting rows are
 * facts about the asset, not about a branch, so they stay exactly as posted.
 * Only `branch_id` moves. Past journals remain attributed to the branch that
 * earned them; every later depreciation, disposal or acquisition-adjacent
 * posting uses the new branch. A transfer therefore never re-credits a prior
 * period or rewrites a journal, and the month-end run simply picks the asset
 * up under its new branch.
 *
 * Idempotent: moving the asset to the branch it already sits in is a no-op.
 * The row is locked FOR UPDATE, so two concurrent transfers cannot interleave.
 */
export async function postFixedAssetTransfer(req: any, res: Response): Promise<any> {
  try {
    if (!getPgConnected()) {
      return res.status(503).json({ message: 'Asset transfers need the PostgreSQL register.' });
    }
    const id = String(req.params.id || '');
    const targetBranchId = String(req.body?.branchId || '').trim();
    if (!targetBranchId) return res.status(400).json({ message: 'A target branch is required.' });
    const scope = allowedBranchScope(getUserFromReq(req));
    if (scope) {
      if (!scope.has(targetBranchId)) {
        return res.status(403).json({ message: 'Forbidden: the target branch is outside your branches.' });
      }
    }
    let result: any = null;
    let refusal: { status: number; message: string } | null = null;
    await withTransaction(async (client) => {
      const row = (await client.query(FIXED_ASSET_TRANSFER_LOCK_SQL, [id])).rows[0];
      if (!row) {
        refusal = { status: 404, message: 'Fixed asset not found.' };
        return;
      }
      if (scope && !scope.has(String(row.branchId))) {
        refusal = { status: 403, message: 'Forbidden: this asset is outside your branches.' };
        return;
      }
      const status = String(row.status || '').toUpperCase();
      if (status === 'VOIDED') {
        refusal = { status: 409, message: 'A voided asset cannot be transferred.' };
        return;
      }
      if (status === 'DISPOSED' || status === 'WRITTEN_OFF') {
        refusal = {
          status: 409,
          message: 'Reverse the disposal before transferring this asset to another branch.',
        };
        return;
      }
      const fromBranchId = String(row.branchId || '');
      if (fromBranchId !== targetBranchId) {
        await client.query(FIXED_ASSET_SET_BRANCH_SQL, [targetBranchId, id]);
      }
      result = {
        ...row,
        branchId: targetBranchId,
        transferredFrom: fromBranchId,
        moved: fromBranchId !== targetBranchId,
      };
    });
    if (refusal) return res.status((refusal as any).status).json({ message: (refusal as any).message });
    await logAuditEvent(
      req,
      'TRANSFER_FIXED_ASSET',
      'FIXED_ASSETS',
      `Transferred Fixed Asset #${result?.tagNumber || id} from ${result?.transferredFrom || '?'} to ${targetBranchId}`
    );
    res.json(result);
  } catch (err: any) {
    const status = err instanceof ApiError ? err.status : 500;
    if (status >= 500) console.error('Error transferring fixed asset:', err);
    res.status(status).json({ message: status >= 500 ? 'Asset transfer failed; nothing changed.' : err.message });
  }
}
