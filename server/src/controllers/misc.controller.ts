/**
 * Misc controller — HTTP orchestration for the misc domain.
 * Routes forward here; every handler returns a promise whose rejection is
 * forwarded to the central error middleware by the route forwarder.
 * Response bodies and status codes are preserved verbatim from the
 * original route handlers.
 */
import { resolveRuntimeTarget } from '../../../scripts/dbTarget.mjs';
import { businessDateAD } from '../../../shared/businessDate';
import type { Request, Response } from 'express';
import { ensurePostgresConnection, getPgConnected, pgPool, transactionLogs, approvalRequests, setApprovalRequests, withPrepended, logAuditEvent, getUserFromReq, withTransaction, withConnection, products, inventoryStock, setInventoryStock, withAppended, setTransactionLogs, shipments, branches, customerDeviceRecords, serialLogs, setSerialLogs, auditTrail, permissionMatrix, userPermissionOverrides, userPermissionSetGrants } from '../app';
import { classifyDbFailure, noteDbFailure } from '../../db';
import { effectivePermission } from '../services/permissionOverrides.service';
import { ApprovalRequest, AuditLog, CustomerDeviceRecord, TransactionLog } from '../../../client/src/types';
import { todayBs } from '../utils/bsDate';
import { recordEmployeeStockLossInTransaction } from '../models/employeeStock.repo';
import {
  DB_STATUS_PROBE_SQL,
  buildAuditTrailQuery,
  AUDIT_TRAIL_DEFAULT_LIMIT,
  AUDIT_TRAIL_MAX_LIMIT,
  buildTransactionLogQuery,
  buildTransactionLogCountQuery,
  TXN_LOG_LEGACY_LIMIT,
  TXN_LOG_EXPORT_CAP,
  buildApprovalRequestQuery,
  AR_INSERT_SQL,
  arInsertParams,
  AR_FIND_BY_ID_SQL,
  AR_FIND_BY_ANY_ID_SQL,
  AR_COUNT_SQL,
  AR_CLOSE_OUT_SQL,
  arCloseOutParams,
  AR_APPROVE_SQL,
  AR_SHIPMENT_CANCEL_SQL,
  AR_SHIPMENT_RESTORE_SOURCE_SQL,
  AR_SHIPMENT_RELEASE_DEST_SQL,
  CDR_SET_STATUS_SQL,
  AUDIT_RECONCILE_LOCK_STOCK_SQL,
  AUDIT_RECONCILE_STOCK_SQL,
  auditReconcileStockParams,
} from '../models/misc.repo';
import {
  shipmentReceivedQty,
  shipmentQtySent,
  SHIPMENT_UNDO_RECEIVE_STOCK_SQL,
  SHIPMENT_UNDO_RECEIVE_UPDATE_SQL,
  SHIPMENT_FIND_CANDIDATES_SQL,
} from '../models/shipments.repo';
import { lockStockForUpdate, SERIAL_LOG_SYNC_ON_CDR_SQL, serialLogCdrSyncParams } from '../models/inventory.repo';
import { serialStatusForCdrStatus, cdrHistoryEntry, flipSerialMirror, isLegacyCdrStatus } from '../services/cdrSerialSync';
import { collectCpeFixedAsset } from '../services/cpeAssetLifecycle.service';
import { resolveTransferUnitCost, reverseTransferJournal } from '../services/transferPosting.service';
import { postStockValueJournal } from '../services/stockPosting.service';
import { ApiError } from '../errors/ApiError';
import { decodeKeysetCursor, encodeKeysetCursor, cursorTimestamp, keysetEnvelope, keysetLimit, requireLargeTableScope } from '../utils/keysetCursor';
/** Forwarded from misc.routes.ts (get_status). */
export async function get_status(req: any, res: Response): Promise<any> {
let isConnected = await ensurePostgresConnection();
  let errorDetails = '';
  let tableCount = 0;

  if (isConnected) {
    try {
      const testRes: any = await withConnection((client: any) => client.query(DB_STATUS_PROBE_SQL));
      isConnected = true;
      // ensurePostgresConnection already recorded the success and closed the
      // breaker; no request handler writes the flag directly (OPS-1).
      tableCount = parseInt(testRes.rows[0]?.tables || '0', 10);
    } catch (err: any) {
      isConnected = false;
      noteDbFailure(classifyDbFailure(err, true));
      errorDetails = err?.message || 'Failed to connect to PostgreSQL server';
    }
  }

  res.json({
    isConnected,
    host: resolveRuntimeTarget().host,
    port: resolveRuntimeTarget().port,
    database: resolveRuntimeTarget().database,
    user: resolveRuntimeTarget().user,
    tableCount,
    errorDetails,
  });

}

/** Forwarded from misc.routes.ts (get_auditTrail). */
export async function get_auditTrail(req: any, res: Response): Promise<any> {
const { branchId, serial, limit, cursor, keyset, from, to } = req.query;
  const user = (req as any).user;
  const wantsKeyset = cursor !== undefined || keyset === '1' || keyset === 'true';
  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'audit_logs', 2);
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The audit cursor is invalid. Reload the list and retry.' });
  }
  if (wantsKeyset && !requireLargeTableScope(res, {
    branchId, dateFrom: from, dateTo: to, report: true,
  })) return;
  // Branch scoping, same contract as the serial log: non-global roles read only
  // their own/allowed branches, and may not ask for someone else's.
  let branchScope: string[] | undefined;
  let globalBranchId: unknown;
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requestedBranchId = typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requestedBranchId && !allowed.has(requestedBranchId)) {
      res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
      return;
    }
    if (allowed.size === 0) {
      res.json([]);
      return;
    }
    branchScope = requestedBranchId ? [requestedBranchId] : [...allowed];
  } else {
    globalBranchId = branchId;
  }
  // A serial's whole history is the point of this read, so the cap is a
  // safety bound, not a page size.
  const take = Math.min(AUDIT_TRAIL_MAX_LIMIT, Math.max(1, Number(limit) || AUDIT_TRAIL_DEFAULT_LIMIT));
  const term = typeof serial === 'string' ? serial.trim() : '';
  if (getPgConnected()) {
    const size = wantsKeyset ? keysetLimit(limit, 50, AUDIT_TRAIL_MAX_LIMIT) : take;
    const { sql, params } = buildAuditTrailQuery(
      branchScope ?? globalBranchId,
      size + (wantsKeyset ? 1 : 0),
      term,
      parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
      from,
      to
    );
    const r = await pgPool.query(sql, params);
    if (wantsKeyset) {
      const hasMore = r.rows.length > size;
      const items = hasMore ? r.rows.slice(0, size) : r.rows;
      const last = items[items.length - 1];
      const nextCursor = hasMore && last
        ? encodeKeysetCursor('audit_logs', [cursorTimestamp(last.timestampAD), String(last.id)])
        : null;
      return res.json(keysetEnvelope(items, nextCursor, hasMore));
    }
    res.json(r.rows);
    return;
  }
  // Demo mode: filter the in-memory mirror with the same semantics.
  const needle = term.toLowerCase();
  const scope = branchScope ? new Set(branchScope) : null;
  const rows = (auditTrail || []).filter((row) => {
    if (scope && !scope.has(String(row.branchId || ''))) return false;
    if (!scope && globalBranchId && globalBranchId !== 'ALL' && row.branchId !== globalBranchId) return false;
    return !needle || String(row.details || '').toLowerCase().includes(needle);
  });
  res.json(rows.slice(0, take));

}

/**
 * Transaction-log read for the self-fetching screens (Dashboard recent
 * activity, Audit Trail, Stock Movement Ledger).
 *
 * Modes:
 *   ?page=N&pageSize=M  → `{ data, page, pageSize, totalItems, capped }`
 *   ?all=1              → one bounded envelope for CSV/ledger (TXN_LOG_EXPORT_CAP)
 *   neither             → legacy bare array, capped at TXN_LOG_LEGACY_LIMIT
 *
 * Branch scope is a server decision, matching the audit-trail and serial-log
 * reads: a non-global account may name one of its own branches, and omitting
 * the parameter means "all branches I may read", never "every branch".
 */
export async function get_transactionLogs(req: any, res: Response): Promise<any> {
  const { branchId, productId, dateFromAD, dateToAD, page, pageSize, all, order } = req.query;
  const user = (req as any).user;
  const wantsPaged = page !== undefined || pageSize !== undefined || all === '1';
  const emptyEnvelope = { data: [] as TransactionLog[], page: 1, pageSize: 0, totalItems: 0, capped: false };

  let branchScope: string[] | undefined;
  let globalBranchId: unknown;
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requestedBranchId =
      typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requestedBranchId && !allowed.has(requestedBranchId)) {
      res.status(403).json({ message: 'Forbidden: this account is not authorized for the requested branch.' });
      return;
    }
    if (allowed.size === 0) {
      res.json(wantsPaged ? emptyEnvelope : []);
      return;
    }
    branchScope = requestedBranchId ? [requestedBranchId] : [...allowed];
  } else {
    globalBranchId = branchId;
  }

  const orderDir: 'asc' | 'desc' = order === 'asc' ? 'asc' : 'desc';
  const opts = {
    branchScope,
    branchId: branchScope ? undefined : globalBranchId,
    productId,
    dateFromAD,
    dateToAD,
    order: orderDir,
  };

  if (getPgConnected()) {
    try {
      if (wantsPaged) {
        const n = Math.max(1, Number(page) || 1);
        const size = Math.max(1, Math.min(500, Number(pageSize) || 50));
        const countQ = buildTransactionLogCountQuery(opts);
        const countR = await pgPool.query(countQ.sql, countQ.params);
        const totalItems = Number(countR.rows[0]?.count || 0);
        const exportAll = all === '1';
        const take = exportAll ? Math.min(TXN_LOG_EXPORT_CAP, totalItems) : size;
        const listQ = buildTransactionLogQuery({
          ...opts,
          pageSize: take,
          offset: exportAll ? 0 : (n - 1) * size,
        });
        const r = await pgPool.query(listQ.sql, listQ.params);
        return res.json({
          data: r.rows,
          page: exportAll ? 1 : n,
          pageSize: exportAll ? r.rows.length : size,
          totalItems,
          capped: exportAll && totalItems > r.rows.length,
        });
      }
      const { sql, params } = buildTransactionLogQuery({ ...opts, limit: TXN_LOG_LEGACY_LIMIT });
      const r = await pgPool.query(sql, params);
      res.json(r.rows);
      return;
    } catch (err) {
      console.error('Error fetching transaction logs from DB:', err);
    }
  }

  // Demo/fallback mode: apply the same scope, ordering, count and paging to
  // the in-memory mirror.
  let list = [...transactionLogs];
  const scope = branchScope ? new Set(branchScope) : null;
  if (scope) {
    list = list.filter((t) => scope.has(String(t.branchId || '')));
  } else if (globalBranchId && globalBranchId !== 'ALL') {
    list = list.filter((t) => t.branchId === globalBranchId);
  }
  if (productId && productId !== 'ALL') {
    list = list.filter((t) => t.productId === productId);
  }
  const from = typeof dateFromAD === 'string' ? dateFromAD.trim() : '';
  const to = typeof dateToAD === 'string' ? dateToAD.trim() : '';
  if (from) list = list.filter((t) => String(t.timestampAD || '').slice(0, 10) >= from);
  if (to) list = list.filter((t) => String(t.timestampAD || '').slice(0, 10) <= to);
  list.sort((a, b) => {
    const cmp = String(a.timestampAD || '').localeCompare(String(b.timestampAD || '')) ||
      String(a.id || '').localeCompare(String(b.id || ''));
    return orderDir === 'asc' ? cmp : -cmp;
  });

  if (wantsPaged) {
    const n = Math.max(1, Number(page) || 1);
    const size = Math.max(1, Math.min(500, Number(pageSize) || 50));
    const exportAll = all === '1';
    const take = exportAll ? Math.min(TXN_LOG_EXPORT_CAP, list.length) : size;
    const offset = exportAll ? 0 : (n - 1) * size;
    const data = list.slice(offset, offset + take);
    return res.json({
      data,
      page: exportAll ? 1 : n,
      pageSize: exportAll ? data.length : size,
      totalItems: list.length,
      capped: exportAll && list.length > data.length,
    });
  }
  res.json(list.slice(0, TXN_LOG_LEGACY_LIMIT));
}

/** Forwarded from misc.routes.ts (get_approvalRequests). */
export async function get_approvalRequests(req: any, res: Response): Promise<any> {
const { branchId, status } = req.query;
  if (getPgConnected()) {
    try {
      const { sql, params } = buildApprovalRequestQuery(branchId, status);
      const r = await pgPool.query(sql, params);
      res.json(r.rows);
      return;
    } catch (err) {
      console.error('Error fetching approval requests from DB:', err);
    }
  }

  let list = approvalRequests;
  if (branchId && branchId !== 'ALL') {
    list = list.filter((r) => r.branchId === branchId);
  }
  if (status && typeof status === 'string' && status !== 'ALL') {
    list = list.filter((r) => r.status === status);
  }
  res.json(list);

}

/** Forwarded from misc.routes.ts (post_approvalRequests). */
export async function post_approvalRequests(req: any, res: Response): Promise<any> {
try {
    const count = getPgConnected()
      ? Number((await pgPool.query(AR_COUNT_SQL)).rows[0]?.count) || 0
      : approvalRequests.length;
    const requestNumber = req.body.requestNumber || `APR-2083-${(count + 1).toString().padStart(3, '0')}`;

    const newRequest: ApprovalRequest = {
      id: `apr-${Date.now()}`,
      requestNumber,
      ...req.body,
      status: 'PENDING',
      requestedAtAD: new Date().toISOString(),
      requestedAtBS: todayBs(), // C4: from bs_day_records cache
    };

    // The dead CPE vocabulary must not enter the approval queue either: an
    // approver would otherwise execute a DISCONNECTED/RETURNED transition the
    // direct route now refuses. Refuse it at submission, before any row exists.
    if (newRequest.type === 'CUSTOMER_DEVICE_STATUS' && isLegacyCdrStatus(newRequest.requestedStatus)) {
      return res.status(400).json({
        message: `${String(newRequest.requestedStatus).toUpperCase()} is a legacy read-only status. Use ROUTER_COLLECTED for a collection or REFUND/IN_STOCK for a return.`,
      });
    }

    // Persist the complete approval snapshot, including auditData, before it
    // enters the process-local queue. An approval handled after a restart must
    // read the same variance payload from PostgreSQL, not depend on this
    // process still holding the object.
    setApprovalRequests(withPrepended(approvalRequests, newRequest));
    if (getPgConnected()) {
      await pgPool.query(AR_INSERT_SQL, arInsertParams(newRequest));
    }

    // Log in Audit Trail
    const isTransferCancel = newRequest.type === 'CANCEL_TRANSFER' || newRequest.type === 'CANCEL_IN_TRANSIT_TRANSFER' || newRequest.type === 'CANCEL_RECEIVE_TRANSFER';
    const isStockAudit = newRequest.type === 'STOCK_AUDIT_RECONCILIATION';
    let logModule: AuditLog['module'] = 'OPERATIONS';
    let logDetails = `Submitted approval request #${newRequest.requestNumber} for ${newRequest.customerName} (${newRequest.deviceSerial}) status change to ${newRequest.requestedStatus}`;

    if (isTransferCancel) {
      logModule = 'BRANCH_OPERATIONS';
      logDetails = `Submitted approval request #${newRequest.requestNumber} to cancel in-transit transfer ${newRequest.customerName} (${newRequest.deviceSerial}) at ${newRequest.branchName || newRequest.branchId}. Reason: ${newRequest.reason}`;
    } else if (isStockAudit) {
      logModule = 'INVENTORY_AUDIT';
      logDetails = `Submitted Physical Stock Count Audit authorization request #${newRequest.requestNumber} for ${newRequest.branchName || newRequest.branchId} (${newRequest.auditData?.discrepancyCount || 0} variance items, Net Impact: NPR ${(newRequest.auditData?.netValueVariance || 0).toLocaleString()}). Reason: ${newRequest.reason}`;
    }

    await logAuditEvent(req, 'APPROVAL_REQUEST_SUBMITTED', logModule, logDetails, newRequest.branchId);
    res.status(201).json(newRequest);
  } catch (err: any) {
    console.error('Error creating approval request:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from misc.routes.ts (post_process). */
export async function post_process(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const { status, approverUser, rejectionReason } = req.body; // status: 'APPROVED' | 'REJECTED'

    let request = approvalRequests.find((r) => r.id === id);
    if (getPgConnected() && !request) {
      const r = await pgPool.query(AR_FIND_BY_ID_SQL, [id]);
      if (r.rows.length > 0) request = r.rows[0];
    }
    if (!request) return res.status(404).json({ message: 'Approval request not found' });

    const currentU = getUserFromReq(req);

    // Legacy requests could predate the vocabulary cleanup (or be replayed
    // after it). An APPROVED legacy transition is refused before either the
    // request object, the queue row or the device moves; rejecting such a
    // request stays possible so the queue can always be cleared.
    if (
      status !== 'REJECTED' &&
      request.type === 'CUSTOMER_DEVICE_STATUS' &&
      isLegacyCdrStatus(request.requestedStatus)
    ) {
      return res.status(400).json({
        message: `${String(request.requestedStatus).toUpperCase()} is a legacy read-only status. Use ROUTER_COLLECTED for a collection or REFUND/IN_STOCK for a return.`,
      });
    }

    // A custody write-off is a ledger movement against a person; there is no
    // mirror-only version of that, so the approval refuses rather than marking
    // itself approved and writing nothing.
    if (request.type === 'CUSTODY_LOSS' && status !== 'REJECTED' && !getPgConnected()) {
      return res.status(503).json({
        message: 'Approving a custody loss needs PostgreSQL; no write-off was recorded.',
      });
    }

    request.status = status;
    request.processedByEmail = approverUser?.email || currentU.email;
    request.processedByName = approverUser?.name || currentU.name;
    request.processedByRole = approverUser?.role || currentU.role;
    request.processedAtAD = new Date().toISOString();
    request.processedAtBS = todayBs(); // C4: from bs_day_records cache

    if (status === 'REJECTED') {
      request.rejectionReason = rejectionReason || 'Request rejected by administrator';

      if (getPgConnected()) {
        await withTransaction(async (client) => {
          await client.query(AR_CLOSE_OUT_SQL, arCloseOutParams(request));
        });
      }

      await logAuditEvent(req, 'APPROVAL_REQUEST_REJECTED', 'OPERATIONS', `Rejected approval request #${request.requestNumber} for ${request.customerName} (${request.deviceSerial}): ${request.rejectionReason}`, request.branchId);
      res.json({ request, message: 'Approval request rejected successfully' });
      return;
    }

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        await client.query(AR_APPROVE_SQL, [status, request.processedByEmail, request.processedByName, request.processedByRole, request.processedAtBS, id]);

        // A custody loss is executed where it was reported: the holder named in
        // the request loses the units, with the reason the report carried. The
        // manager's approval IS the write-off, which is why `custody-writeoff`
        // is the operation that opens this path.
        if (request.type === 'CUSTODY_LOSS' && status === 'APPROVED') {
          // The approval role list is not the stock control: executing a
          // write-off moves units, so the approver must hold `custody-writeoff`
          // (false for FIELD_TECHNICIAN, FRONT_DESK and AUDITOR). A branch
          // manager who may process approvals but not write stock off gets 403.
          const mayWriteOff = effectivePermission(
            currentU,
            'custody-writeoff',
            permissionMatrix,
            userPermissionOverrides,
            userPermissionSetGrants
          );
          const mayDeploy = effectivePermission(
            currentU,
            'stock-deploy',
            permissionMatrix,
            userPermissionOverrides,
            userPermissionSetGrants
          );
          if (!mayWriteOff || !mayDeploy) {
            throw new ApiError(
              403,
              'Forbidden: executing a custody write-off needs the custody-writeoff and stock-deploy operations.'
            );
          }
          const audit = (typeof request.auditData === 'string'
            ? JSON.parse(request.auditData || '{}')
            : request.auditData || {}) as any;
          const employeeId = String(request.targetId || audit.employeeId || '');
          const productId = String(audit.productId || '');
          const quantity = Math.trunc(Number(audit.quantity) || 0);
          const serials = Array.isArray(audit.serials) ? audit.serials.map(String) : [];
          if (!employeeId || !productId || quantity <= 0) {
            throw new ApiError(409, 'This loss report is missing the holder, product or quantity; it cannot be executed.');
          }
          try {
            await recordEmployeeStockLossInTransaction(client, {
              employeeId,
              productId,
              branchId: String(request.branchId || ''),
              quantity,
              workOrderId: null,
              reason: request.reason,
              actor: String(request.processedByEmail || currentU.email || 'approval'),
              serials,
              // A reported serial may already be gone; the movement is what the
              // report named, so an unheld serial must not block the write-off
              // of the quantity the manager approved.
              strictSerials: false,
            });
          } catch (error: any) {
            throw new ApiError(409, error?.message || 'The custody write-off was refused.');
          }
        }

        // IF APPROVED: execute the requested status change on customer device record
        if (request.type === 'CUSTOMER_DEVICE_STATUS') {
          const targetStatus = String(request.requestedStatus || '').trim().toUpperCase();
          const isCollection = targetStatus === 'ROUTER_COLLECTED';

          await client.query(CDR_SET_STATUS_SQL, [targetStatus, request.targetId || '', request.deviceSerial || '']);

          // Sync the Serial Log Register with the approved status change:
          // collecting/refunding a device must free its register unit from
          // CUSTOMER_ASSIGNED, or the register's status filter disagrees
          // with the customer directory forever (CDR↔serial_log audit).
          const approvedSerialStatus = serialStatusForCdrStatus(targetStatus);
          if (approvedSerialStatus && (request.deviceSerial || '').trim()) {
            await client.query(
              SERIAL_LOG_SYNC_ON_CDR_SQL,
              serialLogCdrSyncParams({
                status: approvedSerialStatus,
                customerId: request.customerCode || null,
                customerName: request.customerName || null,
                branchId: request.branchId || null,
                historyEntry: cdrHistoryEntry(
                  approvedSerialStatus,
                  request.requestNumber,
                  businessDateAD(),
                  `Approved ${request.requestNumber}: CPE status ${request.currentStatus} → ${targetStatus}`
                ),
                deviceSerial: request.deviceSerial,
              })
            );
          }

          // CPE-3/D1: the fixed asset is the dedupe key, so an approval
          // collection and the asset-unassign screen cannot credit the same
          // return twice. One service owns the asset rule; legacy CPE rows
          // without a linked asset keep the request-keyed credit.
          if (request.restockQtyOnApproval || isCollection) {
            const fallbackProduct = products.find(
              (p) => p.name.toLowerCase() === request.productName?.toLowerCase()
            );
            const collected = await collectCpeFixedAsset({
              client,
              cpeId: request.targetId,
              deviceSerial: request.deviceSerial,
              requestNumber: request.requestNumber,
              todayAD: businessDateAD(),
              todayBS: todayBs(),
              branchId: request.branchId,
              products,
              fallbackProduct,
              allowUnlinkedRestock: true,
              changeType: 'PULLOUT',
              actor: getUserFromReq(req)?.email || null,
            });
            if (collected.ledger) {
              const stockRow = inventoryStock.find(
                (s) => s.productId === collected.ledger!.productId && s.branchId === collected.ledger!.branchId
              );
              if (stockRow) {
                stockRow.quantityOnHand = collected.ledger.quantityAfter;
                stockRow.lastUpdated = new Date().toISOString();
              } else {
                setInventoryStock(
                  withAppended(inventoryStock, {
                    id: `stk-${collected.ledger.branchId.toLowerCase()}-${collected.ledger.productId}`,
                    productId: collected.ledger.productId,
                    branchId: collected.ledger.branchId,
                    quantityOnHand: collected.ledger.quantityAfter,
                    damagedQty: 0,
                    reservedQty: 0,
                    incomingQty: 0,
                    lastUpdated: new Date().toISOString(),
                  })
                );
              }
              setTransactionLogs(withPrepended(transactionLogs, collected.ledger));
            }
          }
        }

        // IF APPROVED: Cancel In-Transit Transfer
        if (
          request.type === 'CANCEL_TRANSFER' ||
          request.type === 'CANCEL_IN_TRANSIT_TRANSFER' ||
          request.type === 'CANCEL_RECEIVE_TRANSFER' ||
          (request.type && request.type.toUpperCase().includes('CANCEL_TRANSFER'))
        ) {
          const targetId = (request.targetId || request.shipmentData?.shipmentId || '').trim();
          const code1 = (request.deviceSerial || '').trim().toUpperCase();
          const code2 = (request.customerName || '').trim().toUpperCase();
          const code3 = (request.shipmentData?.trackingCode || '').trim().toUpperCase();

          // PostgreSQL is the only source when connected: the approval must
          // act on the live shipment row, not a mirror copy that another
          // instance may already have received or cancelled.
          const idCandidates = [targetId].filter(Boolean);
          const codeCandidates = [code1, code2, code3, targetId.toUpperCase()].filter(Boolean);
          let sh: any;
          if (getPgConnected()) {
            const found = await client.query(SHIPMENT_FIND_CANDIDATES_SQL, [idCandidates, codeCandidates]);
            sh = found.rows[0];
            if (sh && typeof sh.items === 'string') sh.items = JSON.parse(sh.items);
          } else {
            sh = shipments.find(
              (s) =>
                (targetId && s.id === targetId) ||
                (code1 && s.trackingCode && s.trackingCode.trim().toUpperCase() === code1) ||
                (code2 && s.trackingCode && s.trackingCode.trim().toUpperCase() === code2) ||
                (code3 && s.trackingCode && s.trackingCode.trim().toUpperCase() === code3) ||
                (targetId && s.trackingCode && s.trackingCode.trim().toUpperCase() === targetId.toUpperCase())
            );
          }

          // A CANCEL_RECEIVE_TRANSFER approval on a RECEIVED/DISCREPANCY shipment
          // undoes the receipt (destination stock reversed, shipment back
          // In-Transit). Every other cancel type keeps the original in-transit
          // semantics: RECEIVED/DELIVERED shipments are never touched.
          const undoReceive =
            !!sh &&
            request.type === 'CANCEL_RECEIVE_TRANSFER' &&
            (sh.status === 'RECEIVED' || sh.status === 'DISCREPANCY');
          if (undoReceive && sh) {
            const destBranchObj = branches.find((b) => b.id === sh.destinationBranchId || b.code === sh.destinationBranchId);
            const destBranchId = destBranchObj?.id || sh.destinationBranchId;
            const undoDateAD = businessDateAD();
            // Finding 6: the destination rows are locked in ONE query, ordered
            // by product_id, so this approval cannot deadlock against a dispatch
            // or receipt of the same products (which take the same locks in the
            // same order).
            if (destBranchId) {
              await lockStockForUpdate(client, sh.items as Array<{ productId: string }>, String(destBranchId));
            }
            for (const item of sh.items) {
              const qty = shipmentReceivedQty(item);
              if (qty > 0 && destBranchId) {
                // Same issue cost as the receipt, and the same stock guard as
                // the direct route, so the approval cannot overdraw a branch.
                const unitCost = await resolveTransferUnitCost(client, sh, item, String(sh.sourceBranchId || ''));
                const undone = await client.query(SHIPMENT_UNDO_RECEIVE_STOCK_SQL, [qty, unitCost, item.productId, destBranchId]);
                if (undone.rowCount !== 1) {
                  throw new Error(`Insufficient stock at the destination branch to undo the receipt of ${item.productName || item.productId}.`);
                }
              }
            }
            // The approval route is another entry point to the same undo, so it
            // must reverse the receipt journal too — otherwise the units come
            // off stock while the ledger still carries their value.
            await reverseTransferJournal(client, {
              leg: 'IN',
              shipmentId: String(sh.id),
              dateAD: undoDateAD,
              reason: `Receipt cancelled via Approval #${request.requestNumber}`,
              actor: request.processedByEmail || request.processedByName || null,
            });
            const undoNote = (sh.notes ? sh.notes + ' | ' : '') + `Receipt cancelled via Approval #${request.requestNumber} on ${undoDateAD} by ${request.processedByName} (${request.processedByRole}). Reverted to In-Transit.`;
            await client.query(SHIPMENT_UNDO_RECEIVE_UPDATE_SQL, [sh.id, undoNote]);
            sh.status = 'IN_TRANSIT';
            sh.receivedByNotes = undefined;
            sh.receivedDateAD = undefined;
            sh.receivedDateBS = undefined;
            sh.hasDiscrepancy = false;
            sh.notes = undoNote;
          } else if (sh && sh.status !== 'CANCELLED' && sh.status !== 'RECEIVED' && sh.status !== 'DELIVERED') {
            const srcBranchObj = branches.find((b) => b.id === sh.sourceBranchId || b.code === sh.sourceBranchId);
            const srcBranchId = srcBranchObj?.id || sh.sourceBranchId;
            const destBranchObj = branches.find((b) => b.id === sh.destinationBranchId || b.code === sh.destinationBranchId);
            const destBranchId = destBranchObj?.id || sh.destinationBranchId;

            const cancelDateAD = businessDateAD();
            // Finding 6: one product_id-ordered lock for every source row the
            // cancel restores, instead of a lock per line in item order.
            if (srcBranchId) {
              await lockStockForUpdate(client, sh.items as Array<{ productId: string }>, String(srcBranchId));
            }
            for (const item of sh.items) {
              const qtySent = shipmentQtySent(item);
              if (qtySent > 0 && srcBranchId) {
                // Restore at the dispatch issue cost, exactly like the direct
                // cancel route, so the average returns to its pre-dispatch value.
                const unitCost = await resolveTransferUnitCost(client, sh, item, String(srcBranchId));
                await client.query(AR_SHIPMENT_RESTORE_SOURCE_SQL, [qtySent, unitCost, item.productId, srcBranchId]);
              }
              if (qtySent > 0 && destBranchId) {
                await client.query(AR_SHIPMENT_RELEASE_DEST_SQL, [qtySent, item.productId, destBranchId]);
              }
            }

            // Reverse the dispatch journal in the same transaction, so a
            // cancelled transfer leaves no inventory value behind.
            await reverseTransferJournal(client, {
              leg: 'OUT',
              shipmentId: String(sh.id),
              dateAD: cancelDateAD,
              reason: `Transfer cancelled via Approval #${request.requestNumber}`,
              actor: request.processedByEmail || request.processedByName || null,
            });

            sh.status = 'CANCELLED';
            sh.notes = (sh.notes ? sh.notes + ' | ' : '') + `Transfer cancelled via Approval #${request.requestNumber} on ${cancelDateAD} by ${request.processedByName} (${request.processedByRole}). Stock restored to source branch.`;

            await client.query(AR_SHIPMENT_CANCEL_SQL, ['CANCELLED', sh.notes, sh.id]);
          }
        }

        // IF APPROVED: Physical Stock Audit Reconciliation. This is a stock
        // level correction just like PATCH /api/stock/:id, so it posts the
        // signed count difference at the locked weighted average. A refusal
        // (closed period, missing accounting default) rolls the approval and
        // every count back together.
        if (request.type === 'STOCK_AUDIT_RECONCILIATION' && request.auditData) {
          const auditData = request.auditData;
          const targetBranchId = request.branchId || auditData.branchId;

          if (auditData.varianceItems && Array.isArray(auditData.varianceItems)) {
            const auditRef = String(auditData.auditRefNumber || request.targetId || request.requestNumber);
            const journalDateAD = request.processedAtAD
              ? String(request.processedAtAD).slice(0, 10)
              : businessDateAD();
            const movements: Array<{ productId: string; quantity: number; unitCost: number }> = [];

            for (const item of auditData.varianceItems) {
              const locked = await client.query(AUDIT_RECONCILE_LOCK_STOCK_SQL, [
                item.productId,
                targetBranchId,
              ]);
              const row = locked.rows[0];
              const quantityBefore = Number(row?.quantityOnHand) || 0;
              const targetCounted = Number(item.countedQty) || 0;
              const delta = targetCounted - quantityBefore;
              const product = products.find((entry) => entry.id === item.productId);
              const averageCost = Number(row?.averageCost) || 0;
              const unitCost =
                averageCost > 0
                  ? averageCost
                  : Number(item.unitCost) || Number(product?.costPrice) || 0;
              if (delta !== 0 && !(unitCost > 0)) {
                throw new ApiError(
                  400,
                  `Cannot reconcile stock for ${product?.name || item.productName || item.productId}: no usable stock cost is available. Set a product cost or stock average cost first.`
                );
              }

              // Excess units add value at the carried cost without repricing the
              // units already on hand; a shortage leaves the weighted average.
              const nextAverageCost =
                delta > 0 && targetCounted > 0
                  ? Math.round(
                      ((quantityBefore * averageCost + delta * unitCost) / targetCounted) * 10000
                    ) / 10000
                  : quantityBefore === 0
                    ? 0
                    : averageCost;
              await client.query(
                AUDIT_RECONCILE_STOCK_SQL,
                auditReconcileStockParams(targetBranchId, item, nextAverageCost)
              );
              if (delta !== 0) {
                movements.push({ productId: String(item.productId), quantity: delta, unitCost });
              }
            }

            await postStockValueJournal(client, {
              branchId: String(targetBranchId),
              journalDateAD,
              sourceType: 'STOCK_AUDIT',
              sourceId: auditRef,
              memo: `Physical stock audit ${auditRef}`,
              movements,
              actor: request.processedByEmail || request.processedByName || null,
            });
          }
        }
      });
    } else {
      // In-memory updates if PostgreSQL not connected
      if (request.type === 'CUSTOMER_DEVICE_STATUS') {
        const devRecord = customerDeviceRecords.find((c) => c.id === request.targetId || c.deviceSerial === request.deviceSerial);
        const targetStatus = String(request.requestedStatus || '').trim().toUpperCase();
        if (devRecord) {
          devRecord.status = targetStatus as CustomerDeviceRecord['status'];
        }
        // Demo mode: mirror the register flip the PG path writes above.
        const approvedSerialStatus = serialStatusForCdrStatus(targetStatus);
        if (approvedSerialStatus && (request.deviceSerial || '').trim()) {
          setSerialLogs(flipSerialMirror(
            serialLogs,
            request.deviceSerial,
            approvedSerialStatus,
            request.customerCode || null,
            request.customerName || null,
            cdrHistoryEntry(
              approvedSerialStatus,
              request.requestNumber,
              businessDateAD(),
              `Approved ${request.requestNumber}: CPE status ${request.currentStatus} → ${targetStatus}`
            )
          ));
        }
      }
    }
    res.json({ request, message: 'Approval request authorized and executed successfully' });
  } catch (err: any) {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ message: err.message });
    }
    console.error('Error processing approval request:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from misc.routes.ts (post_cancel). */
export async function post_cancel(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const { reason } = req.body;

    let request = approvalRequests.find((r) => r.id === id);
    if (getPgConnected() && !request) {
      const r = await pgPool.query(AR_FIND_BY_ANY_ID_SQL, [id]);
      if (r.rows.length > 0) request = r.rows[0];
    }
    if (!request) return res.status(404).json({ message: 'Approval request not found' });

    if (request.status !== 'PENDING') {
      res.status(400).json({ message: `Cannot cancel a request that is already ${request.status}` });
      return;
    }

    // AUTHZ-9: cancellation follows the client's matrix row exactly — the
    // Approval Workflow screen is driven by `workflow-approval-cancel`
    // (Super Admin, Head Office Admin, Inventory Manager by default), not by
    // "anyone who can name the id". The actor is the verified session: the old
    // code copied req.body.user into the audit fields, so a caller could
    // attribute the cancellation to someone else.
    const currentU = getUserFromReq(req);
    // The resolver includes the per-user exception layer; a raw role lookup
    // would ignore a granted (or denied) `workflow-approval-cancel`.
    const canCancel = effectivePermission(
      currentU,
      'workflow-approval-cancel',
      permissionMatrix,
      userPermissionOverrides,
      userPermissionSetGrants
    );
    if (!canCancel) {
      return res.status(403).json({
        message: `Forbidden: role '${currentU.role}' is not permitted for operation 'workflow-approval-cancel'.`,
      });
    }

    request.status = 'CANCELLED';
    request.processedByEmail = currentU.email || request.requestedByEmail;
    request.processedByName = currentU.name || request.requestedByName;
    request.processedByRole = currentU.role || request.requestedByRole;
    request.processedAtAD = new Date().toISOString();
    request.processedAtBS = todayBs(); // C4: from bs_day_records cache
    request.rejectionReason = reason?.trim() || 'Request cancelled by user';

    if (getPgConnected()) {
      await pgPool.query(AR_CLOSE_OUT_SQL, arCloseOutParams(request));
    }

    await logAuditEvent(req, 'APPROVAL_REQUEST_CANCELLED', 'OPERATIONS', `Cancelled approval request #${request.requestNumber} for ${request.customerName || id} (${request.deviceSerial || id}). Reason: ${request.rejectionReason}`, request.branchId);

    res.json({ request, message: 'Approval request cancelled successfully' });
  } catch (err: any) {
    console.error('Error cancelling approval request:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

