/**
 * Inventory controller — HTTP orchestration for the inventory domain.
 * Routes forward here; every handler returns a promise whose rejection is
 * forwarded to the central error middleware by the route forwarder.
 * Response bodies and status codes are preserved verbatim from the
 * original route handlers.
 */
import { randomUUID } from 'node:crypto';
import { businessDateAD } from '../../../shared/businessDate';
import type { Request, Response } from 'express';
import { bsDateOr400 } from '../utils/bsDate';
import { ApiError } from '../errors/ApiError';
import { resolveStatementWindow } from '../services/accountingStatements.service';
import { reportingWindowPayload } from '../../../shared/bsReporting';
import { getPgConnected, pgPool, inventoryStock, products, setTransactionLogs, withPrepended, transactionLogs, getUserFromReq, damageRecords, setDamageRecords, withReplaced, branches, setInventoryStock, withAppended, broadcastChange, withTransaction, logAuditEvent, assetRegister, purchaseInvoices, setAssetRegister, stockOperations, customerDeviceRecords, detectDateTypeMismatch, findBsDayRecordForAdDate, issueNextDocNumber, getFiscalYearCodeForDate, getFiscalYearIdForDate, setStockOperations, serialLogs, mutable, setCustomerDeviceRecords, runSerialEditCapture, setSerialLogs, customerMasterRecords, permissionMatrix, userPermissionOverrides, userPermissionSetGrants } from '../app';
import { DamageRecord, TransactionLog, CustomerDeviceRecord } from '../../../client/src/types';
import { calculateFixedAssetValues } from '../../../client/src/utils/depreciation';
import { effectivePermission } from '../services/permissionOverrides.service';
import { buildDamageRecordInsert, quarantineSerialsInDb, quarantineInMemorySerials, deriveDamageItems, validateReversalAvailability, buildReversalLedgerWithStock, buildReversalLedgerFromRestoredRows, restoreSerialsInDb, mirrorReversal, restoreInMemorySerials } from '../services/damage.service';
import { shouldRestockOnUnassign, buildRestockTransaction, restoreInMemorySerial, cpeFindPatterns, buildCpeReversalClose } from '../services/unassignRestock.service';
import { buildAssetCollectionNotes, collectCpeFixedAsset, exchangeCpeFixedAsset, exchangeOutLedgerId } from '../services/cpeAssetLifecycle.service';
import {
  buildSellerCoverageCaptures,
  recordWarrantyCoverage,
  recordWarrantyCoverageMirror,
  supersedeCoverageBySource,
  supersedeCoverageBySourceMirror,
  supersedeSellerCoverageForDevice,
  supersedeSellerCoverageForDeviceMirror,
  supersedeVendorCoverageForAsset,
  supersedeVendorCoverageForAssetMirror,
  warrantyMonthsFor,
  writeSellerCoveragePlan,
} from '../services/warranty.service';
import { resolveWarrantyCoverage } from '../../../shared/warrantyTerm';
import { decodeKeysetCursor, encodeKeysetCursor, cursorTimestamp, keysetEnvelope, keysetLimit, keysetRowsSoFar, requireLargeTableScope } from '../utils/keysetCursor';
import { SerialGateError, planSerialGateEntries, resolveSerialGateInDb, resolveSerialGateInMemory, serialGateKey } from '../services/serialGate.service';
import { issueCustodySerialsInDb, releaseCustodySerialsInDb, SerialCustodyRefusal } from '../services/serialCustody.service';
import {
  issueOperationSerialsInDb,
  issueOperationSerialsInMemory,
  receivePulloutSerialsInDb,
  receivePulloutSerialsInMemory,
  restoreOperationSerialsInDb,
  restoreOperationSerialsInMemory,
} from '../services/serialOperationLifecycle.service';
import { OperationError, errorResponse } from '../utils/operationError';
import { validateDualEditPayload, applyDualEdit, generateParkTag } from '../services/serialEditCapture.service';
import { isActiveCdrStatus, isLegacyCdrStatus, upsertCdrMirror } from '../services/cdrSerialSync';
import { cdrDuplicateFromRow, cdrDuplicateMessage, findCdrDuplicate } from '../services/cdrDuplicates';
import { macKey } from '../../../shared/macAddress';
import { computeOperationTotalValue, computeLegacyOperationTotalValue, roundMoney } from '../utils/money';
import { loadStockAverageCosts, postStockValueJournal, reverseStockOperationJournal } from '../services/stockPosting.service';
import { applyStockLevelAdjustment, computeStockLevelAdjustment } from '../services/stockLevelAdjustment.service';
import { postCpeIssueJournal, postCpeReleaseJournal, postFixedAssetAcquisitionJournal, postFixedAssetDisposalJournal, postFixedAssetDisposalReversalJournal, postFixedAssetDepreciationJournal, readFixedAssetCostValue, readFixedAssetDepreciationPosted } from '../services/cpePosting.service';
import { TXN_ISSUE_COST_SQL } from '../models/inventory.repo';
import { PI_FIND_BY_ID_SQL } from '../models/procurement.repo';
import { JOURNAL_FIND_BY_SOURCE_SQL } from '../models/accounting.repo';
import { FIXED_ASSET_ACCOUNTING_ROW_SQL, FIXED_ASSET_DEPRECIATION_POSTING_EXISTS_SQL, FIXED_ASSET_DEPRECIATION_POSTING_INSERT_SQL, FIXED_ASSET_DEPRECIATION_POSTING_UPDATE_SQL, FIXED_ASSET_DEPRECIATION_TOTAL_POSTED_SQL, FIXED_ASSET_SET_DEPRECIATION_SQL } from '../models/fixedAssets.repo';
import {
  EmployeeStockRefusal,
  findCustodyEmployee,
  issueEmployeeStockInTransaction,
  returnEmployeeStockInTransaction,
} from '../models/employeeStock.repo';
import { isAccountingDate, periodBounds, periodKeyForDate } from '../services/accounting.service';
import { idempotencyKeyOf, idempotencySnapshot, rememberStockResponse, replayStockRequest } from '../services/stockIdempotency';
import { periodDepreciation } from '../../../shared/fixedAssetSchedule';
import { firstLineQuantityRefusal } from '../utils/lineQuantity';
import { resolveBsDateForLedger, todayBs } from '../utils/bsDate';
import {
  buildStockListQuery,
  STOCK_UPSERT_REORDER_SQL,
  stockUpsertReorderParams,
  STOCK_RECONCILE_UPSERT_SQL,
  stockReconcileUpsertParams,
  STOCK_RECONCILE_DAMAGED_ADJUST_SQL,
  stockReconcileDamagedAdjustParams,
  TXN_INSERT_NOW_SQL,
  miscPulloutTxnParams,
  TXN_INSERT_ON_CONFLICT_SQL,
  txnInsertOnConflictParams,
  STOCK_REVERSE_DAMAGE_BATCH_SQL,
  stockReverseDamageBatchParams,
  STOCK_LOCK_FOR_UPDATE_SQL,
  STOCK_LOCK_ONE_SQL,
  stockLockForUpdateParams,
  LockedStockRow,
  STOCK_RETURN_QOH_BATCH_SQL,
  stockReturnQohBatchParams,
  PULLOUT_RECEIVE_DAMAGED_SQL,
  pulloutReceiveDamagedParams,
  DAMAGE_RECORD_CANCEL_BATCH_SQL,
  damageRecordCancelBatchParams,
  buildTxnMultiRowInsertSql,
  flattenTxnParams,
  DAMAGE_RECORD_AUDIT_SHORTAGE_SQL,
  damageAuditShortageParams,
  ASSET_UPSERT_SQL,
  assetUpsertParams,
  ASSET_SET_ASSIGNMENT_SQL,
  ASSET_SET_DISPOSAL_DATE_SQL,
  ASSET_CLEAR_DISPOSAL_DATE_SQL,
  ASSET_FIND_BY_ID_SQL,
  EMPLOYEE_FOR_ASSET_DISPATCH_SQL,
  WORK_ORDER_FOR_ASSET_DISPATCH_SQL,
  STOCK_RETURN_FROM_ASSET_SQL,
  CDR_FIND_ACTIVE_BY_ASSET_TAG_SQL,
  CDR_CLOSE_ON_ASSET_REVERSAL_SQL,
  CDR_NOTES_BY_ID_SQL,
  buildStockOperationCountQuery,
  buildStockOperationStatusCountQuery,
  buildStockOperationPagedQuery,
  buildStockOperationKeysetQuery,
  STOCK_OPERATION_INSERT_SQL,
  stockOperationInsertParams,
  ENSURE_STOCK_OPERATION_PARTITION_SQL,
  STOCK_DAMAGE_APPLY_SQL,
  STOCK_RELEASE_DAMAGED_SQL,
  STOCK_RESTORE_DAMAGED_SQL,
  STOCK_CONSUME_QOH_SQL,
  STOCK_OPERATION_CANCEL_SQL,
  STOCK_OPERATION_FIND_BY_ID_SQL,
  STOCK_OPERATION_FIND_FOR_RECEIVE_SQL,
  STOCK_OPERATION_SET_STATUS_SQL,
  PULLOUT_RECEIVE_STOCK_SQL,
  pulloutReceiveStockParams,
  normalizeCustomerDeviceStatuses,
  buildCustomerDevicePageQuery,
  buildCustomerDeviceExportQuery,
  buildCustomerDeviceCountQuery,
  buildCustomerDeviceOverviewQuery,
  normalizeCustomerDevicePaging,
  CUSTOMER_DEVICE_EXPORT_MAX,
  CUSTOMER_DEVICE_STATUSES,
  CDR_DUPLICATE_CHECK_SQL,
  CDR_SERIAL_ROW_SQL,
  CDR_REDEPLOY_BY_SERIAL_SQL,
  cdrRedeployParams,
  CUSTOMER_FOR_CDR_INSERT_SQL,
  CDR_ASSIGNMENT_DAMAGED_RETURN_SQL,
  CDR_EXISTING_STATUS_SQL,
  CDR_FIND_NARROW_SQL,
  CDR_UPDATE_STATUS_SQL,
  CDR_FIND_ALL_BY_ID_SQL,
  CDR_EXCHANGE_STATUS_SQL,
  CDR_EXCHANGE_INSERT_SQL,
  CDR_UPSERT_SQL,
  customerDeviceInsertParams,
  CDR_ASSIGNMENT_STOCK_SQL,
  cdrAssignmentStockParams,
  CDR_ASSIGNMENT_STOCK_RETURN_SQL,
  cdrAssignmentReturnParams,
  CDR_ASSET_DEPLOY_PROOF_SQL,
  CDR_CUSTOMER_COUNT_UPSERT_SQL,
  customerCountUpsertParams,
  buildSerialLookupSql,
  buildSerialLogQuery,
  buildSerialLogKeysetQuery,
  buildSerialLogCountQuery,
  buildSerialLogStatusCountQuery,
  type SerialLogQueryOptions,
  SERIAL_LOG_FIND_IN_STOCK_BY_SERIAL_SQL,
  SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL,
  SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL,
  SERIAL_LOG_SYNC_ON_CDR_SQL,
  serialLogCdrSyncParams,
  SERIAL_LOG_IDENTITY_BY_SERIAL_SQL,
  STOCK_FIND_BY_PRODUCT_BRANCH_SQL,
} from '../models/inventory.repo';
import {
  serialStatusForCdrStatus,
  serialStatusForExchangeAction,
  cdrHistoryEntry,
  flipSerialMirror,
} from '../services/cdrSerialSync';
import { invalidateCustomerKpis } from '../services/customerKpiCache';

/**
 * Register write for a deployment or exchange, keyed on the device serial.
 *
 * customer_device_records holds at most one row per serial (the partial
 * unique index uq_customer_device_device_serial), so a serial the register has
 * seen before can never be INSERTed again: re-renting a collected ONU has to
 * re-activate its existing row, or the insert fails and rolls back the whole
 * deployment transaction — stock deduction, ledger row and serial flip
 * included. An ACTIVE row means the register already tracks that unit out with
 * a customer, so nothing is written.
 */
/** Human branch label for serial-gate refusals (falls back to the id). */
function branchLabelFor(branchId: string): string {
  return branches.find((b) => b.id === branchId)?.name || branchId;
}

/** Audit actor for ledger writes (email, falling back to the display name). */
function stockActor(req: any): string | null {
  const user = getUserFromReq(req);
  return user?.email || user?.name || null;
}

async function registerCustomerDeviceRow(
  client: any,
  row: CustomerDeviceRecord
): Promise<'INSERTED' | 'REACTIVATED' | 'ALREADY_ACTIVE'> {
  const existing = await client.query(CDR_SERIAL_ROW_SQL, [String(row.deviceSerial)]);
  if (!existing.rowCount) {
    await client.query(CDR_EXCHANGE_INSERT_SQL, customerDeviceInsertParams(row));
    return 'INSERTED';
  }
  if (isActiveCdrStatus(existing.rows[0]?.status)) return 'ALREADY_ACTIVE';
  await client.query(CDR_REDEPLOY_BY_SERIAL_SQL, cdrRedeployParams(row));
  return 'REACTIVATED';
}

/** Forwarded from inventory.routes.ts (get_stock). */
export async function get_stock(req: any, res: Response): Promise<any> {
const { branchId } = req.query;
  if (getPgConnected()) {
    try {
      const { sql, params } = buildStockListQuery(branchId);
      const r = await pgPool.query(sql, params);
      res.json(r.rows);
      return;
    } catch (err: any) {
      // H2 (audit 2026-11-28): this used to fall through to the in-memory
      // `inventoryStock` mirror and answer 200 with it. On a PG-connected
      // server that mirror is a boot-time projection that is never re-read, so
      // a transient database error silently answered with stale quantities -
      // and the sale/dispatch gates downstream decide on those numbers. A
      // wrong balance is worse than a retry: fail closed.
      console.error('Error fetching stock from DB:', err);
      res.status(503).json({
        code: 'DB_UNAVAILABLE',
        message:
          'Stock could not be read from PostgreSQL. Retry shortly; the quantities on screen are unchanged.',
      });
      return;
    }
  }
  // Demo mode (no PostgreSQL): the mirror IS the register.
  if (branchId && branchId !== 'ALL') {
    res.json(inventoryStock.filter((s) => s.branchId === branchId));
    return;
  }
  res.json(inventoryStock);

}

/** Forwarded from inventory.routes.ts (patch_Id). */
export async function patch_Id(req: any, res: Response): Promise<any> {
  // C4: BS dates for ledger/audit rows come from the seeded bs_day_records
  // for "today", never from hardcoded strings.
  const todayBsForLedger = await resolveBsDateForLedger();
  const todayAD = businessDateAD();
  const { id } = req.params;
  const { quantityOnHand, minReorderLevel, damagedQty, reason, changeType } = req.body || {};
  for (const [field, value] of Object.entries({ quantityOnHand, minReorderLevel, damagedQty })) {
    if (value !== undefined && (!Number.isInteger(Number(value)) || Number(value) < 0)) {
      res.status(400).json({ message: `${field} must be a non-negative integer.` });
      return;
    }
  }

  const mirror = inventoryStock.find((s) => s.id === id);
  const product = mirror ? products.find((p) => p.id === mirror.productId) : undefined;

  if (!getPgConnected()) {
    if (!mirror) return res.status(404).json({ message: 'Stock record not found' });
    const before = {
      quantityOnHand: Number(mirror.quantityOnHand) || 0,
      damagedQty: Number(mirror.damagedQty) || 0,
    };
    const next = computeStockLevelAdjustment(before, { quantityOnHand, damagedQty });
    const delta = next.quantityOnHand - before.quantityOnHand;
    const averageCost = Number(mirror.averageCost) || 0;
    const productCost = Number(product?.costPrice) || 0;
    const unitCost = averageCost > 0 ? averageCost : productCost;
    if (delta !== 0 && !(unitCost > 0)) {
      res.status(400).json({
        message: `Cannot adjust stock for ${product?.name || mirror.productId}: no usable stock cost is available. Set a product cost or stock average cost first.`,
      });
      return;
    }
    mirror.quantityOnHand = next.quantityOnHand;
    mirror.damagedQty = next.damagedQty;
    if (delta > 0 && next.quantityOnHand > 0) {
      mirror.averageCost =
        Math.round(
          ((before.quantityOnHand * averageCost + delta * unitCost) / next.quantityOnHand) * 10000
        ) / 10000;
    }
    if (minReorderLevel !== undefined) mirror.minReorderLevel = Number(minReorderLevel);
    mirror.lastUpdated = new Date().toISOString();

    const isDamageChange = changeType === 'DAMAGE' || next.damagedQty !== before.damagedQty;
    if (delta !== 0) {
      const txn: TransactionLog = {
        id: `txn-stock-adjustment-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`,
        transactionNumber: `TXN-ADJ-${Math.floor(10000 + Math.random() * 90000)}`,
        productId: mirror.productId,
        productSku: product?.sku || '',
        productName: product?.name || '',
        branchId: mirror.branchId,
        changeType: isDamageChange ? 'DAMAGE' : 'MANUAL_ADJUSTMENT',
        quantityBefore: before.quantityOnHand,
        quantityChanged: delta,
        quantityAfter: next.quantityOnHand,
        unitCost,
        referenceDocId: reason || 'STOCK_ADJUSTMENT',
        timestampAD: new Date().toISOString(),
        timestampBS: todayBsForLedger,
      };
      setTransactionLogs(withPrepended(transactionLogs, txn));
    }
    res.json(mirror);
    return;
  }

  const result = await withTransaction(async (client) => {
    const adjustment = await applyStockLevelAdjustment(client, {
      stockId: id,
      quantityOnHand: quantityOnHand === undefined ? undefined : Number(quantityOnHand),
      damagedQty: damagedQty === undefined ? undefined : Number(damagedQty),
      minReorderLevel: minReorderLevel === undefined ? undefined : Number(minReorderLevel),
      reason,
      changeType,
      actor: stockActor(req),
      actorName: getUserFromReq(req).name || '',
      journalDateAD: todayAD,
      timestampBS: todayBsForLedger,
      product: {
        id: product?.id,
        sku: product?.sku,
        name: product?.name,
        costPrice: Number(product?.costPrice) || 0,
      },
    });
    await logAuditEvent(
      req,
      'ADJUST_STOCK_LEVEL',
      'INVENTORY',
      `Stock level corrected for ${product?.name || adjustment.stock.productId} at ${adjustment.stock.branchId}: ` +
        `qty ${adjustment.previous.quantityOnHand} → ${adjustment.stock.quantityOnHand}, ` +
        `damaged ${adjustment.previous.damagedQty} → ${adjustment.stock.damagedQty}` +
        (reason ? ` — ${reason}` : ''),
      adjustment.stock.branchId,
      client
    );
    return adjustment;
  });

  const idx = inventoryStock.findIndex((s) => s.id === result.stock.id);
  if (idx >= 0) {
    setInventoryStock(withReplaced(inventoryStock, idx, result.stock as any));
  } else {
    setInventoryStock(withAppended(inventoryStock, result.stock as any));
  }
  if (result.transactionLog) {
    setTransactionLogs(withPrepended(transactionLogs, result.transactionLog));
  }
  if (result.damageRecord) {
    setDamageRecords(withPrepended(damageRecords, result.damageRecord));
  }
  res.json(result.stock);
}

/** Forwarded from inventory.routes.ts (patch_reorderLevel). */
export async function patch_reorderLevel(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const { minReorderLevel, productId, branchId } = req.body;
    if (!Number.isInteger(Number(minReorderLevel)) || Number(minReorderLevel) < 0) {
      res.status(400).json({ message: 'Reorder level must be a non-negative integer.' });
      return;
    }
    let stk = inventoryStock.find((s) => s.id === id);

    if (!stk && (productId || req.body.productId) && (branchId || req.body.branchId)) {
      const pId = productId || req.body.productId;
      const bId = branchId || req.body.branchId;
      stk = inventoryStock.find((s) => s.productId === pId && s.branchId === bId);
    }

    if (!stk) {
      let pId = productId || req.body.productId;
      let bId = branchId || req.body.branchId;

      if (!pId || !bId) {
        const parts = id.split('-');
        if (parts.length >= 3) {
          if (products.some((p) => p.id === parts[1])) {
            pId = parts[1];
            bId = parts[2];
          } else if (branches.some((b) => b.id === parts[2])) {
            pId = parts[1];
            bId = parts[2];
          }
        }
      }

      if (!pId) pId = products[0]?.id;
      if (!bId) bId = branches[0]?.id;

      if (pId && bId) {
        stk = {
          id: id.startsWith('stk-') ? id : `stk-${bId.toLowerCase()}-${pId}`,
          productId: pId,
          branchId: bId,
          quantityOnHand: 0,
          damagedQty: 0,
          reservedQty: 0,
          incomingQty: 0,
          minReorderLevel: Number(minReorderLevel) || 5,
          lastUpdated: new Date().toISOString(),
        };
        setInventoryStock(withAppended(inventoryStock, stk));
      }
    }

    if (!stk) {
      res.status(404).json({ message: 'Stock record not found' });
      return;
    }

    stk.minReorderLevel = Number(minReorderLevel);
    stk.lastUpdated = new Date().toISOString();

    if (getPgConnected()) {
      await pgPool.query(STOCK_UPSERT_REORDER_SQL, stockUpsertReorderParams(stk));
    }
    broadcastChange({ type: 'STOCK_UPDATED', entity: 'stock', branchId: stk.branchId });
    res.json(stk);
  } catch (err: any) {
    console.error('Error setting reorder level:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from inventory.routes.ts (post_bulkReorderLevels). */
export async function post_bulkReorderLevels(req: any, res: Response): Promise<any> {
try {
    const { updates } = req.body;
    if (Array.isArray(updates)) {
      if (getPgConnected()) {
        await withTransaction(async (client) => {
          for (const u of updates) {
            let stk = inventoryStock.find((s) => s.id === u.stockId);
            if (!stk && u.productId && u.branchId) {
              stk = inventoryStock.find((s) => s.productId === u.productId && s.branchId === u.branchId);
            }
            if (!stk && u.productId && u.branchId) {
              stk = {
                id: u.stockId || `stk-${u.branchId.toLowerCase()}-${u.productId}`,
                productId: u.productId,
                branchId: u.branchId,
                quantityOnHand: 0,
                damagedQty: 0,
                reservedQty: 0,
                incomingQty: 0,
                minReorderLevel: Number(u.minReorderLevel),
                lastUpdated: new Date().toISOString(),
              };
              setInventoryStock(withAppended(inventoryStock, stk));
            }
            if (stk) {
              stk.minReorderLevel = Number(u.minReorderLevel);
              stk.lastUpdated = new Date().toISOString();

              await client.query(STOCK_UPSERT_REORDER_SQL, stockUpsertReorderParams(stk));
            }
          }

        });
      } else {
        for (const u of updates) {
          let stk = inventoryStock.find((s) => s.id === u.stockId);
          if (!stk && u.productId && u.branchId) {
            stk = inventoryStock.find((s) => s.productId === u.productId && s.branchId === u.branchId);
          }
          if (stk) {
            stk.minReorderLevel = Number(u.minReorderLevel);
            stk.lastUpdated = new Date().toISOString();
          }
        }
      }
      broadcastChange({ type: 'STOCK_UPDATED', entity: 'stock' });
    }
    res.json({ success: true, count: updates?.length || 0 });
  } catch (err: any) {
    console.error('Error bulk updating reorder levels:', err);
    res.status(500).json({ message: `Database error: ${err.message}` });
  }

}

/** Forwarded from inventory.routes.ts (post_reconcileAudit). */
export async function post_reconcileAudit(req: any, res: Response): Promise<any> {
try {
    // C4: BS dates for audit ledger rows derive from bs_day_records.
    const auditBsDate = await resolveBsDateForLedger();
    const { branchId, auditRefNumber, varianceItems, auditorName, userEmail, notes } = req.body;
    if (!branchId || !Array.isArray(varianceItems)) {
      res.status(400).json({ message: 'Invalid stock reconciliation payload' });
      return;
    }

    let totalAdjusted = 0;
    let netFinancialImpact = 0;
    // One audit document id for both the movement ledger and the journal, so a
    // reversal or reconciliation report can find all of its rows by source.
    const auditRef = String(auditRefNumber || `AUDIT-${Date.now()}`);
    const auditDateAD = businessDateAD();

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        // WAC under the audit's own transaction. The reconciliation writes the
        // physical count, so its value movement must use the same cost basis
        // the stock row and the rest of the ledger use.
        const auditValueCosts = await loadStockAverageCosts(
          client,
          String(branchId),
          varianceItems.map((item: any) => String(item.productId || ''))
        );
        const auditMovements: Array<{ productId: string; quantity: number; unitCost: number }> = [];

        for (const item of varianceItems) {
          let stk = inventoryStock.find(
            (s) => s.productId === item.productId && s.branchId === branchId
          );

          if (!stk) {
            stk = {
              id: `stk-${branchId.toLowerCase()}-${item.productId}`,
              productId: item.productId,
              branchId: branchId,
              quantityOnHand: 0,
              damagedQty: 0,
              reservedQty: 0,
              incomingQty: 0,
              averageCost: 0,
              lastUpdated: new Date().toISOString(),
            };
            setInventoryStock(withAppended(inventoryStock, stk));
          }

          // The mirror can lag a concurrent movement; the count's delta must
          // come from the row this transaction is about to overwrite.
          const lockedRow = await client.query(STOCK_LOCK_ONE_SQL, [item.productId, branchId]);
          const qtyBefore = lockedRow.rows[0]
            ? Number(lockedRow.rows[0].quantity_on_hand) || 0
            : stk.quantityOnHand || 0;
          const targetCounted = Number(item.countedQty) || 0;
          const delta = targetCounted - qtyBefore;
          const prod = products.find((p) => p.id === item.productId);
          const average = auditValueCosts.get(String(item.productId));
          const previousAverage =
            average !== undefined ? average : Number(stk?.averageCost) || 0;
          // One cost basis for the journal, the movement row, the damage
          // register and the response: the branch's weighted average, with
          // the entered/product cost only as a legacy-row fallback.
          const movementCost =
            average && average > 0
              ? average
              : Number(item.unitCost) || Number(prod?.costPrice) || 0;
          if (delta !== 0 && !(movementCost > 0)) {
            throw new ApiError(
              400,
              `Cannot reconcile stock for ${prod?.name || item.productName || item.productId}: no usable stock cost is available. Set a product cost or stock average cost first.`
            );
          }
          if (stk) {
            stk.averageCost =
              delta > 0 && targetCounted > 0
                ? Math.round(
                    ((qtyBefore * previousAverage + delta * movementCost) / targetCounted) * 10000
                  ) / 10000
                : previousAverage;
          }
          if (delta !== 0) {
            auditMovements.push({
              productId: String(item.productId),
              quantity: delta,
              unitCost: movementCost,
            });
          }

          stk.quantityOnHand = targetCounted;
          stk.lastUpdated = new Date().toISOString();
          totalAdjusted += 1;
          netFinancialImpact += delta * movementCost;

          await client.query(STOCK_RECONCILE_UPSERT_SQL, stockReconcileUpsertParams(stk));

          const newTxn: TransactionLog = {
            id: `txn-${Date.now()}-${item.productId}-aud`,
            transactionNumber: `TXN-AUD-${Math.floor(10000 + Math.random() * 90000)}`,
            productId: item.productId,
            productSku: prod?.sku || item.sku || '',
            productName: prod?.name || item.productName || '',
            branchId: branchId,
            changeType: (delta > 0 ? 'PHYSICAL_AUDIT_EXCESS' : 'PHYSICAL_AUDIT_SHORTAGE') as TransactionLog['changeType'],
            quantityBefore: qtyBefore,
            quantityChanged: delta,
            quantityAfter: stk.quantityOnHand,
            unitCost: movementCost,
            referenceDocId: auditRef,
            timestampAD: new Date().toISOString(),
            timestampBS: auditBsDate,
          };
          setTransactionLogs(withPrepended(transactionLogs, newTxn));

          await client.query(TXN_INSERT_NOW_SQL, miscPulloutTxnParams(newTxn));

          // Physical audit reconciliation also records the damage lifecycle:
          // a negative shortage for a product that already has damaged stock
          // is reflected in the damage register so it shows up in the ledger.
          // Stock-wins semantics: the counted total is authoritative, so the
          // written-off units are ALSO removed from damaged_qty here — the
          // damage register (which records the same write-off quantity) and
          // inventory_stock stay consistent instead of double-counting the
          // shortage in the damaged pool.
          if (delta < 0 && Number(item.damagedQty ?? stk.damagedQty ?? 0) > 0) {
            const damageQtyRec = Number(item.damagedQty ?? stk.damagedQty ?? 0);
            const writtenOff = Math.min(damageQtyRec, Math.abs(delta));
            await client.query(
              DAMAGE_RECORD_AUDIT_SHORTAGE_SQL,
              damageAuditShortageParams({
                id: `dmr-audit-${auditRefNumber || 'AUD'}-${item.productId}`,
                damageReference: `AUDIT-${auditRefNumber || Date.now()}-${item.productId}`,
                productId: item.productId,
                branchId,
                quantityDamaged: writtenOff,
                unitCost: movementCost,
                totalCost: movementCost * writtenOff,
                damageDateAD: businessDateAD(),
                damageDateBS: auditBsDate,
                approvedBy: auditorName || userEmail || 'AUDITOR',
                notes: notes || `Physical audit shortage write-off (${auditRefNumber || 'DIRECT'})`,
                createdBy: userEmail || 'system',
              })
            );
            await client.query(
              STOCK_RECONCILE_DAMAGED_ADJUST_SQL,
              stockReconcileDamagedAdjustParams(writtenOff, item.productId, branchId)
            );
            stk.damagedQty = Math.max(0, (stk.damagedQty || 0) - writtenOff);
          }
        }

        // Inventory count differences are a stock-value movement, not a free
        // edit: an excess debits inventory and credits the branch's stock
        // expense, a shortage does the reverse. Same transaction as the count,
        // so a closed period or missing default rolls the whole audit back.
        if (auditMovements.length > 0) {
          await postStockValueJournal(client, {
            branchId: String(branchId),
            journalDateAD: auditDateAD,
            sourceType: 'STOCK_AUDIT',
            sourceId: auditRef,
            memo: `Physical stock audit ${auditRef}`,
            movements: auditMovements,
            actor: getUserFromReq(req).email || getUserFromReq(req).name || null,
          });
        }
      });
    } else {
      // Demo mode: stock moved here too, but until now no PHYSICAL_AUDIT_*
      // rows were written, so the ledger silently missed every reconciliation
      // that ran without PG. Record them with the same real before/after the
      // PG path persists.
      for (const item of varianceItems) {
        const existing = inventoryStock.find((s) => s.productId === item.productId && s.branchId === branchId);
        const qtyBefore = Number(existing?.quantityOnHand) || 0;
        const delta = (Number(item.countedQty) || 0) - qtyBefore;
        const prod = products.find((p) => p.id === item.productId);
        const averageCost = Number(existing?.averageCost) || 0;
        const cost = averageCost > 0 ? averageCost : Number(item.unitCost) || Number(prod?.costPrice) || 0;
        if (delta !== 0 && !(cost > 0)) {
          throw new ApiError(
            400,
            `Cannot reconcile stock for ${prod?.name || item.productName || item.productId}: no usable stock cost is available. Set a product cost or stock average cost first.`
          );
        }
      }
      const auditTxns: TransactionLog[] = [];
      for (const item of varianceItems) {
        let stk = inventoryStock.find((s) => s.productId === item.productId && s.branchId === branchId);
        if (!stk) {
          const createdRow: any = {
            id: `stk-${branchId.toLowerCase()}-${item.productId}`,
            productId: item.productId,
            branchId: branchId,
            quantityOnHand: 0,
            damagedQty: 0,
            reservedQty: 0,
            incomingQty: 0,
            averageCost: 0,
            lastUpdated: new Date().toISOString(),
          };
          setInventoryStock(withAppended(inventoryStock, createdRow));
          stk = createdRow;
        }
        const auditedStk = stk as NonNullable<typeof stk>;
        const qtyBefore = auditedStk.quantityOnHand || 0;
        const targetCounted = Number(item.countedQty) || 0;
        const delta = targetCounted - qtyBefore;
        const prod = products.find((p) => p.id === item.productId);
        const averageCost = Number(auditedStk.averageCost) || 0;
        const unitCost =
          averageCost > 0 ? averageCost : Number(item.unitCost) || Number(prod?.costPrice) || 0;
        if (delta > 0 && targetCounted > 0) {
          auditedStk.averageCost =
            Math.round(
              ((qtyBefore * averageCost + delta * unitCost) / targetCounted) * 10000
            ) / 10000;
        }
        auditedStk.quantityOnHand = targetCounted;
        auditedStk.lastUpdated = new Date().toISOString();
        totalAdjusted += 1;
        netFinancialImpact += delta * unitCost;
        if (delta === 0) continue;
        auditTxns.push({
          id: `txn-${Date.now()}-${item.productId}-aud`,
          transactionNumber: `TXN-AUD-${Math.floor(10000 + Math.random() * 90000)}`,
          productId: item.productId,
          productSku: prod?.sku || item.sku || '',
          productName: prod?.name || item.productName || '',
          branchId: branchId,
          changeType: (delta > 0 ? 'PHYSICAL_AUDIT_EXCESS' : 'PHYSICAL_AUDIT_SHORTAGE') as TransactionLog['changeType'],
          quantityBefore: qtyBefore,
          quantityChanged: delta,
          quantityAfter: targetCounted,
          unitCost,
          referenceDocId: auditRefNumber || `AUDIT-${Date.now()}`,
          timestampAD: new Date().toISOString(),
          timestampBS: auditBsDate,
        } as TransactionLog);
      }
      if (auditTxns.length > 0) setTransactionLogs([...auditTxns, ...transactionLogs]);
    }

    const branch = branches.find((b) => b.id === branchId);

    await logAuditEvent(
      req,
      'STOCK_AUDIT_RECONCILED',
      'INVENTORY_AUDIT',
      `Directly Authorized & Reconciled Physical Stock Audit #${auditRefNumber || 'DIRECT'} for ${branch?.name || branchId}. Adjusted ${totalAdjusted} variance items to physical count. Net Financial Impact: NPR ${netFinancialImpact.toLocaleString()}. Notes: ${notes || 'Direct Stock Reconcile'}`,
      branchId
    );
    res.json({
      success: true,
      totalAdjusted,
      netFinancialImpact,
      message: `Physical stock reconciled successfully for ${branch?.name || branchId}`,
    });
  } catch (err: any) {
    const { status, message } = errorResponse(err);
    if (status >= 500) console.error('Error reconciling stock audit:', err);
    res.status(status).json({ message });
  }

}

/** Forwarded from inventory.routes.ts (get_assets). */
/** Forwarded from inventory.routes.ts (post_assets). */
export async function post_assets(req: any, res: Response): Promise<any> {
try {
    const tagNum = req.body.tagNumber || req.body.assetTag || `AST-${Math.floor(1000 + Math.random() * 9000)}`;
    // C4: resolve the BS fallback from the AD date actually being stored.
    const newAssetAcquisitionAD = String(req.body.acquisitionDateAD || req.body.acquisitionDateAd || businessDateAD()).split('T')[0];
    // A capitalised SKU inherits the depreciation profile configured on its
    // product master (SKU form: method, rate, useful life, salvage %), so the
    // asset depreciates the way the product was set up instead of a hardcoded
    // default. Product values win over the request body — the caller is
    // capitalising FROM that SKU — and a profile that is only partly filled
    // falls back field by field. A manual asset (no productId) or a product
    // with no profile keeps the historical STRAIGHT_LINE / 15% defaults.
    const newAssetProductId = req.body.productId ? String(req.body.productId) : null;
    const sourceProduct = newAssetProductId
      ? products.find((p: any) => p.id === newAssetProductId)
      : undefined;

    // Idempotent capitalization (Phase 1): a retry or a race for the same
    // source serial / stock movement / idempotency key returns the asset
    // that already exists instead of duplicating it or posting a second
    // acquisition journal.
    const capitalizationSourceType = req.body?.capitalizationSource?.type
      ? String(req.body.capitalizationSource.type).toUpperCase()
      : req.body?.deviceSerial
        ? 'SERIAL'
        : req.body?.stockMovementId
          ? 'STOCK_MOVEMENT'
          : null;
    const capitalizationSourceId = req.body?.capitalizationSource?.id
      ? String(req.body.capitalizationSource.id)
      : req.body?.deviceSerial
        ? String(req.body.deviceSerial)
        : req.body?.stockMovementId
          ? String(req.body.stockMovementId)
          : null;
    const capitalizationIdempotencyKey =
      req.body?.idempotencyKey || req.body?.capitalizationIdempotencyKey
        ? String(req.body.idempotencyKey || req.body.capitalizationIdempotencyKey)
        : null;

    if (getPgConnected() && (capitalizationSourceId || capitalizationIdempotencyKey)) {
      const existingRes = await pgPool.query(
        `SELECT * FROM fixed_assets
          WHERE (capitalization_source_type = $1 AND capitalization_source_id = $2)
             OR (capitalization_idempotency_key = $3)
          LIMIT 1`,
        [capitalizationSourceType, capitalizationSourceId, capitalizationIdempotencyKey]
      );
      if (existingRes.rows[0]) {
        res.status(200).json(existingRes.rows[0]);
        return;
      }
    }

    const assetInRange = (value: unknown, min: number, max: number): number | null => {
      const numeric = Number(value);
      return Number.isFinite(numeric) && numeric >= min && numeric <= max ? numeric : null;
    };
    const assetDepreciationMethod = [
      sourceProduct?.depreciationMethod ? String(sourceProduct.depreciationMethod) : '',
      String(req.body.depreciationMethod || ''),
    ].find((method) => ['STRAIGHT_LINE', 'DECLINING_BALANCE', 'WRITTEN_DOWN_VALUE'].includes(method));
    const assetDepreciation = {
      method: assetDepreciationMethod || 'STRAIGHT_LINE',
      rate:
        assetInRange(sourceProduct?.depreciationRate, 0, 100) ??
        (Number(req.body.depreciationRatePercent || req.body.depreciationRate) || 15),
      usefulLifeYears:
        assetInRange(sourceProduct?.usefulLifeYears, 1, 100) ?? assetInRange(req.body.usefulLifeYears, 1, 100),
      salvageValuePercent:
        assetInRange(sourceProduct?.salvageValuePercent, 0, 100) ?? assetInRange(req.body.salvageValuePercent, 0, 100),
    };

    const newAsset: Record<string, any> = {
      id: req.body.id || `ast-${Date.now()}`,
      tagNumber: tagNum,
      name: req.body.name || 'Fixed Asset',
      category: req.body.category || 'Equipment',
      branchId: req.body.branchId || branches[0]?.id,
      acquisitionDateAD: req.body.acquisitionDateAD || req.body.acquisitionDateAd || businessDateAD(),
      // BS is derived below from each stored AD date; a request body can never
      // supply the Nepali half (same rule as every journal write).
      acquisitionDateBS: null,
      purchaseInvoiceDateAD: req.body.purchaseInvoiceDateAD || req.body.purchaseInvoiceDateAd || req.body.acquisitionDateAD || req.body.acquisitionDateAd || businessDateAD(),
      purchaseInvoiceDateBS: null,
      capitalizationDateAD: req.body.capitalizationDateAD || req.body.capitalizationDateAd || req.body.acquisitionDateAD || req.body.acquisitionDateAd || businessDateAD(),
      capitalizationDateBS: null,
      placedInServiceDateAD: req.body.placedInServiceDateAD || req.body.placedInServiceDateAd || req.body.acquisitionDateAD || req.body.acquisitionDateAd || businessDateAD(),
      placedInServiceDateBS: null,
      acquisitionCost: Number(req.body.acquisitionCost) || 0,
      depreciationMethod: assetDepreciation.method,
      depreciationRatePercent: assetDepreciation.rate,
      usefulLifeYears: assetDepreciation.usefulLifeYears,
      salvageValuePercent: assetDepreciation.salvageValuePercent,
      accumulatedDepreciation: 0,
      netBookValue: 0,
      status: req.body.status || 'ACTIVE',
      supplierName: req.body.supplierName || '',
      invoiceNo: req.body.invoiceNo || '',
      purchaseInvoiceId: req.body.purchaseInvoiceId || null,
      productId: newAssetProductId,
      // Assignment metadata for assets created already-deployed (Assign Fixed
      // Asset flow creates serialized assets straight into POP/customer use).
      assignedType: req.body.assignedType || null,
      assignedCustomerId: req.body.assignedCustomerId || null,
      assignedCustomerName: req.body.assignedCustomerName || null,
      assignedLocationId: req.body.assignedLocationId || null,
      assignedLocationName: req.body.assignedLocationName || null,
      // Employee custody: a unit dispatched to a technician (with the visit that
      // carries the customer) is IN_USE and linked to both the person and the
      // job. The customer attribution stays empty until the install stamps it.
      assignedEmployeeId: req.body.assignedEmployeeId || req.body.employeeId || null,
      assignedEmployeeName: req.body.assignedEmployeeName || null,
      assignedWorkOrderId: req.body.assignedWorkOrderId || req.body.workOrderId || null,
      assignmentDateAD: req.body.assignmentDateAD || null,
      assignmentDateBS: null,
      assignmentNotes: req.body.assignmentNotes || null,
      // Serial of the IN_STOCK unit consumed from branch stock (deploy-from-stock flow).
      deviceSerial: req.body.deviceSerial || null,
      capitalizationSourceType: capitalizationSourceType,
      capitalizationSourceId: capitalizationSourceId,
      capitalizationIdempotencyKey: capitalizationIdempotencyKey,
      // Optional device identity forwarded to the rental-CPE row this flow
      // now creates atomically (PON / MAC are CDR columns, not asset columns).
      devicePonSerial: req.body.devicePonSerial || null,
      deviceMacAddress: req.body.deviceMacAddress || null,
    };

    // Assign Fixed Asset can also DISPATCH a unit to a technician (the fiber
    // team) instead of a customer or a POP. The dispatch is deliberate: status
    // IN_USE, assigned_type EMPLOYEE, the person and the visit recorded — and no
    // assignment date, because the customer's warranty must start when the unit
    // is installed, not when it left the counter.
    const dispatchToEmployee =
      String(req.body.assignedType || '').toUpperCase() === 'EMPLOYEE' ||
      Boolean(newAsset.assignedEmployeeId && !newAsset.assignedCustomerId && !newAsset.assignedLocationId);
    if (dispatchToEmployee) {
      if (!newAsset.assignedEmployeeId) {
        res.status(400).json({ message: 'A technician dispatch needs the employee who will hold the unit.' });
        return;
      }
      newAsset.status = 'IN_USE';
      newAsset.assignedType = 'EMPLOYEE';
      newAsset.assignedCustomerId = null;
      newAsset.assignedCustomerName = null;
      newAsset.assignedLocationId = null;
      newAsset.assignedLocationName = null;
      newAsset.assignmentDateAD = null;
      newAsset.assignmentDateBS = null;
    }

    // A deployment — a unit to a technician, a POP or a customer — takes stock
    // off the shelf and moves a serial with it. `assets-manage` (the route gate)
    // may register a ledger asset without that: the deploy capability is its own
    // matrix entry, and the field technician and front desk do not hold it.
    const deploymentTarget =
      dispatchToEmployee ||
      ['ASSIGNED_TO_CUSTOMER', 'ASSIGNED_TO_LOCATION'].includes(String(newAsset.status)) ||
      req.body.deployFromStock === true;
    if (deploymentTarget) {
      const actor = getUserFromReq(req);
      const mayDeploy = effectivePermission(
        actor,
        'stock-deploy',
        permissionMatrix,
        userPermissionOverrides,
        userPermissionSetGrants
      );
      if (!mayDeploy) {
        res.status(403).json({
          message: `Forbidden: deploying this unit needs the 'stock-deploy' operation. Register it as ACTIVE, or ask for the deploy grant.`,
        });
        return;
      }
    }

    // PostgreSQL first: the invoice date stamped onto the asset must come from
    // the live row, never a stale mirror copy (bootstrap-trim step 5).
    let linkedInvoice: any;
    if (newAsset.purchaseInvoiceId) {
      if (getPgConnected()) {
        const invRes = await pgPool.query(PI_FIND_BY_ID_SQL, [newAsset.purchaseInvoiceId]);
        linkedInvoice = invRes.rows[0];
      } else {
        linkedInvoice = purchaseInvoices.find((invoice) => invoice.id === newAsset.purchaseInvoiceId);
      }
    }
    if (linkedInvoice && !req.body.purchaseInvoiceDateAD && !req.body.purchaseInvoiceDateAd) {
      newAsset.purchaseInvoiceDateAD = linkedInvoice.invoiceDateAD;
      newAsset.purchaseInvoiceDateBS = linkedInvoice.invoiceDateBS;
    }
    // A linked bill is what decides whether capitalisation reclassifies an
    // inventory cost or recognises a payable. An unknown id cannot be guessed:
    // refuse before anything is written rather than post against a bill that
    // does not exist.
    if (newAsset.purchaseInvoiceId && !linkedInvoice) {
      res.status(400).json({
        message: `Linked purchase invoice ${newAsset.purchaseInvoiceId} was not found. Register the bill first, then capitalise the asset.`,
      });
      return;
    }

    // A dispatch names a person and (optionally) the visit the unit is for.
    // Both must belong to the branch whose shelf the unit leaves, and a visit
    // already assigned to a different technician cannot be served by this one.
    if (dispatchToEmployee && getPgConnected()) {
      const employee = (
        await pgPool.query(EMPLOYEE_FOR_ASSET_DISPATCH_SQL, [
          String(newAsset.assignedEmployeeId),
          String(newAsset.branchId),
        ])
      ).rows[0];
      if (!employee) {
        res.status(400).json({ message: 'That technician is not in the selected branch.' });
        return;
      }
      newAsset.assignedEmployeeName = employee.name;
      if (newAsset.assignedWorkOrderId) {
        const order = (
          await pgPool.query(WORK_ORDER_FOR_ASSET_DISPATCH_SQL, [
            String(newAsset.assignedWorkOrderId),
            String(newAsset.branchId),
          ])
        ).rows[0];
        if (!order) {
          res.status(400).json({ message: 'That work order is not in the selected branch.' });
          return;
        }
        if (String(order.status) === 'CANCELLED') {
          res.status(400).json({ message: 'That work order is cancelled; pick a live visit.' });
          return;
        }
        if (order.technicianId && String(order.technicianId) !== String(newAsset.assignedEmployeeId)) {
          res.status(400).json({
            message: `Work order ${order.workOrderNo} is assigned to another technician: reassign the visit before dispatching this unit to ${employee.name}.`,
          });
          return;
        }
        newAsset.assignedWorkOrderId = String(order.id);
      }
    }

    // BS dates are mandatory on asset writes: derive any missing BS date
    // from bs_day_records for the asset's own AD dates; 400 when a calendar
    // day is unseeded (never persist empty, estimated, or hardcoded BS).
    if (!String(newAsset.acquisitionDateBS || '').trim()) {
      const acqBS = await bsDateOr400(res, newAsset.acquisitionDateAD);
      if (!acqBS) return;
      newAsset.acquisitionDateBS = acqBS;
    }
    if (newAsset.assignmentDateAD && !String(newAsset.assignmentDateBS || '').trim()) {
      const asnBS = await bsDateOr400(res, newAsset.assignmentDateAD);
      if (!asnBS) return;
      newAsset.assignmentDateBS = asnBS;
    }
    if (newAsset.purchaseInvoiceDateAD && !String(newAsset.purchaseInvoiceDateBS || '').trim()) {
      const piBS = await bsDateOr400(res, newAsset.purchaseInvoiceDateAD);
      if (!piBS) return;
      newAsset.purchaseInvoiceDateBS = piBS;
    }
    if (newAsset.capitalizationDateAD && !String(newAsset.capitalizationDateBS || '').trim()) {
      const capBS = await bsDateOr400(res, newAsset.capitalizationDateAD);
      if (!capBS) return;
      newAsset.capitalizationDateBS = capBS;
    }
    if (newAsset.placedInServiceDateAD && !String(newAsset.placedInServiceDateBS || '').trim()) {
      const pisBS = await bsDateOr400(res, newAsset.placedInServiceDateAD);
      if (!pisBS) return;
      newAsset.placedInServiceDateBS = pisBS;
    }

    const computedValues = calculateFixedAssetValues({
      ...newAsset,
      acquisitionDateAD: newAsset.acquisitionDateAD,
    });
    newAsset.accumulatedDepreciation = computedValues.accumulatedDepreciation;
    newAsset.netBookValue = computedValues.netBookValue;
    // Deploy-from-stock deduction: an asset created straight into deployment
    // (ASSIGNED_TO_*) from a catalog product consumes one unit of that
    // product's quantity_on_hand at the fulfilling branch. This mirrors the
    // STOCK_OUT the legacy handleCreateAsset path posts, so the flag is opt-in
    // and the two paths can never double-deduct. Serialized units also flip
    // their serial_log row IN_STOCK → POP_LOCATION_ASSIGNED / CUSTOMER_ASSIGNED.
    const deployFromStock = req.body.deployFromStock === true &&
      (['ASSIGNED_TO_LOCATION', 'ASSIGNED_TO_CUSTOMER'].includes(String(newAsset.status)) ||
        (dispatchToEmployee && String(newAsset.status) === 'IN_USE')) &&
      Boolean(newAsset.productId);

    // WTY-4: one supplier coverage per registered asset, keyed by its tag. The
    // operator's expiry wins; otherwise the linked product's supplier term
    // prefills it (12 when no product is linked). A reversed or malformed date
    // refuses the write instead of being clamped. Assets consumed from stock
    // already carry the coverage the purchase invoice captured, so they are not
    // keyed a second time by tag.
    const assetWarrantyStartAD = String(newAsset.acquisitionDateAD).split('T')[0];
    const assetWarrantyProduct = products.find((entry) => entry.id === newAsset.productId);
    const vendorWarranty = resolveWarrantyCoverage({
      covered: req.body.supplierWarrantyCovered,
      endDateAD: req.body.supplierWarrantyEndDateAD,
      startDateAD: assetWarrantyStartAD,
      termMonths: warrantyMonthsFor(assetWarrantyProduct, 'VENDOR'),
      label: 'Supplier warranty expiry',
    });
    if (vendorWarranty.error) return res.status(400).json({ message: vendorWarranty.error });
    const assetWarranty = !deployFromStock && vendorWarranty.covered && vendorWarranty.endDateAD
      ? {
          coverageType: 'VENDOR' as const,
          itemCategory: 'FIXED_ASSET' as const,
          productId: newAsset.productId || null,
          productName: newAsset.name,
          serialNumber: newAsset.tagNumber,
          assetId: newAsset.id,
          branchId: newAsset.branchId,
          partyName: newAsset.supplierName || null,
          sourceType: 'FIXED_ASSET',
          sourceId: newAsset.id,
          sourceNumber: newAsset.tagNumber,
          startDateAD: assetWarrantyStartAD,
          endDateAD: vendorWarranty.endDateAD,
          termMonths: vendorWarranty.termMonths,
          startBasis: 'ACQUISITION_DATE',
          isDemo: false,
        }
      : null;

    // WTY-5: a rental CPE is the moment the customer promise starts. The row
    // is keyed by the device record the deploy transaction creates, so the
    // register can resolve it without guessing from the issue date.
    const sellerWarrantyStartAD = String(
      newAsset.assignmentDateAD || newAsset.acquisitionDateAD
    ).split('T')[0];
    const deployCdrId = `cdr-asset-${newAsset.id}`;
    const sellerWarrantyPlan = deployFromStock
      && newAsset.status === 'ASSIGNED_TO_CUSTOMER'
      && newAsset.deviceSerial
      ? buildSellerCoverageCaptures({
          startDateAD: sellerWarrantyStartAD,
          entries: [{
            deviceSerial: String(newAsset.deviceSerial),
            productId: newAsset.productId || null,
            productName: newAsset.name,
            warrantyCovered: req.body.sellerWarrantyCovered,
            warrantyEndDateAD: req.body.sellerWarrantyEndDateAD,
          }],
          productFor: () => assetWarrantyProduct,
          partyId: newAsset.assignedCustomerId || null,
          partyName: newAsset.assignedCustomerName || null,
          branchId: newAsset.branchId,
          sourceType: 'CUSTOMER_ASSIGNMENT',
          sourceId: deployCdrId,
          sourceNumber: newAsset.tagNumber,
          itemCategory: 'CPE',
          startBasis: 'ISSUE_DATE',
          deviceRecordIdFor: () => deployCdrId,
        })
      : { captures: [], error: null };
    if (sellerWarrantyPlan.error) return res.status(400).json({ message: sellerWarrantyPlan.error });

    if (deployFromStock) {
      const qty = 1;
      const branchId = String(newAsset.branchId);
      let stockRecord: any;
      if (getPgConnected()) {
        const stockRead = await pgPool.query(STOCK_FIND_BY_PRODUCT_BRANCH_SQL, [newAsset.productId, branchId]);
        stockRecord = stockRead.rows[0];
      } else {
        stockRecord = inventoryStock.find((entry) => entry.productId === newAsset.productId && entry.branchId === branchId);
      }
      if (!stockRecord || Number(stockRecord.quantityOnHand) < qty) {
        res.status(400).json({ message: `Insufficient inventory for ${newAsset.name}. Available: ${stockRecord ? Number(stockRecord.quantityOnHand) : 0}, requested: ${qty}.` });
        return;
      }
      const product = products.find((entry) => entry.id === newAsset.productId);
      const txn = {
        id: `txn-asset-${newAsset.id}`,
        transactionNumber: `${newAsset.tagNumber}-1`,
        productId: newAsset.productId,
        productSku: product?.sku || '',
        productName: product?.name || newAsset.name,
        branchId,
        changeType: 'STOCK_OUT' as const,
        quantityBefore: Number(stockRecord.quantityOnHand),
        quantityChanged: -qty,
        quantityAfter: Math.max(0, Number(stockRecord.quantityOnHand) - qty),
        unitCost: Number(newAsset.acquisitionCost) || product?.costPrice || 0,
        referenceDocId: newAsset.tagNumber,
        timestampAD: String(newAsset.acquisitionDateAD).split('T')[0],
        timestampBS: newAsset.acquisitionDateBS,
      };

      if (getPgConnected()) {
        await withTransaction(async (client) => {
          // C3 pattern: lock the stock row and re-verify availability from
          // database truth before writing (mirror pre-flight can race).
          const locked = await client.query(
            STOCK_LOCK_FOR_UPDATE_SQL,
            stockLockForUpdateParams([{ productId: newAsset.productId }], branchId)
          );
          const row = (locked.rows || [])[0] as LockedStockRow | undefined;
          if (!row || Number(row.quantity_on_hand) < qty) {
            throw new OperationError(400, `Insufficient inventory for ${newAsset.name}. Available: ${row ? Number(row.quantity_on_hand) : 0}, requested: ${qty}.`);
          }
          const result = await client.query(STOCK_CONSUME_QOH_SQL, [qty, newAsset.productId, branchId]);
          if (result.rowCount !== 1) {
            throw new Error(`Stock changed before this asset could be registered. Please retry.`);
          }
          // The unit leaves inventory at the row's moving weighted average, and
          // the asset it becomes carries exactly that value.
          const averages = await loadStockAverageCosts(client, branchId, [String(newAsset.productId)]);
          const issueCost = Math.max(
            0,
            Number(averages.get(String(newAsset.productId))) ||
              Number(newAsset.acquisitionCost) ||
              Number(product?.costPrice) ||
              0
          );
          txn.unitCost = issueCost;
          await client.query(TXN_INSERT_ON_CONFLICT_SQL, txnInsertOnConflictParams(txn));
          await postCpeIssueJournal(client, {
            branchId,
            productId: String(newAsset.productId),
            quantity: qty,
            unitCost: issueCost,
            dateAD: String(newAsset.acquisitionDateAD).split('T')[0],
            sourceType: 'CPE_ASSET',
            sourceId: String(newAsset.id),
            memo: `Fixed asset deployment ${newAsset.tagNumber}`,
            actor: getUserFromReq(req)?.email || null,
          });

          // Slice 2: the SHARED gate resolves the unit before any of it moves.
          // This used to be a bare lookup whose `if (rowCount)` silently
          // skipped the register flip when the serial was absent — so a unit
          // that was never received, or one already sold / in transit /
          // damaged / held elsewhere, could be deployed against branch stock
          // anyway, and the register quietly disagreed with the ledger. Now an
          // unresolvable serial refuses the whole request with the register's
          // own reason.
          //
          // MAC is deliberately not matched yet: the Assign Fixed Asset panel
          // still pre-fills a placeholder MAC (removed in Slice 4), so matching
          // it here would refuse genuine deployments.
          // A dispatch to a technician moves the unit's IDENTITY with it: the
          // serial leaves the shelf as IN_CUSTODY under that person in the same
          // transaction that deducts the stock, so the register, the branch
          // shelf and the van can never disagree about the same device.
          if (newAsset.deviceSerial && dispatchToEmployee) {
            await resolveSerialGateInDb(
              client,
              [{
                deviceSerial: String(newAsset.deviceSerial),
                ponSerial: String(newAsset.devicePonSerial || ''),
                macAddress: '',
                productId: String(newAsset.productId || ''),
                productName: String(newAsset.name || ''),
              }],
              { branchId: String(newAsset.branchId), branchLabel: branchLabelFor(String(newAsset.branchId)), matchProduct: true, matchMac: false },
              { action: 'deployed' }
            );
            await issueCustodySerialsInDb(client, {
              employeeId: String(newAsset.assignedEmployeeId),
              productId: String(newAsset.productId || ''),
              branchId: String(newAsset.branchId),
              serials: [String(newAsset.deviceSerial)],
              sourceType: 'FIXED_ASSET',
              sourceId: String(newAsset.id),
              dateAD: String(newAsset.acquisitionDateAD).split('T')[0],
              note: `Dispatched as fixed asset ${newAsset.tagNumber}${newAsset.assignedWorkOrderId ? ` for work order ${newAsset.assignedWorkOrderId}` : ''}`,
            });
          }
          if (newAsset.deviceSerial && !dispatchToEmployee) {
            await resolveSerialGateInDb(
              client,
              [{
                deviceSerial: String(newAsset.deviceSerial),
                ponSerial: String(newAsset.devicePonSerial || ''),
                macAddress: '',
                productId: String(newAsset.productId || ''),
                productName: String(newAsset.name || ''),
              }],
              { branchId: String(newAsset.branchId), branchLabel: branchLabelFor(String(newAsset.branchId)), matchProduct: true, matchMac: false },
              { action: 'deployed' }
            );
            const histRes = await client.query(
              SERIAL_LOG_FIND_IN_STOCK_BY_SERIAL_SQL,
              [String(newAsset.deviceSerial)]
            );
            if (histRes.rowCount) {
              let hist: any[] = [];
              try {
                hist = typeof histRes.rows[0].history_json === 'string'
                  ? JSON.parse(histRes.rows[0].history_json || '[]')
                  : histRes.rows[0].history_json || [];
              } catch {
                hist = [];
              }
              const deployActor = getUserFromReq(req);
              hist.push({
                status: newAsset.status,
                sourceType: 'FIXED_ASSET',
                sourceId: newAsset.id,
                dateAD: newAsset.acquisitionDateAD,
                notes: `Deployed as fixed asset ${newAsset.tagNumber}`,
                // The register's drill-down names the person for a movement it
                // recorded; older movements have no actor and show no line.
                by: deployActor?.name || deployActor?.email || undefined,
              });
              await client.query(
                SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL,
                [newAsset.status === 'ASSIGNED_TO_CUSTOMER' ? 'CUSTOMER_ASSIGNED' : 'POP_LOCATION_ASSIGNED', newAsset.id, JSON.stringify(hist), new Date().toISOString(), histRes.rows[0].id,
                 newAsset.status === 'ASSIGNED_TO_CUSTOMER' ? (newAsset.assignedCustomerId || null) : null,
                 newAsset.status === 'ASSIGNED_TO_CUSTOMER' ? (newAsset.assignedCustomerName || null) : null]
              );
            }
          }

          // Rental-CPE row, same transaction as the deploy (drift guard):
          // the Assign Fixed Asset panel used to fire a SECOND request
          // (createCustomerDevice) after this one committed — if it failed
          // or raced, serial_log said CUSTOMER_ASSIGNED while the Customer
          // Device Serials directory had no row. One transaction = the two
          // registers cannot disagree.
          if (newAsset.status === 'ASSIGNED_TO_CUSTOMER' && newAsset.deviceSerial) {
            {
              const custMeta = await client.query(CUSTOMER_FOR_CDR_INSERT_SQL, [newAsset.assignedCustomerId || '']);
              const cust = (custMeta.rows || [])[0];
              const issuedAD = String(newAsset.assignmentDateAD || newAsset.acquisitionDateAD).split('T')[0];
              const cdrRow: CustomerDeviceRecord = {
                id: `cdr-asset-${newAsset.id}`,
                customerId: newAsset.assignedCustomerId || undefined,
                // The customer master is authoritative for the name: the panel's
                // label carries the code too ("Example Customer 2 (CUS-10292)").
                customerName: cust?.customer_name || newAsset.assignedCustomerName || 'Unknown Customer',
                customerCode: cust?.customer_id || newAsset.assignedCustomerId || 'N/A',
                contactPhone: cust?.contact_number || '',
                installationAddress: cust?.address || '',
                branchId: newAsset.branchId,
                productName: newAsset.name,
                deviceSerial: newAsset.deviceSerial,
                ponSerial: newAsset.devicePonSerial || String(newAsset.deviceSerial),
                macAddress: newAsset.deviceMacAddress || undefined,
                status: 'RENTAL',
                issuedDateAD: issuedAD,
                issuedDateBS: newAsset.assignmentDateBS || newAsset.acquisitionDateBS,
                purchaseBillRef: undefined,
                // Tag-stamped notes: the unassign reversal closes this row via
                // cpeFindPatterns(asset.tagNumber) — keep the marker intact.
                notes: `[RENTAL CPE ASSET - Tag: ${newAsset.tagNumber}]${newAsset.assignmentNotes ? ' ' + newAsset.assignmentNotes : ''}`,
              };
              await registerCustomerDeviceRow(client, cdrRow);
              // Same transaction as the rental row: the promise and the device
              // it covers commit together, so a failed coverage insert cannot
              // leave a deployed unit the register never promised to cover.
              await writeSellerCoveragePlan(client, sellerWarrantyPlan.captures);
            }
          }
        });
      }

      // In-memory mirrors so the UI reflects the deduction immediately.
      stockRecord.quantityOnHand -= qty;
      stockRecord.lastUpdated = new Date().toISOString();
      setTransactionLogs([txn as any, ...transactionLogs]);
      // PG-down demo mode only: flip the mirror serial directly. With PG
      // connected, SERIAL_LOG_ASSIGN_ON_DEPLOY_SQL already ran inside the
      // write transaction above and the register is read from PG on demand.
      if (newAsset.deviceSerial && !getPgConnected()) {
        const sl = serialLogs.find((e) => String(e.deviceSerial || '').trim().toLowerCase() === String(newAsset.deviceSerial).trim().toLowerCase() && e.status === 'IN_STOCK');
        // Slice 2 (demo mode: PostgreSQL down): the SAME gate rule against the
        // in-memory register, so this path refuses exactly what the database
        // path refuses instead of silently skipping an unknown serial. Runs
        // before any mirror mutation below.
        resolveSerialGateInMemory(
          serialLogs,
          [{
            deviceSerial: String(newAsset.deviceSerial),
            ponSerial: String(newAsset.devicePonSerial || ''),
            macAddress: '',
            productId: String(newAsset.productId || ''),
            productName: String(newAsset.name || ''),
          }],
          { branchId: String(newAsset.branchId), branchLabel: branchLabelFor(String(newAsset.branchId)), matchProduct: true, matchMac: false },
          { action: 'deployed' }
        );
        if (sl) {
          sl.status = dispatchToEmployee
            ? 'IN_CUSTODY'
            : newAsset.status === 'ASSIGNED_TO_CUSTOMER'
              ? 'CUSTOMER_ASSIGNED'
              : 'POP_LOCATION_ASSIGNED';
          if (dispatchToEmployee) sl.holderEmployeeId = newAsset.assignedEmployeeId;
          sl.sourceType = 'FIXED_ASSET';
          sl.sourceId = newAsset.id;
          if (newAsset.status === 'ASSIGNED_TO_CUSTOMER') {
            sl.customerId = newAsset.assignedCustomerId || undefined;
            sl.customerName = newAsset.assignedCustomerName || undefined;
          }
          sl.updatedAt = new Date().toISOString();
        }
        // Demo-mode twin of the transactional rental-CPE write above.
        if (newAsset.status === 'ASSIGNED_TO_CUSTOMER') {
          {
            const custObj = customerMasterRecords.find((c) => c.id === newAsset.assignedCustomerId || c.customerId === newAsset.assignedCustomerId);
            const cdrRow: CustomerDeviceRecord = {
              id: `cdr-asset-${newAsset.id}`,
              customerId: newAsset.assignedCustomerId || undefined,
              customerName: custObj?.customerName || newAsset.assignedCustomerName || 'Unknown Customer',
              customerCode: custObj?.customerId || newAsset.assignedCustomerId || 'N/A',
              contactPhone: custObj?.contactNumber || '',
              installationAddress: custObj?.address || '',
              branchId: newAsset.branchId,
              productName: newAsset.name,
              deviceSerial: newAsset.deviceSerial,
              ponSerial: newAsset.devicePonSerial || String(newAsset.deviceSerial),
              macAddress: newAsset.deviceMacAddress || undefined,
              status: 'RENTAL',
              issuedDateAD: String(newAsset.assignmentDateAD || newAsset.acquisitionDateAD).split('T')[0],
              issuedDateBS: newAsset.assignmentDateBS || newAsset.acquisitionDateBS,
              purchaseBillRef: undefined,
              notes: `[RENTAL CPE ASSET - Tag: ${newAsset.tagNumber}]${newAsset.assignmentNotes ? ' ' + newAsset.assignmentNotes : ''}`,
            };
            setCustomerDeviceRecords(upsertCdrMirror(customerDeviceRecords, cdrRow).rows);
            // Demo twin of the seller coverage write.
            for (const capture of sellerWarrantyPlan.captures) recordWarrantyCoverageMirror(capture);
          }
        }
      }
    }

    // The in-memory register write happens only AFTER the deploy transaction
    // committed (and after the demo-mode path completed): a deploy the serial
    // gate refuses must not leave a phantom asset behind in the register.
    const idx = assetRegister.findIndex((a) => a.id === newAsset.id);
    setAssetRegister(idx >= 0 ? withReplaced(assetRegister, idx, newAsset as any) : withPrepended(assetRegister, newAsset as any));
    // Demo-mode twin of the coverage write above.
    if (!getPgConnected() && assetWarranty) recordWarrantyCoverageMirror(assetWarranty);

    if (getPgConnected()) {
      // The asset, its supplier coverage and its ledger entry commit together,
      // so neither a failed coverage insert nor an unmapped posting default can
      // leave a register row that the ledger never capitalised.
      await withTransaction(async (client) => {
        await client.query(ASSET_UPSERT_SQL, assetUpsertParams(newAsset));
        if (assetWarranty) await recordWarrantyCoverage(client, assetWarranty);
        // A unit consumed from branch stock already moved Inventory → Deployed
        // CPE Assets inside the deploy transaction above; capitalising it again
        // would double the asset. Every other acquisition posts here.
        if (!deployFromStock && Number(newAsset.acquisitionCost) > 0) {
          const invoiceId = newAsset.purchaseInvoiceId ? String(newAsset.purchaseInvoiceId) : '';
          const invoicePosted = invoiceId
            ? Boolean(
                (
                  await client.query(JOURNAL_FIND_BY_SOURCE_SQL, ['PURCHASE_INVOICE', invoiceId])
                ).rows[0]
              )
            : false;
          await postFixedAssetAcquisitionJournal(client, {
            assetId: String(newAsset.id),
            tagNumber: String(newAsset.tagNumber),
            branchId: String(newAsset.branchId),
            dateAD: String(newAsset.acquisitionDateAD).split('T')[0],
            cost: Number(newAsset.acquisitionCost),
            purchaseInvoiceId: invoiceId || null,
            purchaseInvoiceNumber: linkedInvoice?.invoiceNumber || null,
            invoicePosted,
            supplierId: linkedInvoice?.supplierId || null,
            supplierName: newAsset.supplierName || linkedInvoice?.supplierName || null,
            paymentMethod: req.body?.paymentMethod || null,
            actor: getUserFromReq(req)?.email || null,
          });
        }
      });
    }
    await logAuditEvent(req, 'ASSIGN_FIXED_ASSET', 'FIXED_ASSETS', `Assigned / Registered Fixed Asset Tag #${newAsset.tagNumber} (${newAsset.name}) at branch ${newAsset.branchId}${deployFromStock ? ` — deducted ${1} unit of ${newAsset.productId} from branch stock` : ''}`);
    res.status(201).json(newAsset);
  } catch (err: any) {
    // A serial the register does not know (or has already moved on) is a
    // caller error: report the register's own reason instead of a 500.
    if (err instanceof SerialGateError) {
      res.status(err.status).json({ message: err.message });
      return;
    }
    console.error('Error creating fixed asset:', err);
    const mapped = errorResponse(err);
    res.status(mapped.status).json({ message: mapped.message });
  }

}

/** Forwarded from inventory.routes.ts (patch_status). */
/**
 * Charge the disposal month up to the disposal date before the disposal
 * journal clears the asset. Without this, a mid-month disposal would either
 * skip the days it was in service (if the month-end run comes later, the
 * disposed row's cost is already gone from the ledger) or leave the loss/gain
 * measured on a stale NBV. The period lock makes the later run a no-op.
 */
async function postFinalDepreciationAtDisposal(
  client: any,
  row: any,
  disposalDateAD: string,
  actor: string | null
): Promise<number> {
  const assetId = String(row.id);
  const period = periodBounds(periodKeyForDate(disposalDateAD));
  const claimed = (
    await client.query(FIXED_ASSET_DEPRECIATION_POSTING_EXISTS_SQL, [assetId, period.periodKey])
  ).rows[0];
  if (claimed) return 0;
  const cost = await readFixedAssetCostValue(client, assetId);
  if (cost < 0.005) return 0;
  // A unit capitalised on (or after) its disposal day was never in service
  // for a full day; charging a rounding cent would only distort the loss.
  const serviceStartAD = String(row.serviceStartAD || '').slice(0, 10);
  if (serviceStartAD && serviceStartAD >= disposalDateAD) return 0;
  const values = periodDepreciation(
    {
      acquisitionCost: cost,
      salvageValuePercent: Number(row.salvageValuePercent) || 0,
      depreciationMethod: row.depreciationMethod,
      depreciationRatePercent: Number(row.depreciationRatePercent) || 0,
      usefulLifeYears: Number(row.usefulLifeYears) > 0 ? Number(row.usefulLifeYears) : null,
      serviceStartAD: String(row.serviceStartAD || '').slice(0, 10),
      serviceEndAD: disposalDateAD,
    },
    period.startDateAD,
    period.endDateAD
  );
  const glPosted = await readFixedAssetDepreciationPosted(client, assetId);
  const ledgerPosted = Number(
    (await client.query(FIXED_ASSET_DEPRECIATION_TOTAL_POSTED_SQL, [assetId])).rows[0]?.posted
  ) || 0;
  const already = Math.max(glPosted, ledgerPosted);
  const target = roundMoney(Math.min(values.targetAccumulated, values.base));
  const amount = roundMoney(Math.max(0, target - already));
  if (amount < 0.005) return 0;
  const claim = (
    await client.query(FIXED_ASSET_DEPRECIATION_POSTING_INSERT_SQL, [assetId, period.periodKey])
  ).rows[0];
  if (!claim) return 0;
  const journal = await postFixedAssetDepreciationJournal(client, {
    assetId,
    tagNumber: String(row.tagNumber || assetId),
    branchId: String(row.branchId || ''),
    periodKey: period.periodKey,
    dateAD: disposalDateAD,
    amount,
    actor,
  });
  if (!journal) return 0;
  const accumulated = roundMoney(already + amount);
  await client.query(FIXED_ASSET_DEPRECIATION_POSTING_UPDATE_SQL, [
    amount,
    journal.id,
    journal.journalNo,
    assetId,
    period.periodKey,
  ]);
  await client.query(FIXED_ASSET_SET_DEPRECIATION_SQL, [
    accumulated,
    roundMoney(Math.max(cost - accumulated, Number(row.salvageValuePercent) ? cost * (Number(row.salvageValuePercent) / 100) : 0)),
    assetId,
  ]);
  return amount;
}

export async function patch_status(req: any, res: Response): Promise<any> {
  let asset: any = null;
  let assetBefore: any = null;
try {
    const { id } = req.params;
    // ASSET-1 took `assets` out of the boot payload, so the in-memory register
    // no longer holds the row this PATCH is about. Read the live row from
    // PostgreSQL: the collection, the custody release and the serial return
    // below all key off its current state, and a missing baseline silently
    // skipped every one of them.
    if (getPgConnected()) {
      asset = (await pgPool.query(ASSET_FIND_BY_ID_SQL, [id])).rows[0] || null;
    } else {
      asset = assetRegister.find((a) => a.id === id) || null;
    }
    assetBefore = asset ? { ...asset } : null;
    const prevStatus = asset ? String(asset.status || '') : '';

    // Deploying an existing unit — to a technician, a POP or a customer — is
    // the same shelf decision the Assign Fixed Asset POST makes, so the deploy
    // cell decides it here too. `assets-manage` (this route's gate) maintains
    // the register; it is not a licence to hand a unit out, and accountants
    // and auditors hold it without `stock-deploy`.
    const requestedStatus = String(req.body?.status || '').toUpperCase();
    const requestedType = String(req.body?.assignedType || '').toUpperCase();
    // A void is an accounting correction, not a status flip: it must post
    // the reversal journal and restore the unit through POST /void.
    if (requestedStatus === 'VOIDED') {
      return res.status(400).json({
        message: 'Void the capitalization through POST /api/fixed-assets/:id/void so the reversal journal is posted.',
      });
    }
    const deployingPatch =
      ['IN_USE', 'ASSIGNED_TO_CUSTOMER', 'ASSIGNED_TO_LOCATION'].includes(requestedStatus) ||
      ['EMPLOYEE', 'CUSTOMER', 'LOCATION'].includes(requestedType);
    if (deployingPatch) {
      const mayDeploy = effectivePermission(
        getUserFromReq(req),
        'stock-deploy',
        permissionMatrix,
        userPermissionOverrides,
        userPermissionSetGrants
      );
      if (!mayDeploy) {
        return res.status(403).json({
          message: `Forbidden: deploying this unit needs the 'stock-deploy' operation. Keep it ACTIVE, or ask for the deploy grant.`,
        });
      }
    }

    // A technician dispatch names a person and (optionally) the visit the unit
    // is for. Both must belong to the branch that holds the asset, which is the
    // same employee-in-branch and work-order-in-branch rule POST /api/assets
    // applies before it writes a dispatch — otherwise a PATCH could hand this
    // branch's unit to another branch's technician against another branch's
    // visit, and the install would then be refused or the wrong customer named.
    if ((requestedType === 'EMPLOYEE' || requestedStatus === 'IN_USE') && getPgConnected()) {
      const dispatchBranchId = String(asset?.branchId || '');
      const employeeId = String(req.body?.assignedEmployeeId || '').trim();
      const workOrderId = String(req.body?.assignedWorkOrderId || '').trim();
      if (!employeeId) {
        return res.status(400).json({ message: 'A technician dispatch needs the employee who will hold the unit.' });
      }
      const employee = (
        await pgPool.query(EMPLOYEE_FOR_ASSET_DISPATCH_SQL, [employeeId, dispatchBranchId])
      ).rows[0];
      if (!employee) {
        return res.status(400).json({ message: 'That technician is not in the branch that holds this asset.' });
      }
      if (workOrderId) {
        const order = (
          await pgPool.query(WORK_ORDER_FOR_ASSET_DISPATCH_SQL, [workOrderId, dispatchBranchId])
        ).rows[0];
        if (!order) {
          return res.status(400).json({ message: 'That work order is not in the branch that holds this asset.' });
        }
      }
    }

    if (asset) Object.assign(asset, req.body);

    // Unassign restock: a deploy-from-stock asset (catalog product created
    // straight into deployment, proven by its STOCK_OUT ledger row) returns
    // one unit to branch stock and its serial back to IN_STOCK. Guarded by
    // the ledger row so non-stock assets (already-registered in the ledger)
    // and duplicate unassign calls never double-restore.
    // IN_USE is the employee custody state: returning a technician's unit to the
    // branch is the same act as unassigning a customer deployment, so it takes
    // the same service (and therefore the same stock-credit rule).
    const isUnassign = String(req.body?.status || '') === 'ACTIVE' &&
      ['ASSIGNED_TO_LOCATION', 'ASSIGNED_TO_CUSTOMER', 'IN_USE'].includes(prevStatus);
    // WTY-4: a disposed asset keeps its coverage history but stops being a
    // current supplier obligation.
    const isDisposal = String(req.body?.status || '') === 'DISPOSED';
    // Moving a DISPOSED row back to any live status is a reversal of the
    // disposal, not an ordinary reassignment: the disposal journal and the
    // disposal date must both come back off.
    const isDisposalReversal =
      prevStatus === 'DISPOSED' &&
      requestedStatus !== '' &&
      requestedStatus !== 'DISPOSED';
    const todayAD = businessDateAD();
    let restockTxn: TransactionLog | null = null;

    if (isUnassign && asset) {
      const branchId = String(asset.branchId || '');
      if (getPgConnected()) {
        // CPE-3/D1: one transaction owns the asset unassign, the stock credit
        // and the linked CPE close. The service keys the ledger on the asset
        // id, so a collection already executed through the approval/status
        // path is a no-op here instead of a second credit.
        let closedCpeId: string | undefined;
        await withTransaction(async (client) => {
          const collected = await collectCpeFixedAsset({
            client,
            assetId: asset.id,
            deviceSerial: asset.deviceSerial,
            requestNumber: `ASSET-UNASSIGN-${asset.id}`,
            todayAD,
            todayBS: todayBs(),
            branchId,
            products,
            changeType: 'MANUAL_ADJUSTMENT',
            actor: getUserFromReq(req)?.email || null,
          });
          restockTxn = collected.ledger;

          // The linked CPE row is closed regardless of whether stock was
          // credited (a registered asset that never drew branch stock still
          // must not stay an active rental for the customer).
          for (const pattern of cpeFindPatterns(asset.tagNumber)) {
            const cpeRes = await client.query(CDR_FIND_ACTIVE_BY_ASSET_TAG_SQL, [pattern]);
            const row = (cpeRes.rows || [])[0];
            if (row?.id) { closedCpeId = row.id; break; }
          }
          if (closedCpeId) {
            const cpeNotesRes = await client.query(CDR_NOTES_BY_ID_SQL, [closedCpeId]);
            const close = buildCpeReversalClose({
              prevNotes: String(cpeNotesRes.rows?.[0]?.notes || ''),
              tag: asset.tagNumber,
              todayAD,
            });
            await client.query(CDR_CLOSE_ON_ASSET_REVERSAL_SQL, [close.status, close.notes, closedCpeId]);
          }

          // Flip the unit's serial back to IN_STOCK at the branch. A unit that
          // was in a technician's custody is IN_CUSTODY (not CUSTOMER_ASSIGNED),
          // so it leaves through the guarded custody release — the same rule the
          // return path uses — rather than the deploy-reversal UPDATE that would
          // match no row and leave the holder behind.
          if (asset.deviceSerial && asset.assignedEmployeeId) {
            await releaseCustodySerialsInDb(client, {
              employeeId: String(asset.assignedEmployeeId),
              productId: String(asset.productId || ''),
              branchId,
              serials: [String(asset.deviceSerial)],
              status: 'IN_STOCK',
              sourceType: 'CUSTODY_RETURN',
              sourceId: String(asset.id),
              dateAD: todayAD,
              note: `Returned to branch ${branchId} from ${asset.assignedEmployeeId}'s custody`,
              strict: false,
            });
          } else if (asset.deviceSerial) {
            await client.query(SERIAL_LOG_RESTORE_ON_UNASSIGN_SQL, [
              asset.id,
              new Date().toISOString(),
              String(asset.deviceSerial),
            ]);
          }
        });

        if (restockTxn) {
          const ledger = restockTxn as TransactionLog;
          const stockRecord = inventoryStock.find(
            (entry) => entry.productId === ledger.productId && entry.branchId === ledger.branchId
          );
          if (stockRecord) {
            stockRecord.quantityOnHand = ledger.quantityAfter;
            stockRecord.lastUpdated = new Date().toISOString();
          }
          setTransactionLogs(withPrepended(transactionLogs, ledger));
        }
      } else if (asset.productId && shouldRestockOnUnassign({ newStatus: req.body?.status, prevStatus, asset, transactionLogs })) {
        const stockRecord = inventoryStock.find((entry) => entry.productId === asset.productId && entry.branchId === branchId);
        const quantityBefore = Number(stockRecord?.quantityOnHand) || 0;
        restockTxn = buildRestockTransaction({ asset, branchId, quantityBefore, todayAD, products });
        if (stockRecord) {
          stockRecord.quantityOnHand += 1;
          stockRecord.lastUpdated = new Date().toISOString();
        }
        setTransactionLogs([restockTxn as any, ...transactionLogs]);
        if (!getPgConnected()) restoreInMemorySerial(serialLogs, asset);
      }

      // Mirror the service's asset rule so the response body and the register
      // show the unassigned row immediately; cache refresh re-derives it from
      // PostgreSQL right after.
      asset.status = 'ACTIVE' as any;
      asset.assignedType = undefined;
      asset.assignedCustomerId = undefined;
      asset.assignedCustomerName = undefined;
      asset.assignedLocationId = undefined;
      asset.assignedLocationName = undefined;
      asset.assignedEmployeeId = undefined;
      asset.assignedEmployeeName = undefined;
      asset.assignedWorkOrderId = undefined;
      asset.assignmentDateAD = undefined;
      asset.assignmentDateBS = undefined;
      asset.assignmentNotes = buildAssetCollectionNotes(asset.assignmentNotes, {
        todayAD,
        requestNumber: `ASSET-UNASSIGN-${asset.id}`,
        serial: asset.deviceSerial,
      });
      asset.deviceSerial = undefined;
      if (restockTxn && asset.productId) {
        await logAuditEvent(req, 'UNASSIGN_FIXED_ASSET', 'FIXED_ASSETS', `Unassigned Fixed Asset Tag #${asset.tagNumber} — restored 1 unit of ${asset.productId} to branch ${branchId} stock`);
      }
    }

    let disposalDateAD: string | null = null;
    let disposalDateBS: string | null = null;
    let disposalReversalDateAD: string | null = null;
    if (isDisposal && prevStatus !== 'DISPOSED') {
      disposalDateAD = String(req.body?.disposalDateAD || todayAD).split('T')[0];
      if (!isAccountingDate(disposalDateAD)) {
        return res.status(400).json({ message: 'Disposal date must be a real date in YYYY-MM-DD form.' });
      }
      disposalDateBS = await bsDateOr400(res, disposalDateAD);
      if (!disposalDateBS) return;
    }
    if (isDisposalReversal) {
      disposalReversalDateAD = String(
        req.body?.reversalDateAD || req.body?.disposalReversalDateAD || todayAD
      ).split('T')[0];
      if (!isAccountingDate(disposalReversalDateAD)) {
        return res.status(400).json({ message: 'Reversal date must be a real date in YYYY-MM-DD form.' });
      }
    }

    if (getPgConnected() && !(isUnassign && asset)) {
      // Persist the full assignment payload, not just status: the Assign
      // Fixed Asset flow sends assignedType/customer/location and dates, and
      // clearing any of them (unassign) must also reach the database. An
      // asset unassign is already fully written by the lifecycle service.
      const b = req.body || {};
      const assignmentDateAD = b.assignmentDateAD
        ? String(b.assignmentDateAD).split('T')[0]
        : null;
      let assignmentDateBS: string | null = null;
      if (assignmentDateAD) {
        const derived = await bsDateOr400(res, assignmentDateAD);
        if (!derived) return;
        assignmentDateBS = derived;
      }
      await withTransaction(async (client) => {
        // A reversal posts the contra and removes the disposal date in the
        // same transaction as the status flip. A closed period refuses here,
        // before the row says ACTIVE while the ledger still says disposed.
        if (isDisposalReversal && asset) {
          await postFixedAssetDisposalReversalJournal(client, {
            assetId: id,
            tagNumber: String(asset.tagNumber || id),
            branchId: String(asset.branchId || ''),
            dateAD: disposalReversalDateAD as string,
            reason: String(req.body?.reversalReason || req.body?.reason || 'disposal reversed'),
            actor: getUserFromReq(req)?.email || null,
          });
          await client.query(ASSET_CLEAR_DISPOSAL_DATE_SQL, [id]);
        }
        await client.query(ASSET_SET_ASSIGNMENT_SQL, [
          b.status || 'ACTIVE',
          b.assignedType || null,
          b.assignedCustomerId || null,
          b.assignedCustomerName || null,
          b.assignedLocationId || null,
          b.assignedLocationName || null,
          b.assignedEmployeeId || null,
          b.assignedEmployeeName || null,
          b.assignedWorkOrderId || null,
          // A technician dispatch carries no assignment date: the customer's
          // warranty starts at installation, and a PATCH must not invent one.
          String(b.assignedType || '').toUpperCase() === 'EMPLOYEE' ? null : assignmentDateAD,
          String(b.assignedType || '').toUpperCase() === 'EMPLOYEE' ? null : assignmentDateBS,
          b.assignmentNotes || null,
          id,
        ]);
        // An existing ledger unit dispatched through this PATCH must take its
        // identity with it: the serial moves into the technician's custody in
        // the same transaction, or the dispatch is refused rather than leaving
        // an asset that says IN_USE while the register still says IN_STOCK.
        const employeeChanged =
          String(b.assignedType || '').toUpperCase() === 'EMPLOYEE' &&
          String(b.assignedEmployeeId || '') &&
          String(b.assignedEmployeeId) !== String(assetBefore?.assignedEmployeeId || '');
        if (employeeChanged && assetBefore?.deviceSerial) {
          await issueCustodySerialsInDb(client, {
            employeeId: String(b.assignedEmployeeId),
            productId: String(assetBefore.productId || ''),
            branchId: String(assetBefore.branchId || ''),
            serials: [String(assetBefore.deviceSerial)],
            sourceType: 'FIXED_ASSET',
            sourceId: String(assetBefore.id),
            dateAD: todayAD,
            note: `Dispatched to ${b.assignedEmployeeId}`,
          });
        }
        // Disposal is the one status change that removes value from the
        // ledger, so it posts in the same transaction as the status row: a
        // failed journal leaves the asset ACTIVE rather than half-disposed.
        // Repeating the same disposal is a no-op; a second *journal* is
        // refused by the posting service.
        if (isDisposal && prevStatus !== 'DISPOSED') {
          const row = (await client.query(FIXED_ASSET_ACCOUNTING_ROW_SQL, [id])).rows[0];
          if (!row) throw new OperationError(404, 'Fixed asset not found.');
          const actor = getUserFromReq(req)?.email || null;
          // Charge the days in service up to the disposal date first: the
          // disposal journal then clears an accumulated balance that already
          // includes them, and the month-end run sees the period claimed.
          await postFinalDepreciationAtDisposal(client, row, disposalDateAD as string, actor);
          await postFixedAssetDisposalJournal(client, {
            assetId: String(row.id),
            tagNumber: String(row.tagNumber || id),
            branchId: String(row.branchId || ''),
            dateAD: disposalDateAD as string,
            proceeds: Number(b.disposalProceeds) || 0,
            paymentMethod: b.disposalPaymentMethod || b.paymentMethod || null,
            actor,
          });
          await client.query(ASSET_SET_DISPOSAL_DATE_SQL, [
            disposalDateAD,
            disposalDateBS,
            String(row.id),
          ]);
        }
        if (isDisposal) await supersedeVendorCoverageForAsset(client, id);
      });
    }
    if (isDisposal && !getPgConnected()) supersedeVendorCoverageForAssetMirror(id);
    await logAuditEvent(req, 'UPDATE_ASSET_STATUS', 'FIXED_ASSETS', `Updated Fixed Asset status to ${req.body.status || 'UPDATED'}`);
    res.json(asset || req.body);
  } catch (err: any) {
    // A failed transaction leaves the database untouched; put the in-memory
    // row back too so the screen does not show an unassign the DB refused.
    if (asset && assetBefore) Object.assign(asset, assetBefore);
    if (err instanceof SerialCustodyRefusal) {
      return res.status(err.status).json({ message: err.message, code: err.code });
    }
    const { status: errStatus, message } = errorResponse(err);
    if (errStatus >= 500) console.error('Error updating asset status:', err);
    res.status(errStatus).json({ message });
  }

}

/** Forwarded from inventory.routes.ts (get_stockOperations). */
export async function get_stockOperations(req: any, res: Response): Promise<any> {
const { branchId, type, status, query, dateFromAD, dateToAD, page, pageSize, all, cursor, limit } = req.query;
  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId, dateFrom: dateFromAD, dateTo: dateToAD, report: true,
  })) return;
  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'stock_operations', 2);
  if (cursor !== undefined && !parsedCursor) {
    return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The stock-operations cursor is invalid. Reload the list and retry.' });
  }
  // Paged mode: ?page=N (with optional pageSize) returns an envelope with the
  // page slice, the filtered total, and per-status counts. ?all=1 returns
  // every filtered row (CSV export). No page param keeps the legacy
  // full-array shape for existing callers (bootstrap consumers, damage
  // tracking).
  const wantsPaged = page !== undefined || pageSize !== undefined || all === '1' || wantsCursor;
  // Mirror step 3: when PG is up the list is ALWAYS read live — even the
  // unfiltered legacy shape (previously it served the mirror while the paged
  // path read PG). The mirror below is demo mode / PG-down fallback only.
  if (getPgConnected()) {
    try {
      const opts = { branchId, type, status, query, dateFromAD, dateToAD };
      if (wantsCursor && all !== '1') {
        const size = keysetLimit(limit, 50, 500);
        const q = buildStockOperationKeysetQuery(
          opts,
          parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
          size
        );
        const r = await pgPool.query(q.sql, q.params);
        const hasMore = r.rows.length > size;
        const items = hasMore ? r.rows.slice(0, size) : r.rows;
        const statusQ = buildStockOperationStatusCountQuery(opts);
        const statusR = await pgPool.query(statusQ.sql, statusQ.params);
        const statusCounts: Record<string, number> = {};
        for (const row of statusR.rows) statusCounts[String(row.status)] = Number(row.count);
        const last = items[items.length - 1];
        const nextCursor = hasMore && last
          ? encodeKeysetCursor('stock_operations', [cursorTimestamp(last.createdAt), String(last.id)])
          : null;
        return res.json(keysetEnvelope(items, nextCursor, hasMore, { statusCounts }));
      }
      if (wantsPaged) {
        const size = Math.max(1, Math.min(500, Number(pageSize) || 50));
        const n = Math.max(1, Math.min(Math.max(1, Math.floor(10000 / size)), Number(page) || 1));
        const countR = await pgPool.query(buildStockOperationCountQuery(opts).sql, buildStockOperationCountQuery(opts).params);
        const totalItems = Number(countR.rows[0]?.count || 0);
        const statusQ = buildStockOperationStatusCountQuery(opts);
        const statusR = await pgPool.query(statusQ.sql, statusQ.params);
        const statusCounts: Record<string, number> = {};
        for (const row of statusR.rows) statusCounts[String(row.status)] = Number(row.count);
        const listQ = buildStockOperationPagedQuery(opts, all === '1' ? undefined : { page: n, pageSize: size });
        const r = await pgPool.query(listQ.sql, listQ.params);
        return res.json({
          data: r.rows,
          page: all === '1' ? 1 : n,
          pageSize: all === '1' ? totalItems : size,
          totalItems,
          statusCounts,
        });
      }
      const { sql: q, params } = buildStockOperationPagedQuery(opts);
      const r = await pgPool.query(q, params);
      return res.json(r.rows);
    } catch (err) {
      console.error('Error fetching stock ops from DB:', err);
    }
  }
  if (branchId && branchId !== 'ALL') {
    return res.json(
      stockOperations.filter((op) => op.branchId === branchId || op.destinationWarehouseId === branchId)
    );
  }
  res.json(stockOperations);

}

/** Forwarded from inventory.routes.ts (post_stockOperations). */
export async function post_stockOperations(req: any, res: Response): Promise<any> {
try {
    // Finding 8: an optional `Idempotency-Key` answers a retry with the first
    // attempt's response instead of moving the same stock twice. No header means
    // the legacy behaviour, so an existing caller is untouched.
    const idemKey = idempotencyKeyOf(req);
    const idemScope = 'stock.operations';
    const idemSnapshot = idempotencySnapshot(req);
    const replayed = await replayStockRequest(idemScope, idemSnapshot, idemKey);
    if (replayed) return res.status(201).json(replayed.body);

    const opType = req.body.type || 'DAMAGE';
    // Never fall back to a hard-coded demo branch id: on a database whose real
    // branches are BR-KTM/BR-PKR/BR-BTL/BR-DHN, defaulting the destination to
    // WH001 wrote a destination_warehouse_id that violates the FK.
    const opBranchId = req.body.branchId || branches[0]?.id;
    const branchObj = branches.find((b) => b.id === opBranchId);
    const destWarehouseObj = branches.find((b) => b.id === (req.body.destinationWarehouseId || opBranchId));
    const items = req.body.items || [];
    // MANUAL_ADJUSTMENT carries a SIGNED quantity (negative draws stock,
    // positive credits it); every other type draws stock and keeps the legacy
    // absolute fallback for the single-item request shape.
    const manualDeltaOf = (item: any): number =>
      opType === 'MANUAL_ADJUSTMENT' ? Number(item.quantity) || 0 : 0;
    const usesDamagedPool = (item: any): boolean =>
      opType === 'DISPOSAL' || item.condition === 'DAMAGED_STOCK';
    const operationItems = items.length > 0
      ? items
      : req.body.productId
      ? [{ productId: req.body.productId, productName: req.body.productName || '', quantity: opType === 'MANUAL_ADJUSTMENT' ? (Number(req.body.quantityChanged) || 0) : Math.abs(Number(req.body.quantityChanged) || 0), deviceSerials: req.body.deviceSerials || [] }]
      : [];
    // QTY-1: every line quantity is a whole number. Drawing lines are already
    // bounded by the stock/damaged pool they draw from (the availability check
    // below), so they pass `uncapped` — a bulk write-off of accumulated damage
    // stays possible. MANUAL_ADJUSTMENT can credit stock with no pool bound,
    // so it keeps the signed ceiling (and a zero-delta no-op stays valid).
    const quantityRefusal = firstLineQuantityRefusal(operationItems, {
      allowSigned: opType === 'MANUAL_ADJUSTMENT',
      uncapped: opType !== 'MANUAL_ADJUSTMENT',
    });
    if (quantityRefusal) {
      res.status(400).json({ message: quantityRefusal });
      return;
    }
    // DISPOSAL writes units off the damaged pool and MANUAL_ADJUSTMENT can
    // credit stock — both move inventory, so both join the drawing types in
    // the lock + guarded-apply path (stock-movement audit).
    const stockConsumingType = ['DAMAGE', 'PULLOUT', 'STOCK_OUT', 'CONSUMABLE_ISSUE', 'DISPOSAL', 'MANUAL_ADJUSTMENT'].includes(opType);
    // Serial/PON register checks only apply to operations that DRAW serialized
    // units out of stock; disposals draw quarantined units and manual credits
    // have no serials to match against the IN_STOCK register.
    const serialValidatedType = ['DAMAGE', 'PULLOUT', 'STOCK_OUT', 'CONSUMABLE_ISSUE'].includes(opType);
    if (stockConsumingType) {
      for (const item of operationItems) {
        const product = products.find((entry) => entry.id === item.productId);
        let stockRecord: any;
        if (getPgConnected()) {
          const stockRead = await pgPool.query(STOCK_FIND_BY_PRODUCT_BRANCH_SQL, [item.productId, req.body.branchId]);
          stockRecord = stockRead.rows[0];
        } else {
          stockRecord = inventoryStock.find((entry) => entry.productId === item.productId && entry.branchId === req.body.branchId);
        }
        const manualDelta = manualDeltaOf(item);
        const quantity = opType === 'MANUAL_ADJUSTMENT' ? Math.abs(manualDelta) : Number(item.quantity) || 0;
        const availableQuantity = usesDamagedPool(item)
          ? Number(stockRecord?.damagedQty) || 0
          : Number(stockRecord?.quantityOnHand) || 0;
        if (opType === 'MANUAL_ADJUSTMENT' && manualDelta === 0) {
          continue; // zero-delta adjustment: no stock movement to verify
        }
        if (opType === 'MANUAL_ADJUSTMENT' && manualDelta > 0) {
          if (quantity < 1) {
            res.status(400).json({ message: `Invalid adjustment quantity for ${item.productName || item.productId}.` });
            return;
          }
        } else if (!stockRecord || quantity < 1 || availableQuantity < quantity) {
          res.status(400).json({ message: `Insufficient inventory for ${item.productName || item.productId}. Available: ${availableQuantity}, requested: ${quantity}.` });
          return;
        }
        const isSerialized = serialValidatedType && (product ? product.requiresSerialTracking !== false && product.trackingType !== 'QUANTITY_ONLY' : true);
        if (isSerialized) {
          const serialEntries = item.deviceSerials || [];
          if (serialEntries.length < quantity) {
            res.status(400).json({ message: `Serial/PON details are required for every unit of ${item.productName || item.productId}.` });
            return;
          }
          // Slice 2: the RESOLUTION used to happen here against
          // `customerDeviceRecords` — an in-memory mirror, read outside the
          // transaction, that no longer carries stock units at all (the
          // register does). The shared gate below resolves each serial against
          // `serial_log` under the operation's own lock instead, so a stale
          // mirror can no longer accept or refuse a unit. Only the cheap shape
          // gate stays here; it needs no database.
        }
      }
    }
    // C1: totalValue is ALWAYS recomputed server-side from quantities and
    // resolved unit costs — a client-supplied per-item totalValue is ignored.
    // The unit-cost fallback chain matches the movement ledger below.
    let totalValue = 0;
    if (items.length > 0) {
      totalValue = computeOperationTotalValue(items, (it: any) => {
        const product = products.find((entry) => entry.id === it.productId);
        return Number(it.unitCost ?? it.costPerUnit ?? req.body.costPerUnit) || product?.costPrice || 0;
      });
    } else if (req.body.quantityChanged && req.body.costPerUnit) {
      totalValue = computeLegacyOperationTotalValue(req.body.quantityChanged, req.body.costPerUnit);
    }

    // BS calendar gate: a stock operation may only be posted when its date has
    // a seeded BS day record in bs_day_records (Nepali date is mandatory).
    const rawOpDateAD = req.body.dateAD || req.body.dateAd;
    const opDateMismatch = detectDateTypeMismatch(rawOpDateAD, 'dateAD');
    if (opDateMismatch) {
      res.status(400).json({ message: opDateMismatch, dateTypeMismatch: true });
      return;
    }
    const opDateAD = String(rawOpDateAD || businessDateAD()).split('T')[0];
    // Shared derive-or-400 resolver: the refusal carries bsDateReason +
    // calendarCoverage so the client can offer the seeding screen.
    const opDateBS = await bsDateOr400(res, opDateAD);
    if (!opDateBS) return;

    // A consumable issue is a custody movement: the units leave the shelf and
    // enter one person's hands. A typed name is not an identity, so it cannot
    // carry custody — the employee is required and must belong to the issuing
    // branch. (Without a database the legacy demo path keeps its old shape.)
    const personDirected = opType === 'CONSUMABLE_ISSUE' && getPgConnected();
    let custodyEmployee: { id: string; name: string; code: string; branchId: string } | null = null;
    let custodyGroupId: string | null = null;
    if (personDirected) {
      const employeeId = String(req.body.employeeId || '').trim();
      if (!employeeId) {
        return res.status(400).json({
          message: 'Choose the employee these units are issued to: employeeId is required for a consumable issue.',
          code: 'EMPLOYEE_REQUIRED',
        });
      }
      const found = await findCustodyEmployee(employeeId);
      if (!found) {
        return res.status(400).json({ message: 'That employee does not exist.', code: 'UNKNOWN_EMPLOYEE' });
      }
      if (found.branchId !== opBranchId) {
        return res.status(400).json({
          message: 'That employee is not in the selected branch.',
          code: 'EMPLOYEE_OUTSIDE_BRANCH',
        });
      }
      custodyEmployee = found;
      custodyGroupId = randomUUID();
    }

    // Map operation type to document type code for numbering:
    // DAMAGE → DMG, PULLOUT → PLT, STOCK_OUT → SALE, CONSUMABLE_ISSUE → CON,
    // MANUAL_ADJUSTMENT → SA, others → their first 4 letters.
    const opTypeDocMap: Record<string, string> = {
      DAMAGE: 'DMG',
      PULLOUT: 'PLT',
      STOCK_OUT: 'SALE',
      CONSUMABLE_ISSUE: 'CON',
      MANUAL_ADJUSTMENT: 'SA',
      DISPOSAL: 'DSP',
    };
    const docType = opTypeDocMap[opType] || opType.slice(0, 4).toUpperCase();
    const newOp = {
      ...req.body,
      id: req.body.id || `op-${Date.now()}`,
      referenceNumber: req.body.referenceNumber || (await issueNextDocNumber(opBranchId, docType, opDateAD)),
      // Date integrity: the AD date stays in the AD column, and the BS date is
      // ALWAYS derived from the seeded bs_day_records DB record for that AD
      // date. A client-supplied dateBS can never override it (prevents
      // BS-in-AD / AD-in-BS mismatches from reaching the database).
      dateAD: opDateAD,
      dateBS: opDateBS,
      totalValue,
      fiscalYear: req.body.fiscalYear || getFiscalYearCodeForDate(opDateAD),
      branchName: branchObj?.name || req.body.branchName || 'Branch',
      destinationWarehouseId: destWarehouseObj?.id || req.body.destinationWarehouseId || opBranchId,
      destinationWarehouseName: destWarehouseObj?.name || req.body.destinationWarehouseName || 'Headquarters Warehouse',
      status: req.body.status || (opType === 'PULLOUT' ? 'DISPATCHED' : 'LOGGED'),
      // The document names the person it issued to (the legacy free-text name is
      // kept for display/register search) and the group its movements share.
      technicianName: custodyEmployee?.name || req.body.technicianName || null,
      employeeId: custodyEmployee?.id || null,
      custodyGroupId,
      workOrderRef: req.body.workOrderRef || null,
    };

    // WTY-5: a retail sale starts the customer promise on every sold serial.
    // Planned before any write so a missing expiry on a covered line refuses
    // the sale instead of silently inventing the product default.
    const sellerWarrantyPlan = opType === 'STOCK_OUT'
      ? buildSellerCoverageCaptures({
          startDateAD: opDateAD,
          entries: operationItems.flatMap((item: any) =>
            (Array.isArray(item?.deviceSerials) ? item.deviceSerials : [])
              .map((entry: any) => String(typeof entry === 'string' ? entry : entry?.deviceSerial || '').trim())
              .filter((serial: string) => serial.length > 0)
              .map((serial: string) => ({
                deviceSerial: serial,
                productId: item.productId || null,
                productName: item.productName || 'Product',
                warrantyCovered: item.sellerWarrantyCovered,
                warrantyEndDateAD: item.sellerWarrantyEndDateAD,
              }))
          ),
          productFor: (productId) => products.find((entry) => entry.id === productId),
          partyId: req.body.customerId || null,
          partyName: req.body.customerName || null,
          branchId: opBranchId,
          sourceType: 'STOCK_OPERATION',
          sourceId: newOp.id,
          sourceNumber: newOp.referenceNumber || null,
          itemCategory: 'SOLD_PRODUCT',
          startBasis: 'SALE_DATE',
        })
      : { captures: [], error: null };
    if (sellerWarrantyPlan.error) {
      res.status(400).json({ message: sellerWarrantyPlan.error });
      return;
    }

    // Slice 2: plan the units this operation draws and resolve them through the
    // ONE shared gate — under the transaction's own row lock below, so the
    // unit cannot change between "is it ours?" and "consume it". A refusal
    // names the register's own reason and the operation posts nothing.
    const serialGatePlan = serialValidatedType
      ? planSerialGateEntries(operationItems as Array<Record<string, any>>, products as any[])
      : { entries: [], error: null as string | null };
    if (serialGatePlan.error) {
      res.status(400).json({ message: serialGatePlan.error });
      return;
    }
    const gateAction = opType === 'DAMAGE'
      ? 'marked damaged'
      : opType === 'PULLOUT'
        ? 'pulled out'
        : opType === 'STOCK_OUT'
          ? 'sold'
          : 'issued';
    const gateRules = {
      branchId: String(newOp.branchId || opBranchId),
      branchLabel: branchLabelFor(String(newOp.branchId || opBranchId)),
      matchProduct: true,
      // A PON the operator typed is always checked against the register; a
      // blank one is not demanded here, because PON is mandatory only for
      // SERIAL_MAC_PON products.
      matchPonWhenProvided: true,
      matchMac: false,
    };

    // Keep the movement ledger authoritative for stock operations as well as
    // purchase invoices and transfers. Pullouts from damaged stock do not
    // change available quantity_on_hand, so they are intentionally excluded
    // from this quantity ledger — as are zero-delta manual adjustments (no
    // movement happened). DISPOSAL rows carry the DAMAGED pool before/after
    // (quantity_on_hand never held those units); every other row is
    // quantity_on_hand semantics with before + changed = after.
    const operationTransactionItems: any[] = [];
    const operationTransactions: TransactionLog[] = operationItems
      .filter((item: any) => !(opType === 'PULLOUT' && item.condition === 'DAMAGED_STOCK'))
      .filter((item: any) => !(opType === 'MANUAL_ADJUSTMENT' && (Number(item.quantity) || 0) === 0))
      .map((item: any, index: number) => {
        operationTransactionItems.push(item);
        const stockRecord = inventoryStock.find(
          (entry) => entry.productId === item.productId && entry.branchId === newOp.branchId
        );
        const product = products.find((entry) => entry.id === item.productId);
        const quantity = Number(item.quantity) || 1;
        const manualDelta = manualDeltaOf(item);
        const quantityBefore = opType === 'DISPOSAL'
          ? Number(stockRecord?.damagedQty) || 0
          : Number(stockRecord?.quantityOnHand) || 0;
        // DAMAGE ops move units from usable to damaged (still consuming
        // quantity_on_hand); PULLOUT / STOCK_OUT / CONSUMABLE_ISSUE consume
        // quantity_on_hand; DISPOSAL shrinks the damaged pool only;
        // MANUAL_ADJUSTMENT applies its signed quantity verbatim.
        const quantityChanged = opType === 'DISPOSAL'
          ? -Math.abs(quantity)
          : opType === 'MANUAL_ADJUSTMENT'
            ? manualDelta
            : -(opType === 'DAMAGE' ? quantity : Math.abs(quantity));
        const quantityAfter = opType === 'DISPOSAL'
          ? Math.max(0, quantityBefore - Math.abs(quantity))
          : opType === 'MANUAL_ADJUSTMENT'
            ? Math.max(0, quantityBefore + manualDelta)
            : Math.max(0, quantityBefore - quantity);
        return {
          id: `txn-${newOp.id}-${item.productId}-${index}`,
          transactionNumber: `${newOp.referenceNumber}-${index + 1}`,
          productId: item.productId,
          productSku: product?.sku || item.sku || '',
          productName: product?.name || item.productName || 'Product',
          branchId: newOp.branchId,
          changeType: (opType === 'DAMAGE' ? 'DAMAGE' : opType) as TransactionLog['changeType'],
          quantityBefore,
          quantityChanged,
          quantityAfter,
          unitCost: Number(item.unitCost ?? item.costPerUnit ?? newOp.costPerUnit) || product?.costPrice || 0,
          referenceDocId: newOp.referenceNumber,
          timestampAD: new Date(`${newOp.dateAD}T00:00:00.000Z`).toISOString(),
          timestampBS: newOp.dateBS,
        };
      });

    // Resolve and stamp the dispatch cost on every line before any stock or
    // journal write. A usable line with no usable cost is refused; a damaged
    // pullout carries zero value. Receipts read this stored dispatch cost, so
    // a later source-average change cannot break the transfer tie.
    const stampOperationCosts = (costOfItem: (item: any) => number): void => {
      for (const item of operationItems as any[]) {
        const damagedPullout =
          opType === 'PULLOUT' && String(item.condition || '').toUpperCase() === 'DAMAGED_STOCK';
        const zeroManual = opType === 'MANUAL_ADJUSTMENT' && manualDeltaOf(item) === 0;
        const resolved = damagedPullout || zeroManual ? 0 : Number(costOfItem(item)) || 0;
        if (!damagedPullout && !zeroManual && !(resolved > 0)) {
          throw new ApiError(
            400,
            `Cannot post ${opType} for ${item.productName || item.productId || 'item'}: no usable stock cost is available. Set a product cost or stock average cost first.`
          );
        }
        item.unitCost = resolved;
      }
      totalValue = computeOperationTotalValue(operationItems as any[], (it: any) => Number(it.unitCost) || 0);
      newOp.items = operationItems;
      newOp.totalValue = totalValue;
      for (let index = 0; index < operationTransactions.length; index++) {
        const item = operationTransactionItems[index];
        operationTransactions[index].unitCost = Number(item?.unitCost) || 0;
      }
    };

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        // C3 (mirror step 4): lock the affected inventory_stock rows and
        // re-verify availability from DATABASE truth before writing. The
        // mirror pre-flight above can race concurrent writers; from here on
        // the locked rows cannot change until commit. Serializing on
        // product_id keeps the lock order deterministic (no deadlocks).
        if (stockConsumingType) {
          const locked = await client.query(
            STOCK_LOCK_FOR_UPDATE_SQL,
            stockLockForUpdateParams(operationItems as Array<{ productId: string }>, newOp.branchId)
          );
          const lockedMap = new Map<string, LockedStockRow>(
            (locked.rows || []).map((r: LockedStockRow) => [r.product_id, r])
          );
          // Rebuild each ledger row's before/after from the LOCKED DB truth:
          // the mirror the rows were drafted from can be stale, and an
          // inaccurate quantity_before/after would break the ledger's
          // before + changed = after invariant for concurrent movements.
          const runningBefore = new Map<string, number>();
          for (const txn of operationTransactions) {
            const row = lockedMap.get(txn.productId);
            const pool = opType === 'DISPOSAL' ? 'damaged' : 'qoh';
            const key = `${pool}:${txn.productId}`;
            const initial = opType === 'DISPOSAL'
              ? Number(row?.damaged_qty) || 0
              : Number(row?.quantity_on_hand) || 0;
            const before = runningBefore.has(key) ? (runningBefore.get(key) as number) : initial;
            txn.quantityBefore = before;
            txn.quantityAfter = Math.max(0, before + txn.quantityChanged);
            runningBefore.set(key, txn.quantityAfter);
          }
          // Availability is aggregated PER PRODUCT (and pool): two lines of the
          // same product must not each fit inside the same locked balance. The
          // refusal is an OperationError so the client sees a 400 with the
          // numbers instead of a generic 500.
          const requestedUsable = new Map<string, { qty: number; name: string }>();
          const requestedDamaged = new Map<string, { qty: number; name: string }>();
          for (const item of operationItems) {
            const manualDelta = manualDeltaOf(item);
            if (opType === 'MANUAL_ADJUSTMENT' && manualDelta >= 0) continue; // credit needs no existing row
            const quantity = opType === 'MANUAL_ADJUSTMENT' ? -manualDelta : Number(item.quantity) || 0;
            const bag = usesDamagedPool(item) ? requestedDamaged : requestedUsable;
            const entry = bag.get(item.productId) || { qty: 0, name: String(item.productName || item.productId) };
            entry.qty += quantity;
            bag.set(item.productId, entry);
          }
          for (const [productId, requested] of requestedDamaged) {
            const row = lockedMap.get(productId);
            const available = row ? Number(row.damaged_qty) || 0 : 0;
            if (available < requested.qty) {
              throw new OperationError(400, `Insufficient damaged stock for ${requested.name}. Available: ${available}, requested: ${requested.qty}.`);
            }
          }
          for (const [productId, requested] of requestedUsable) {
            const row = lockedMap.get(productId);
            const available = row ? Number(row.quantity_on_hand) || 0 : 0;
            if (available < requested.qty) {
              throw new OperationError(400, `Insufficient inventory for ${requested.name}. Available: ${available}, requested: ${requested.qty}.`);
            }
          }
        }

        // WAC for this document, read under the row lock before any quantity
        // moves. The same cost feeds the journal and the movement ledger.
        const stockValueCosts = await loadStockAverageCosts(
          client,
          newOp.branchId,
          operationItems.map((item: any) => String(item.productId || ''))
        );
        stampOperationCosts((item: any) => {
          const average = stockValueCosts.get(String(item.productId));
          const explicitCost = Number(item.unitCost ?? item.costPerUnit ?? newOp.costPerUnit) || 0;
          const fallback =
            explicitCost > 0
              ? explicitCost
              : Number(products.find((entry) => entry.id === item.productId)?.costPrice) || 0;
          return average && average > 0 ? average : fallback;
        });

        // Slice 2: resolve every unit this operation consumes against the
        // register, inside the same transaction that moves the stock. Locks the
        // register rows, so a serial sold/assigned/damaged since the mirror was
        // read is refused here rather than consumed twice.
        await resolveSerialGateInDb(client, serialGatePlan.entries, gateRules, {
          action: gateAction,
          productName: (entry) => entry.productName,
        });

        // SCALE-3: provision the month before the row lands, so a stock
        // operation never ends up in the DEFAULT catch-all (where it could not
        // be pruned) just because its month had no child yet. Same function the
        // boot provisioner and `check:partitions` call.
        await client.query(ENSURE_STOCK_OPERATION_PARTITION_SQL, [newOp.dateAD]);
        await client.query(
          STOCK_OPERATION_INSERT_SQL,
          stockOperationInsertParams(newOp, opType, totalValue, JSON.stringify(operationItems))
        );

        // One writer for the physical move: the custody ledger takes the units
        // out of branch stock (the guarded decrement below is skipped for this
        // type), so the shelf, the person's holding and the ledger cannot
        // disagree. A shortfall throws and rolls the whole document back.
        if (personDirected && custodyEmployee) {
          for (const item of operationItems) {
            await issueEmployeeStockInTransaction(
              client,
              {
                employeeId: custodyEmployee.id,
                productId: String(item.productId),
                branchId: String(newOp.branchId),
                quantity: Number(item.quantity) || 0,
                workOrderId: String(req.body.workOrderId || '').trim() || null,
                reason: `${newOp.reason} (${newOp.referenceNumber})`,
                // The operation already refused an item without one serial per
                // unit and moved those rows into custody in this transaction, so
                // the custody writer only records the movement.
                serialsHandled: true,
                actor: stockActor(req) || 'system',
                // The operation posts STOCK_OPERATION below; custody must not
                // post a second journal for the same units.
                postValue: false,
              },
              newOp.custodyGroupId
            );
          }
        }

        for (const item of operationItems) {
          const qty = Number(item.quantity) || 1;
          const manualDelta = manualDeltaOf(item);
          let result;
          if (opType === 'DAMAGE') {
            result = await client.query(STOCK_DAMAGE_APPLY_SQL, [qty, item.productId, newOp.branchId]);
          } else if (opType === 'PULLOUT') {
            result = await client.query(
              item.condition === 'DAMAGED_STOCK' ? STOCK_RELEASE_DAMAGED_SQL : STOCK_CONSUME_QOH_SQL,
              [qty, item.productId, newOp.branchId]
            );
          } else if (opType === 'STOCK_OUT') {
            result = await client.query(STOCK_CONSUME_QOH_SQL, [qty, item.productId, newOp.branchId]);
          } else if (opType === 'DISPOSAL') {
            // Write-off: units leave the DAMAGED pool (quantity_on_hand never
            // held them), guarded on damaged_qty so a disposal can never
            // write off more than the pool carries.
            result = await client.query(STOCK_RELEASE_DAMAGED_SQL, [Math.abs(qty), item.productId, newOp.branchId]);
          } else if (opType === 'MANUAL_ADJUSTMENT' && manualDelta !== 0) {
            if (manualDelta < 0) {
              result = await client.query(STOCK_CONSUME_QOH_SQL, [-manualDelta, item.productId, newOp.branchId]);
            } else {
              // Credit upserts, so a product/branch without a stock row yet
              // materialises instead of failing the whole operation.
              result = await client.query(PULLOUT_RECEIVE_STOCK_SQL, [
                `stk-${newOp.branchId.toLowerCase()}-${item.productId}`,
                item.productId,
                newOp.branchId,
                manualDelta,
                Number(item.unitCost) || 0,
              ]);
            }
          }
          if (stockConsumingType && result && result.rowCount !== 1) {
            throw new Error(`Stock changed before this operation could be posted for ${item.productName || item.productId}. Please retry.`);
          }
        }

        // Stock-value journal. Damage, usable pullouts, stock-out, consumables
        // and signed manual adjustments move inventory value; a pullout from
        // the damaged pool carries zero, and disposal writes off a unit that
        // was already expensed when it was damaged.
        if (['DAMAGE', 'PULLOUT', 'STOCK_OUT', 'CONSUMABLE_ISSUE', 'MANUAL_ADJUSTMENT'].includes(opType)) {
          const valueMovements = operationItems.flatMap((item: any) => {
            const qty = Number(item.quantity) || 0;
            const signedQty = opType === 'DAMAGE'
              ? -qty
              : opType === 'PULLOUT'
                ? (String(item.condition || '').toUpperCase() === 'DAMAGED_STOCK' ? 0 : -qty)
                : opType === 'CONSUMABLE_ISSUE' || opType === 'STOCK_OUT'
                  ? -qty
                  : qty;
            if (signedQty === 0) return [];
            return [{
              productId: String(item.productId),
              quantity: signedQty,
              unitCost: Number(item.unitCost) || 0,
            }];
          });
          await postStockValueJournal(client, {
            branchId: newOp.branchId,
            journalDateAD: newOp.dateAD,
            sourceType: 'STOCK_OPERATION',
            sourceId: newOp.id,
            memo: `${opType} ${newOp.referenceNumber}`,
            movements: valueMovements,
            actor: stockActor(req),
          });
        }

        // SER-1/D2: issue every unit this operation draws. The shared gate
        // locked the rows above, so this flip is race-safe and makes the unit
        // unsellable/undeployable (PULLOUT → IN_TRANSIT, CONSUMABLE_ISSUE →
        // CONSUMED, STOCK_OUT → SOLD). DAMAGE has its own quarantine.
        await issueOperationSerialsInDb(client, serialGatePlan.entries, newOp as any, newOp.dateAD);

        // Same transaction as the sale: the customer's warranty starts with the
        // invoice that moves the unit, or not at all.
        await writeSellerCoveragePlan(client, sellerWarrantyPlan.captures);

        for (const txn of operationTransactions) {
          await client.query(TXN_INSERT_ON_CONFLICT_SQL, txnInsertOnConflictParams(txn));
        }

        // Persist a damage_records lifecycle entry for every DAMAGE stock
        // operation, so the damage register (table 7b) always faithfully
        // reflects what was actually written to inventory_stock.
        if (opType === 'DAMAGE') {
          for (const item of operationItems) {
            const qty = Number(item.quantity) || 0;
            if (qty <= 0) continue;
            const product = products.find((entry) => entry.id === item.productId);
            const fiscalYearId = newOp.fiscalYear ? getFiscalYearIdForDate(newOp.dateAD) : null;
            // damage_records row + in-memory mirror built once (single source
            // of truth for ids, references, cost resolution and the reason
            // mapping) in server/services/damage.service.ts.
            const rec = buildDamageRecordInsert(newOp as any, item, fiscalYearId, product?.costPrice);
            await client.query(rec.sql, rec.params);
          }

          // Mark the damaged units' serials in serial_log so the register
          // reflects the quarantine (IN_STOCK → DAMAGED) — and a later
          // reversal can restore them. Only rows still IN_STOCK are
          // downgraded; serials already assigned elsewhere are never touched.
          await quarantineSerialsInDb(client, operationItems as any, newOp as any, new Date().toISOString());
        }
      });
    } else if (serialGatePlan.entries.length > 0) {
      // Slice 2 (demo mode: PostgreSQL down): the SAME rule against the
      // in-memory register, so both modes refuse identically instead of the
      // demo path accepting what the database path rejects.
      resolveSerialGateInMemory(serialLogs, serialGatePlan.entries, gateRules, {
        action: gateAction,
        productName: (entry) => entry.productName,
      });
    }
    if (!getPgConnected()) {
      stampOperationCosts((item: any) => {
        const mirrorStock = inventoryStock.find(
          (entry) => entry.productId === item.productId && entry.branchId === newOp.branchId
        );
        const average = Number(mirrorStock?.averageCost) || 0;
        const explicitCost = Number(item.unitCost ?? item.costPerUnit ?? newOp.costPerUnit) || 0;
        const fallback =
          explicitCost > 0
            ? explicitCost
            : Number(products.find((entry) => entry.id === item.productId)?.costPrice) || 0;
        return average > 0 ? average : fallback;
      });
    }
    // Demo twin of the sale's seller coverage write (PG path wrote above).
    if (!getPgConnected() && opType === 'STOCK_OUT') {
      for (const capture of sellerWarrantyPlan.captures) recordWarrantyCoverageMirror(capture);
    }
    const idx = stockOperations.findIndex((o) => o.id === newOp.id);
    setStockOperations(idx >= 0 ? withReplaced(stockOperations, idx, newOp) : withPrepended(stockOperations, newOp));
    if (stockConsumingType) {
      for (const item of operationItems) {
        let stockRecord = inventoryStock.find((entry) => entry.productId === item.productId && entry.branchId === newOp.branchId);
        const quantity = Number(item.quantity) || 0;
        const manualDelta = manualDeltaOf(item);
        if (opType === 'MANUAL_ADJUSTMENT' && manualDelta === 0) continue;
        if (!stockRecord && opType === 'MANUAL_ADJUSTMENT' && manualDelta > 0) {
          // Credit materialises the branch row the same way the PG upsert does.
          const creditedRow: any = {
            id: `stk-${newOp.branchId.toLowerCase()}-${item.productId}`,
            productId: item.productId,
            branchId: newOp.branchId,
            quantityOnHand: 0,
            damagedQty: 0,
            reservedQty: 0,
            incomingQty: 0,
            averageCost: 0,
            minReorderLevel: 5,
            lastUpdated: new Date().toISOString(),
          };
          stockRecord = creditedRow;
          setInventoryStock(withAppended(inventoryStock, creditedRow));
        }
        if (stockRecord) {
          if (opType === 'DISPOSAL') {
            stockRecord.damagedQty = Math.max(0, (stockRecord.damagedQty || 0) - Math.abs(quantity));
          } else if (opType === 'PULLOUT' && item.condition === 'DAMAGED_STOCK') {
            stockRecord.damagedQty = Math.max(0, (stockRecord.damagedQty || 0) - quantity);
          } else if (opType === 'MANUAL_ADJUSTMENT') {
            const previousQty = Number(stockRecord.quantityOnHand) || 0;
            const previousAverage = Number(stockRecord.averageCost) || 0;
            const nextQty = Math.max(0, previousQty + manualDelta);
            if (manualDelta > 0 && nextQty > 0) {
              stockRecord.averageCost =
                Math.round(
                  ((previousQty * previousAverage + manualDelta * (Number(item.unitCost) || 0)) /
                    nextQty) *
                    10000
                ) / 10000;
            }
            stockRecord.quantityOnHand = nextQty;
          } else {
            stockRecord.quantityOnHand -= quantity;
          }
          if (opType === 'DAMAGE') {
            stockRecord.damagedQty = (stockRecord.damagedQty || 0) + quantity;
            // PG-down demo mode only: mirror the serial quarantine directly.
            // With PG connected, quarantineSerialsInDb already wrote the
            // IN_STOCK → DAMAGED transition inside the same transaction and
            // the Serial Log Register reads PG on demand.
            if (!getPgConnected()) {
              quarantineInMemorySerials(serialLogs, [item] as any, newOp as any);
            }
            // Keep the in-memory damage register in lock-step with the DB so
            // the Damaged Stock screen and ledger reflect it immediately.
            const damageRef = `${newOp.referenceNumber}-${item.productId}`;
            const existingDamage = damageRecords.find(
              (dr) => dr.damageReference === damageRef || dr.id === `dmr-${newOp.id}-${item.productId}`
            );
            if (!existingDamage) {
              const rec = buildDamageRecordInsert(newOp as any, item, newOp.fiscalYear ? getFiscalYearCodeForDate(newOp.dateAD) : null);
              setDamageRecords(withPrepended(damageRecords, rec.mirror as DamageRecord));
            }
          }
          stockRecord.lastUpdated = new Date().toISOString();
        }
      }
    }
    // Demo-mode twin of the issue transition (PG-connected responses read the
    // register from PostgreSQL).
    if (!getPgConnected() && serialGatePlan.entries.length > 0) {
      setSerialLogs(
        issueOperationSerialsInMemory(serialLogs as any, serialGatePlan.entries, newOp as any, newOp.dateAD) as any
      );
    }
    setTransactionLogs([
      ...operationTransactions.filter((txn) => !transactionLogs.some((entry) => entry.id === txn.id)),
      ...transactionLogs,
    ]);
    await logAuditEvent(req, `CREATE_STOCK_${opType}`, 'STOCK_OPERATIONS', `Created Stock Operation ${newOp.referenceNumber}`);
    await rememberStockResponse(idemScope, idemSnapshot, idemKey, 201, newOp);
    res.status(201).json(newOp);
  } catch (err: any) {
    // A refused serial is a caller error, not a server fault: report the
    // register's own reason with its own status instead of a generic 500.
    if (err instanceof SerialGateError) {
      res.status(err.status).json({ message: err.message });
      return;
    }
    // A custody refusal is a caller error: report its own code and status (an
    // employee who does not exist is a 400, a shortfall is a 409), not a 500.
    if (err instanceof EmployeeStockRefusal) {
      const status = err.code === 'UNKNOWN_EMPLOYEE' || err.code === 'UNKNOWN_PRODUCT' ? 400 : 409;
      res.status(status).json({ message: err.message, code: err.code });
      return;
    }
    console.error('Error creating stock operation:', err);
    const mapped = errorResponse(err);
    res.status(mapped.status).json({ message: mapped.message });
  }

}

/** Forwarded from inventory.routes.ts (post_reverse). */
export async function post_reverse(req: any, res: Response): Promise<any> {
try {
    const { id } = req.params;
    const reason = String(req.body.reason || '').trim();
    const reversedBy =
      (req.body.user && (req.body.user.name || req.body.user.email)) ||
      req.body.reversedBy ||
      'Super Admin';
    if (!reason) {
      res.status(400).json({ message: 'A reversal reason is required as a safeguard before undoing a damage record.' });
      return;
    }

    // Mirror step 3: PG-first read — DB truth drives the type/status guards;
    // opIndex is only the mirror write target below (withReplaced is a no-op
    // at -1 when the mirror has not hydrated the row).
    const opIndex = stockOperations.findIndex((o) => o.id === id);
    let op: any = opIndex >= 0 ? stockOperations[opIndex] : undefined;
    if (getPgConnected()) {
      const r = await pgPool.query(STOCK_OPERATION_FIND_BY_ID_SQL, [id]);
      if (r.rows.length > 0) op = r.rows[0];
    }
    if (!op) {
      res.status(404).json({ message: 'Stock operation not found.' });
      return;
    }
    if (op.type !== 'DAMAGE') {
      res.status(400).json({ message: 'Only DAMAGE stock operations can be reversed.' });
      return;
    }
    if (op.status === 'CANCELLED') {
      res.status(400).json({ message: 'This damage record has already been reversed.' });
      return;
    }

    const operationItems: any[] = deriveDamageItems(op);

    if (operationItems.length === 0) {
      res.status(400).json({ message: 'No items were found on this damage operation to reverse.' });
      return;
    }

    // Pre-flight availability check (safeguard: refuse partial / mismatched reversals)
    const availabilityError = validateReversalAvailability(op, operationItems, inventoryStock);
    if (availabilityError) {
      res.status(400).json({ message: availabilityError });
      return;
    }

    // Reversal ledger date (today), with the same BS calendar gate used on creation.
    const reversalDateAD = businessDateAD();
    const bsDayForRev = await findBsDayRecordForAdDate(reversalDateAD);
    const reversalDateBS = bsDayForRev.found ? `${bsDayForRev.record.bsDate} BS` : op.dateBS;

    let reversalLedger: TransactionLog[] = [];

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        const lockedOp = await client.query(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL, [op.id]);
        const currentOp = lockedOp.rows[0];
        if (!currentOp) throw new OperationError(404, 'Stock operation not found.');
        if (String(currentOp.type) !== 'DAMAGE') throw new OperationError(400, 'Only DAMAGE stock operations can be reversed.');
        if (currentOp.status === 'CANCELLED') throw new OperationError(400, 'This damage record has already been reversed.');
        // Batched stock restore: one set-based UPDATE restores every item's
        // damaged qty back to available stock (previously one UPDATE per
        // item, holding the pooled client for the whole loop). Aggregate
        // duplicate product lines so one product is restored by its full qty.
        const damageDeltaByProduct = new Map<string, number>();
        for (const item of operationItems) {
          const productId = String(item.productId || '');
          const quantity = Number(item.quantity) || 0;
          if (!productId || quantity <= 0) continue;
          damageDeltaByProduct.set(productId, (damageDeltaByProduct.get(productId) || 0) + quantity);
        }
        const stockDeltas = [...damageDeltaByProduct].map(([productId, quantity]) => ({ productId, quantity }));
        let returnedRows: Array<{ product_id: string; quantity_on_hand: number | string }> = [];
        if (stockDeltas.length > 0) {
          // C3 (mirror step 4): lock the damaged-stock rows and re-verify
          // from DB truth before restoring — the mirror pre-flight above can
          // race a concurrent reversal of the same damage batch.
          const lockedRev = await client.query(
            STOCK_LOCK_FOR_UPDATE_SQL,
            stockLockForUpdateParams(stockDeltas, op.branchId)
          );
          const lockedRevMap = new Map<string, LockedStockRow>(
            (lockedRev.rows || []).map((r: LockedStockRow) => [r.product_id, r])
          );
          for (const delta of stockDeltas) {
            const row = lockedRevMap.get(delta.productId);
            if (!row || Number(row.damaged_qty) < delta.quantity) {
              throw new Error(`Damaged stock changed before reversal could complete for product ${delta.productId}. Available damaged: ${row ? Number(row.damaged_qty) : 0}, needed: ${delta.quantity}.`);
            }
          }
          const result = await client.query(
            STOCK_REVERSE_DAMAGE_BATCH_SQL,
            stockReverseDamageBatchParams(stockDeltas, op.branchId)
          );
          if (result.rowCount !== stockDeltas.length) {
            throw new Error('Damaged stock changed before reversal could complete.');
          }
          // Ledger truth comes from the rows this transaction just updated
          // (RETURNING quantity_on_hand = post-restore quantity), not from a
          // possibly-stale in-memory mirror.
          returnedRows = result.rows || [];
        }

        // Reversal ledger built from the authoritative post-update PG rows.
        reversalLedger = buildReversalLedgerFromRestoredRows(op, operationItems, {
          reversalDateAD,
          reversalDateBS,
          products,
          restoredRows: returnedRows.map((r) => ({
            productId: r.product_id,
            quantityOnHand: Number(r.quantity_on_hand) || 0,
          })),
          fallbackStockRows: inventoryStock,
        });

        // Batched damage-record cancellation: one UPDATE cancels every row
        // of this operation (previously one UPDATE per item).
        await client.query(
          DAMAGE_RECORD_CANCEL_BATCH_SQL,
          damageRecordCancelBatchParams(
            operationItems.map((item: any) => `${op.referenceNumber}-${item.productId}`),
            operationItems.map((item: any) => `dmr-${op.id}-${item.productId}`),
            reason,
            reversedBy
          )
        );

        // Restoring damaged units puts their WAC back into inventory; the
        // contra journal is in this same transaction, so stock and ledger
        // cannot disagree after a reversal.
        await reverseStockOperationJournal(client, {
          operationId: String(op.id),
          dateAD: reversalDateAD,
          reason,
          actor: stockActor(req),
        });

        // Serial restore keeps its per-item loop by design — each item has
        // genuinely different serial payloads and history entries.
        for (const item of operationItems) {
          // Restore serials that THIS operation marked DAMAGED (IN_STOCK →
          // DAMAGED on creation). Only rows still DAMAGED with source_id =
          // this op are restored — serials quarantined by a different, still-
          // active damage record are left untouched. Legacy ops without
          // serials in their payload fall back to source_id attribution.
          await restoreSerialsInDb(
            client,
            item.deviceSerials,
            { id: op.id, referenceNumber: op.referenceNumber },
            `Restored — damage ${op.referenceNumber} reversed by ${reversedBy}: ${reason}`,
            new Date().toISOString()
          );
        }

        await client.query(STOCK_OPERATION_CANCEL_SQL, [reversedBy, op.id]);

        // Batched ledger insert: one multi-row statement instead of one per
        // reversal entry.
        if (reversalLedger.length > 0) {
          await client.query(
            buildTxnMultiRowInsertSql(reversalLedger.length),
            flattenTxnParams(reversalLedger.map((txn) => txnInsertOnConflictParams(txn)))
          );
        }
      });
    }

    // Update the caches (pure copies — the refresh fan-out will reconcile
    // against PostgreSQL) so the UI reflects the reversal immediately.
    // Non-DB demo mode still builds the ledger from the in-memory rows.
    const reversalLedgerDemo: TransactionLog[] = getPgConnected()
      ? []
      : buildReversalLedgerWithStock(op, operationItems, {
          reversalDateAD,
          reversalDateBS,
          products,
          stockRows: inventoryStock,
        });

    const { updatedOp, stockRows, damageRecords: cancelledRecords } = mirrorReversal(
      op,
      operationItems,
      { reason, reversedBy, reversalDateAD, reversalDateBS },
      { stockRows: inventoryStock, damageRecords }
    );
    setStockOperations(withReplaced(stockOperations, opIndex, updatedOp));
    setInventoryStock(stockRows);
    setDamageRecords(cancelledRecords);

    // PG-down demo mode only: mirror the serial restoration directly. With PG
    // connected, restoreSerialsInDb already ran inside the transaction above
    // and the register is read from PG on demand.
    if (!getPgConnected()) {
      restoreInMemorySerials(
        mutable(serialLogs),
        operationItems.flatMap((item: any) => (Array.isArray(item.deviceSerials) ? item.deviceSerials : [])),
        op,
        `Restored — damage ${op.referenceNumber} reversed by ${reversedBy}: ${reason}`,
        reversalDateAD
      );
    }

    setTransactionLogs([
      ...(reversalLedger.length > 0 ? reversalLedger : reversalLedgerDemo).filter((txn) => !transactionLogs.some((entry) => entry.id === txn.id)),
      ...transactionLogs,
    ]);

    await logAuditEvent(req, 'REVERSE_STOCK_DAMAGE', 'STOCK_OPERATIONS', `Reversed damage record ${op.referenceNumber} — ${reason}`);
    res.json({ message: 'Damage record reversed successfully. Units restored to available stock.', operation: updatedOp });
  } catch (err: any) {
    const { status, message } = errorResponse(err);
    if (status >= 500) console.error('Error reversing stock operation:', err);
    res.status(status).json({ message });
  }

}

/**
 * Reverse a CONSUMABLE_ISSUE stock operation. Permission 'consumable-issue-reverse'
 * is enforced by the route middleware; the reason is mandatory and kept on the
 * audit trail. Issued units are returned to usable stock at the original branch,
 * a CONSUMABLE_ISSUE-reversal ledger entry is written, and the operation status
 * flips to CANCELLED with reversal metadata attached.
 */
export async function post_reverseConsumable(req: any, res: Response): Promise<any> {
  try {
    const { id } = req.params;
    const reason = String(req.body.reason || '').trim();
    const reversedBy =
      (req.body.user && (req.body.user.name || req.body.user.email)) ||
      req.body.reversedBy ||
      'Super Admin';
    if (!reason) {
      res.status(400).json({ message: 'A reversal reason is required as a safeguard before undoing a consumable issue.' });
      return;
    }

    // Mirror step 3: PG-first read — see post_reverse above.
    const opIndex = stockOperations.findIndex((o) => o.id === id);
    let op: any = opIndex >= 0 ? stockOperations[opIndex] : undefined;
    if (getPgConnected()) {
      const r = await pgPool.query(STOCK_OPERATION_FIND_BY_ID_SQL, [id]);
      if (r.rows.length > 0) op = r.rows[0];
    }
    if (!op) {
      res.status(404).json({ message: 'Stock operation not found.' });
      return;
    }
    if (op.type !== 'CONSUMABLE_ISSUE') {
      res.status(400).json({ message: 'Only CONSUMABLE_ISSUE stock operations can be reversed here.' });
      return;
    }
    if (op.status === 'CANCELLED') {
      res.status(400).json({ message: 'This consumable issue has already been reversed.' });
      return;
    }

    const operationItems: any[] = Array.isArray(op.items) && op.items.length > 0
      ? op.items
      : op.productId
        ? [{ productId: op.productId, productName: op.productName || '', quantity: Math.abs(Number(op.quantityChanged) || 0), unitCost: op.costPerUnit }]
        : [];
    if (operationItems.length === 0) {
      res.status(400).json({ message: 'No items were found on this consumable issue to reverse.' });
      return;
    }

    // Reversal ledger date (today), with the same BS calendar gate used on creation.
    const reversalDateAD = businessDateAD();
    const bsDayForRev = await findBsDayRecordForAdDate(reversalDateAD);
    const reversalDateBS = bsDayForRev.found ? `${bsDayForRev.record.bsDate} BS` : op.dateBS;

    const buildConsumableReversalLedger = (beforeByProduct?: Map<string, number>): TransactionLog[] => {
      const ledger: TransactionLog[] = [];
      const running = new Map<string, number>();
      const seenByProduct = new Map<string, number>();
      for (const item of operationItems) {
        const qty = Number(item.quantity) || 0;
        if (qty <= 0) continue;
        const productId = String(item.productId);
        const product = products.find((p) => p.id === item.productId);
        const mirrorRow = inventoryStock.find((s) => s.productId === item.productId && s.branchId === op.branchId);
        const quantityBefore = running.has(productId)
          ? (running.get(productId) as number)
          : beforeByProduct?.get(productId) ?? (Number(mirrorRow?.quantityOnHand) || 0);
        const quantityAfter = quantityBefore + qty;
        running.set(productId, quantityAfter);
        const seen = seenByProduct.get(productId) || 0;
        seenByProduct.set(productId, seen + 1);
        const unitCost = Number(item.unitCost ?? item.costPerUnit ?? op.costPerUnit) || Number(product?.costPrice) || 0;
        ledger.push({
          id: `txn-${op.id}-crev-${productId}${seen === 0 ? '' : `-${seen}`}`,
          transactionNumber: `${op.referenceNumber}-CREV`,
          productId: item.productId,
          productSku: item.sku || product?.sku || '',
          productName: product?.name || item.productName || 'Product',
          branchId: op.branchId,
          changeType: 'CONSUMABLE_ISSUE',
          quantityBefore,
          quantityChanged: qty,
          quantityAfter,
          unitCost,
          referenceDocId: op.referenceNumber,
          timestampAD: new Date(`${reversalDateAD}T00:00:00.000Z`).toISOString(),
          timestampBS: reversalDateBS,
        } as TransactionLog);
      }
      return ledger;
    };
    let reversalLedger: TransactionLog[] = [];

    const updatedOp: any = {
      ...op,
      status: 'CANCELLED',
      reversalReason: reason,
      reversedBy,
      reversedAtAD: reversalDateAD,
      reversedAtBS: reversalDateBS,
    };

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        const lockedOp = await client.query(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL, [op.id]);
        const currentOp = lockedOp.rows[0];
        if (!currentOp) throw new OperationError(404, 'Stock operation not found.');
        if (String(currentOp.type) !== 'CONSUMABLE_ISSUE') throw new OperationError(400, 'Only CONSUMABLE_ISSUE stock operations can be reversed here.');
        if (currentOp.status === 'CANCELLED') throw new OperationError(409, 'This consumable issue has already been reversed.');
        // Batched stock return: one set-based UPDATE returns every item's
        // quantity to branch stock (previously one UPDATE per item, holding
        // the pooled client for the whole loop). Aggregate duplicate lines.
        const returnDeltaByProduct = new Map<string, number>();
        for (const item of operationItems) {
          const productId = String(item.productId || '');
          const quantity = Number(item.quantity) || 0;
          if (!productId || quantity <= 0) continue;
          returnDeltaByProduct.set(productId, (returnDeltaByProduct.get(productId) || 0) + quantity);
        }
        const stockDeltas = [...returnDeltaByProduct].map(([productId, quantity]) => ({ productId, quantity }));
        const beforeByProduct = new Map<string, number>();
        if (stockDeltas.length > 0) {
          const locked = await client.query(
            STOCK_LOCK_FOR_UPDATE_SQL,
            stockLockForUpdateParams(stockDeltas, op.branchId)
          );
          for (const row of (locked.rows || []) as LockedStockRow[]) {
            beforeByProduct.set(String(row.product_id), Number(row.quantity_on_hand) || 0);
          }
        }
        // A person-directed issue put the units into custody, so the reversal
        // puts them back through the same ledger (holding down, branch stock up)
        // instead of crediting the shelf twice. Rows written before that link
        // existed have no group and keep the stock-only path.
        if (op.employeeId && op.custodyGroupId) {
          for (const line of stockDeltas) {
            await returnEmployeeStockInTransaction(
              client,
              {
                employeeId: String(op.employeeId),
                productId: String(line.productId),
                branchId: String(op.branchId),
                quantity: line.quantity,
                workOrderId: null,
                reason: `Reversal of ${op.referenceNumber}: ${reason}`,
                actor: reversedBy,
                // reverseStockOperationJournal() unwinds the document's journal
                // by source; a custody journal here would reverse it twice.
                postValue: false,
              },
              String(op.custodyGroupId)
            );
          }
        } else if (stockDeltas.length > 0) {
          await client.query(
            STOCK_RETURN_QOH_BATCH_SQL,
            stockReturnQohBatchParams(stockDeltas, op.branchId)
          );
        }
        reversalLedger = buildConsumableReversalLedger(beforeByProduct);
        await client.query(STOCK_OPERATION_CANCEL_SQL, [reversedBy, op.id]);
        // SER-1/D2: units this issue marked CONSUMED return to the branch's
        // IN_STOCK register. Only rows still attributed to this operation move.
        await restoreOperationSerialsInDb(client, op as any, reason, reversedBy, reversalDateAD);
        await reverseStockOperationJournal(client, {
          operationId: String(op.id),
          dateAD: reversalDateAD,
          reason,
          actor: stockActor(req),
        });
        // Batched ledger insert: one multi-row statement instead of one per
        // reversal entry.
        if (reversalLedger.length > 0) {
          await client.query(
            buildTxnMultiRowInsertSql(reversalLedger.length),
            flattenTxnParams(reversalLedger.map((txn) => txnInsertOnConflictParams(txn)))
          );
        }
      });
    } else {
      reversalLedger = buildConsumableReversalLedger();
    }

    // SER-1 demo-mode twin of the register restore.
    if (!getPgConnected() && operationItems.some((item: any) => (item.deviceSerials || []).length > 0)) {
      setSerialLogs(
        restoreOperationSerialsInMemory(serialLogs as any, op as any, reason, reversedBy, reversalDateAD) as any
      );
    }

    // In-memory mirrors so the UI reflects the reversal immediately.
    const stockRows = [...inventoryStock];
    for (const item of operationItems) {
      const qty = Number(item.quantity) || 0;
      if (qty <= 0) continue;
      const stockIdx = stockRows.findIndex((s) => s.productId === item.productId && s.branchId === op.branchId);
      if (stockIdx >= 0) {
        stockRows[stockIdx] = {
          ...stockRows[stockIdx],
          quantityOnHand: (stockRows[stockIdx].quantityOnHand || 0) + qty,
          lastUpdated: new Date().toISOString(),
        };
      }
    }
    setInventoryStock(stockRows);
    setStockOperations(withReplaced(stockOperations, opIndex, updatedOp));
    setTransactionLogs([
      ...reversalLedger.filter((txn) => !transactionLogs.some((entry) => entry.id === txn.id)),
      ...transactionLogs,
    ]);

    await logAuditEvent(req, 'REVERSE_CONSUMABLE_ISSUE', 'STOCK_OPERATIONS', `Reversed consumable issue ${op.referenceNumber} — ${reason}`);
    res.json({ message: 'Consumable issue reversed successfully. Units returned to available stock.', operation: updatedOp });
  } catch (err: any) {
    // The reversal returns the units through the custody ledger, so its refusal
    // (the person no longer holds them — e.g. the device was installed) is a
    // caller error with its own status, not a 500.
    if (err instanceof EmployeeStockRefusal) {
      const status = err.code === 'UNKNOWN_EMPLOYEE' || err.code === 'UNKNOWN_PRODUCT' ? 400 : 409;
      res.status(status).json({ message: err.message, code: err.code });
      return;
    }
    const { status, message } = errorResponse(err);
    if (status >= 500) console.error('Error reversing consumable issue:', err);
    res.status(status).json({ message });
  }

}

/**
 * Reverse a PULLOUT or STOCK_OUT operation (SER-1 / D2).
 *
 * The symmetric half of the issue transition: this operation's units return to
 * `IN_STOCK` at the issuing branch (a damaged-stock pullout returns to the
 * damaged pool instead), stock is credited back, a compensating ledger row is
 * written and the operation becomes CANCELLED. The serializer key is the
 * operation id, so only units this operation issued can be restored.
 */
async function reverseIssuedOperation(
  req: any,
  res: Response,
  expectedType: 'PULLOUT' | 'STOCK_OUT'
): Promise<any> {
  try {
    const { id } = req.params;
    const reason = String(req.body.reason || '').trim();
    const reversedBy =
      (req.body.user && (req.body.user.name || req.body.user.email)) ||
      req.body.reversedBy ||
      'Super Admin';
    if (!reason) {
      res.status(400).json({ message: `A reversal reason is required as a safeguard before undoing a ${expectedType === 'PULLOUT' ? 'pullout' : 'product sale'}.` });
      return;
    }

    const opIndex = stockOperations.findIndex((o) => o.id === id);
    let op: any = opIndex >= 0 ? stockOperations[opIndex] : undefined;
    if (getPgConnected()) {
      const r = await pgPool.query(STOCK_OPERATION_FIND_BY_ID_SQL, [id]);
      if (r.rows.length > 0) op = r.rows[0];
    }
    if (!op) {
      res.status(404).json({ message: 'Stock operation not found.' });
      return;
    }
    if (String(op.type || '').toUpperCase() !== expectedType) {
      res.status(400).json({ message: `Only ${expectedType} stock operations can be reversed here.` });
      return;
    }
    if (op.status === 'CANCELLED') {
      res.status(400).json({ message: 'This stock operation has already been reversed.' });
      return;
    }
    // Once a pullout is received, its stock and serials already belong to the
    // destination; reversing the dispatch at the source would duplicate them.
    if (expectedType === 'PULLOUT' && op.status === 'RECEIVED') {
      res.status(400).json({ message: 'This pullout has already been received at its destination and can no longer be reversed.' });
      return;
    }

    const operationItems: any[] = Array.isArray(op.items) && op.items.length > 0
      ? op.items
      : op.productId
        ? [{ productId: op.productId, productName: op.productName || '', quantity: Math.abs(Number(op.quantityChanged) || 0), unitCost: op.costPerUnit }]
        : [];
    if (operationItems.length === 0) {
      res.status(400).json({ message: 'No items were found on this operation to reverse.' });
      return;
    }

    // PULLOUT may have moved damaged-pool units. Those never left through the
    // usable quantity, so their half of the reversal credits damaged_qty.
    const usableItems = expectedType === 'PULLOUT'
      ? operationItems.filter((item: any) => String(item.condition || '').toUpperCase() !== 'DAMAGED_STOCK')
      : operationItems;
    const damagedItems = expectedType === 'PULLOUT'
      ? operationItems.filter((item: any) => String(item.condition || '').toUpperCase() === 'DAMAGED_STOCK')
      : [];

    const reversalDateAD = businessDateAD();
    const bsDayForRev = await findBsDayRecordForAdDate(reversalDateAD);
    const reversalDateBS = bsDayForRev.found ? `${bsDayForRev.record.bsDate} BS` : op.dateBS;

    const buildLedger = (beforeByProduct?: Map<string, number>): TransactionLog[] => {
      const ledger: TransactionLog[] = [];
      const running = new Map<string, number>();
      const seenByProduct = new Map<string, number>();
      for (const item of usableItems) {
        const qty = Number(item.quantity) || 0;
        if (qty <= 0) continue;
        const productId = String(item.productId);
        const product = products.find((p) => p.id === item.productId);
        const mirrorRow = inventoryStock.find((s) => s.productId === item.productId && s.branchId === op.branchId);
        const quantityBefore = running.has(productId)
          ? (running.get(productId) as number)
          : beforeByProduct?.get(productId) ?? (Number(mirrorRow?.quantityOnHand) || 0);
        const quantityAfter = quantityBefore + qty;
        running.set(productId, quantityAfter);
        const seen = seenByProduct.get(productId) || 0;
        seenByProduct.set(productId, seen + 1);
        ledger.push({
          id: `txn-${op.id}-irev-${productId}${seen === 0 ? '' : `-${seen}`}`,
          transactionNumber: `${op.referenceNumber}-IREV`,
          productId: item.productId,
          productSku: item.sku || product?.sku || '',
          productName: product?.name || item.productName || 'Product',
          branchId: op.branchId,
          changeType: expectedType,
          quantityBefore,
          quantityChanged: qty,
          quantityAfter,
          unitCost: Number(item.unitCost ?? item.costPerUnit ?? op.costPerUnit) || Number(product?.costPrice) || 0,
          referenceDocId: op.referenceNumber,
          timestampAD: new Date(`${reversalDateAD}T00:00:00.000Z`).toISOString(),
          timestampBS: reversalDateBS,
        } as TransactionLog);
      }
      return ledger;
    };

    let reversalLedger: TransactionLog[] = [];

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        const lockedOp = await client.query(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL, [op.id]);
        const currentOp = lockedOp.rows[0];
        if (!currentOp) throw new OperationError(404, 'Stock operation not found.');
        if (String(currentOp.type || '').toUpperCase() !== expectedType) {
          throw new OperationError(400, `Only ${expectedType} stock operations can be reversed here.`);
        }
        if (currentOp.status === 'CANCELLED') {
          throw new OperationError(400, 'This stock operation has already been reversed.');
        }
        if (expectedType === 'PULLOUT' && currentOp.status === 'RECEIVED') {
          throw new OperationError(400, 'This pullout has already been received at its destination and can no longer be reversed.');
        }
        const beforeByProduct = new Map<string, number>();
        if (usableItems.length > 0) {
          const locked = await client.query(
            STOCK_LOCK_FOR_UPDATE_SQL,
            stockLockForUpdateParams(usableItems.map((item: any) => ({ productId: item.productId })), op.branchId)
          );
          for (const row of (locked.rows || []) as LockedStockRow[]) {
            beforeByProduct.set(String(row.product_id), Number(row.quantity_on_hand) || 0);
          }
          const returnDeltaByProduct = new Map<string, number>();
          for (const item of usableItems) {
            const productId = String(item.productId || '');
            const quantity = Number(item.quantity) || 0;
            if (!productId || quantity <= 0) continue;
            returnDeltaByProduct.set(productId, (returnDeltaByProduct.get(productId) || 0) + quantity);
          }
          const stockDeltas = [...returnDeltaByProduct].map(([productId, quantity]) => ({ productId, quantity }));
          if (stockDeltas.length > 0) {
            await client.query(
              STOCK_RETURN_QOH_BATCH_SQL,
              stockReturnQohBatchParams(stockDeltas, op.branchId)
            );
          }
        }
        for (const item of damagedItems) {
          const qty = Number(item.quantity) || 0;
          if (qty > 0) {
            await client.query(STOCK_RESTORE_DAMAGED_SQL, [qty, item.productId, op.branchId]);
          }
        }
        reversalLedger = buildLedger(beforeByProduct);
        await restoreOperationSerialsInDb(client, op as any, reason, reversedBy, reversalDateAD);
        // WTY-5: a reversed sale ends the promise that sale started. Retire by
        // source so only this operation's rows move.
        if (expectedType === 'STOCK_OUT') {
          await supersedeCoverageBySource(client, 'SELLER', 'STOCK_OPERATION', String(op.id));
        }
        await client.query(STOCK_OPERATION_CANCEL_SQL, [reversedBy, op.id]);
        if (reversalLedger.length > 0) {
          await client.query(
            buildTxnMultiRowInsertSql(reversalLedger.length),
            flattenTxnParams(reversalLedger.map((txn) => txnInsertOnConflictParams(txn)))
          );
        }
        // The stock credit and its contra journal commit together.
        await reverseStockOperationJournal(client, {
          operationId: String(op.id),
          dateAD: reversalDateAD,
          reason,
          actor: stockActor(req),
        });
      });
    } else {
      reversalLedger = buildLedger();
    }

    // Demo-mode mirror updates so the UI reflects the reversal immediately;
    // PG-connected reads come from the transaction's rows.
    const stockRows = [...inventoryStock];
    for (const item of usableItems) {
      const qty = Number(item.quantity) || 0;
      if (qty <= 0) continue;
      const idx = stockRows.findIndex((s) => s.productId === item.productId && s.branchId === op.branchId);
      if (idx >= 0) {
        stockRows[idx] = { ...stockRows[idx], quantityOnHand: (stockRows[idx].quantityOnHand || 0) + qty, lastUpdated: new Date().toISOString() };
      }
    }
    for (const item of damagedItems) {
      const qty = Number(item.quantity) || 0;
      if (qty <= 0) continue;
      const idx = stockRows.findIndex((s) => s.productId === item.productId && s.branchId === op.branchId);
      if (idx >= 0) {
        stockRows[idx] = { ...stockRows[idx], damagedQty: (stockRows[idx].damagedQty || 0) + qty, lastUpdated: new Date().toISOString() };
      }
    }
    setInventoryStock(stockRows);

    const updatedOp: any = {
      ...op,
      status: 'CANCELLED',
      reversalReason: reason,
      reversedBy,
      reversedAtAD: reversalDateAD,
      reversedAtBS: reversalDateBS,
    };
    setStockOperations(withReplaced(stockOperations, opIndex, updatedOp));
    if (!getPgConnected()) {
      setSerialLogs(
        restoreOperationSerialsInMemory(serialLogs as any, op as any, reason, reversedBy, reversalDateAD) as any
      );
      if (expectedType === 'STOCK_OUT') {
        supersedeCoverageBySourceMirror('SELLER', 'STOCK_OPERATION', String(op.id));
      }
    }
    setTransactionLogs([
      ...reversalLedger.filter((txn) => !transactionLogs.some((entry) => entry.id === txn.id)),
      ...transactionLogs,
    ]);

    await logAuditEvent(
      req,
      expectedType === 'PULLOUT' ? 'REVERSE_PULLOUT' : 'REVERSE_STOCK_OUT',
      'STOCK_OPERATIONS',
      `Reversed ${expectedType} ${op.referenceNumber} — ${reason}`
    );
    res.json({
      message: `${expectedType === 'PULLOUT' ? 'Pullout' : 'Product sale'} reversed successfully. Units returned to available stock.`,
      operation: updatedOp,
    });
  } catch (err: any) {
    if (err instanceof SerialGateError) {
      res.status(err.status).json({ message: err.message });
      return;
    }
    const { status, message } = errorResponse(err);
    if (status >= 500) console.error('Error reversing issued stock operation:', err);
    res.status(status).json({ message });
  }
}

/** Forwarded from inventory.routes.ts (post_reversePullout). */
export async function post_reversePullout(req: any, res: Response): Promise<any> {
  return reverseIssuedOperation(req, res, 'PULLOUT');
}

/** Forwarded from inventory.routes.ts (post_reverseStockOut). */
export async function post_reverseStockOut(req: any, res: Response): Promise<any> {
  return reverseIssuedOperation(req, res, 'STOCK_OUT');
}

/** Forwarded from inventory.routes.ts (post_receive). */
export async function post_receive(req: any, res: Response): Promise<any> {
try {
    const idemKey = idempotencyKeyOf(req);
    const idemScope = 'stock.operations.receive';
    const idemSnapshot = idempotencySnapshot(req);
    const replayed = await replayStockRequest(idemScope, idemSnapshot, idemKey);
    if (replayed) return res.status(200).json(replayed.body);

    const { id } = req.params;
    // Mirror step 3: PG-first read — DB truth drives the 409 pre-check, the
    // transaction fallbacks and the response body; the mirror below only
    // serves demo mode / PG-down.
    const mirrorOp = stockOperations.find((o) => o.id === id);
    let op = mirrorOp;
    if (getPgConnected()) {
      const r = await pgPool.query(STOCK_OPERATION_FIND_BY_ID_SQL, [id]);
      if (r.rows.length > 0) op = r.rows[0];
    }
    if (!op) {
      res.status(404).json({ message: 'Stock operation not found.' });
      return;
    }
    if (op && op.status === 'RECEIVED') {
      res.status(409).json({ message: 'This stock operation has already been received.' });
      return;
    }
    if (op && op.status === 'CANCELLED') {
      res.status(409).json({ message: 'This stock operation has been cancelled and cannot be received.' });
      return;
    }

    // Receiving a pullout reverses the source branch's stock-expense debit at
    // the dispatch cost stored on each line. The destination row uses PULLOUT
    // with a positive signed quantity; the stock-expense source query then
    // subtracts it, matching the destination's GL credit. A legacy line with
    // no stored dispatch cost falls back to the source average/product cost.
    const receiveTxns: TransactionLog[] = [];
    const lineOccurrences = new Map<string, number>();
    const lineIdxByCall = { value: 0 };
    const receiveTxnId = (receiveOpId: string, productId: string): string => {
      const seen = lineOccurrences.get(productId) || 0;
      lineOccurrences.set(productId, seen + 1);
      const base = `txn-${receiveOpId}-recv-${productId}`;
      return seen === 0 ? base : `${base}-${seen}`;
    };
    interface ReceivePlan {
      item: any;
      qty: number;
      damaged: boolean;
      cost: number;
      before: number;
      productId: string;
    }

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        const current = await client.query(STOCK_OPERATION_FIND_FOR_RECEIVE_SQL, [id]);
        const row = current.rows[0];
        if (!row) throw new OperationError(404, 'Stock operation not found.');
        if (row.status === 'RECEIVED') {
          throw new OperationError(409, 'This stock operation has already been received.');
        }
        if (row.status === 'CANCELLED') {
          throw new OperationError(409, 'This stock operation has been cancelled and cannot be received.');
        }
        const whId = row.destinationWarehouseId || op?.destinationWarehouseId || 'WH001';
        const items: any[] =
          typeof row.items === 'string' ? JSON.parse(row.items) : (row.items || op?.items || []);
        // Lock the destination rows so each receipt PULLOUT row records the
        // TRUE quantity before/after inside this same transaction.
        const lockedRows = await client.query(
          STOCK_LOCK_FOR_UPDATE_SQL,
          stockLockForUpdateParams(items as Array<{ productId: string }>, whId)
        );
        const lockedQtyByProduct = new Map<string, number>(
          (lockedRows.rows || []).map((locked: any) => [
            String(locked.product_id),
            Number(locked.quantity_on_hand) || 0,
          ])
        );
        const sourceBranchId = String(row.branchId || op?.branchId || '');
        const valuedItems = items.filter(
          (item: any) =>
            String(item.condition || '').toUpperCase() !== 'DAMAGED_STOCK' &&
            (Number(item.quantity) || 0) > 0
        );
        const sourceCosts = await loadStockAverageCosts(
          client,
          sourceBranchId,
          valuedItems.map((item: any) => String(item.productId || ''))
        );
        const rawDate = row.dateAD || op?.dateAD || businessDateAD();
        const receiptDateAD = rawDate instanceof Date
          ? rawDate.toISOString().slice(0, 10)
          : String(rawDate).slice(0, 10);
        const receiptDateBS = row.dateBS || op?.dateBS || '';
        const receiveOpRef = {
          id,
          referenceNumber: row.referenceNumber || op?.referenceNumber || id,
        };
        const runningBefore = new Map<string, number>();
        const plans: ReceivePlan[] = [];
        for (const item of items) {
          const qty = Number(item.quantity) || 1;
          const productId = String(item.productId);
          const damaged = String(item.condition || '').toUpperCase() === 'DAMAGED_STOCK';
          const product = products.find((entry) => entry.id === item.productId);
          const storedCost = Number(item.unitCost ?? item.costPerUnit) || 0;
          const sourceAverage = sourceCosts.get(productId);
          const receiptCost = damaged
            ? 0
            : storedCost > 0
              ? storedCost
              : sourceAverage && sourceAverage > 0
                ? sourceAverage
                : Number(product?.costPrice) || 0;
          if (!damaged && qty > 0 && !(receiptCost > 0)) {
            throw new OperationError(
              400,
              `Cannot receive pullout for ${item.productName || productId}: no usable stock cost is available.`
            );
          }
          const before = runningBefore.has(productId)
            ? (runningBefore.get(productId) as number)
            : lockedQtyByProduct.get(productId) ?? 0;
          if (!damaged) runningBefore.set(productId, before + qty);
          plans.push({ item, qty, damaged, cost: receiptCost, before, productId });
        }
        await client.query(STOCK_OPERATION_SET_STATUS_SQL, ['RECEIVED', id]);
        const receiveValueMovements: Array<{ productId: string; quantity: number; unitCost: number }> = [];
        for (const plan of plans) {
          const { item, qty, damaged, cost, before, productId } = plan;
          if (damaged) {
            await client.query(PULLOUT_RECEIVE_DAMAGED_SQL, pulloutReceiveDamagedParams(whId, item));
            continue;
          }
          await client.query(
            PULLOUT_RECEIVE_STOCK_SQL,
            pulloutReceiveStockParams(whId, item, cost)
          );
          const product = products.find((entry) => entry.id === item.productId);
          receiveTxns.push({
            id: receiveTxnId(id, productId),
            transactionNumber: `${receiveOpRef.referenceNumber}-RCV-${++lineIdxByCall.value}`,
            productId: item.productId,
            productSku: product?.sku || item.sku || '',
            productName: product?.name || item.productName || 'Product',
            branchId: whId,
            changeType: 'PULLOUT',
            quantityBefore: before,
            quantityChanged: qty,
            quantityAfter: before + qty,
            unitCost: cost,
            referenceDocId: id,
            timestampAD: new Date(`${receiptDateAD}T00:00:00.000Z`).toISOString(),
            timestampBS: receiptDateBS,
          } as TransactionLog);
          receiveValueMovements.push({
            productId,
            quantity: qty,
            unitCost: cost,
          });
        }
        // The dispatch relieved the source branch's inventory at weighted
        // average; the receipt restores the same value at the destination. A
        // damaged-pool pullout carried no value when it left, so it carries
        // none back. Same transaction as the destination PULLOUT row and status flip.
        if (String(row.type) === 'PULLOUT' && receiveValueMovements.length > 0) {
          await postStockValueJournal(client, {
            branchId: whId,
            journalDateAD: receiptDateAD,
            sourceType: 'STOCK_OPERATION_RECEIPT',
            sourceId: id,
            memo: `Pullout receipt ${receiveOpRef.referenceNumber}`,
            movements: receiveValueMovements,
            actor: stockActor(req),
          });
        }
        if (receiveTxns.length > 0) {
          await client.query(
            buildTxnMultiRowInsertSql(receiveTxns.length),
            flattenTxnParams(receiveTxns.map((txn) => txnInsertOnConflictParams(txn)))
          );
        }
        // SER-1/D2: a received pullout lands its in-transit units IN_STOCK at
        // the destination warehouse; until now the register kept them at the
        // source branch. Reversal and issue attribution stay on the operation.
        if (op) {
          await receivePulloutSerialsInDb(client, op as any, whId, op.dateAD || businessDateAD());
        }
      });
    } else {
      // Demo mode: the destination warehouse credit previously never happened
      // at all here — only the status flipped, so received pullouts silently
      // vanished from stock. Credit the mirror and record the same PULLOUT
      // receipt rows the PG path writes, using the same stored dispatch cost.
      const whId = op?.destinationWarehouseId || 'WH001';
      const items = (op?.items || []) as any[];
      const rawDate = op?.dateAD || businessDateAD();
      const receiptDateAD = String(rawDate).slice(0, 10);
      const receiptDateBS = op?.dateBS || '';
      const runningBefore = new Map<string, number>();
      const plans: ReceivePlan[] = [];
      for (const item of items) {
        const qty = Number(item.quantity) || 1;
        const productId = String(item.productId);
        const damaged = String(item.condition || '').toUpperCase() === 'DAMAGED_STOCK';
        const product = products.find((entry) => entry.id === item.productId);
        const storedCost = Number(item.unitCost ?? item.costPerUnit) || 0;
        const sourceAverage =
          Number(
            inventoryStock.find((s) => s.productId === item.productId && s.branchId === op?.branchId)?.averageCost
          ) || 0;
        const cost = damaged
          ? 0
          : storedCost > 0
            ? storedCost
            : sourceAverage > 0
              ? sourceAverage
              : Number(product?.costPrice) || 0;
        if (!damaged && qty > 0 && !(cost > 0)) {
          throw new OperationError(
            400,
            `Cannot receive pullout for ${item.productName || productId}: no usable stock cost is available.`
          );
        }
        const destExisting = inventoryStock.find(
          (entry) => entry.productId === item.productId && entry.branchId === whId
        );
        const before = runningBefore.has(productId)
          ? (runningBefore.get(productId) as number)
          : Number(destExisting?.quantityOnHand) || 0;
        if (!damaged) runningBefore.set(productId, before + qty);
        plans.push({ item, qty, damaged, cost, before, productId });
      }
      for (const plan of plans) {
        const { item, qty, damaged, cost, before, productId } = plan;
        let destStk = inventoryStock.find(
          (entry) => entry.productId === item.productId && entry.branchId === whId
        );
        if (!destStk) {
          const creditedRow: any = {
            id: `stk-${whId.toLowerCase()}-${item.productId}`,
            productId: item.productId,
            branchId: whId,
            quantityOnHand: 0,
            damagedQty: 0,
            reservedQty: 0,
            incomingQty: 0,
            averageCost: 0,
            minReorderLevel: 5,
            lastUpdated: new Date().toISOString(),
          };
          setInventoryStock(withAppended(inventoryStock, creditedRow));
          destStk = creditedRow;
        }
        const creditedStk = destStk as NonNullable<typeof destStk>;
        if (damaged) {
          creditedStk.damagedQty = (creditedStk.damagedQty || 0) + qty;
          creditedStk.lastUpdated = new Date().toISOString();
          continue;
        }
        const previousAverage = Number(creditedStk.averageCost) || 0;
        const nextQty = before + qty;
        creditedStk.averageCost =
          nextQty > 0
            ? Math.round(((before * previousAverage + qty * cost) / nextQty) * 10000) / 10000
            : previousAverage;
        creditedStk.quantityOnHand = nextQty;
        creditedStk.lastUpdated = new Date().toISOString();
        const product = products.find((entry) => entry.id === item.productId);
        receiveTxns.push({
          id: receiveTxnId(op!.id, productId),
          transactionNumber: `${op!.referenceNumber || op!.id}-RCV-${++lineIdxByCall.value}`,
          productId: item.productId,
          productSku: product?.sku || item.sku || '',
          productName: product?.name || item.productName || 'Product',
          branchId: whId,
          changeType: 'PULLOUT',
          quantityBefore: before,
          quantityChanged: qty,
          quantityAfter: before + qty,
          unitCost: cost,
          referenceDocId: op!.id,
          timestampAD: new Date(`${receiptDateAD}T00:00:00.000Z`).toISOString(),
          timestampBS: receiptDateBS,
        } as TransactionLog);
      }
      // Demo-mode twin of the PG receive transition.
      if (op) {
        setSerialLogs(
          receivePulloutSerialsInMemory(serialLogs as any, op as any, whId, op.dateAD || businessDateAD()) as any
        );
      }
    }
    if (op) op.status = 'RECEIVED';
    // Dual-write: when the read came from PG the mirror copy still needs its
    // status flipped (it used to BE the `op` object above).
    if (mirrorOp && mirrorOp !== op) mirrorOp.status = 'RECEIVED';
    if (receiveTxns.length > 0) {
      const known = new Set(transactionLogs.map((entry) => entry.id));
      const fresh = receiveTxns.filter((txn) => !known.has(txn.id));
      if (fresh.length > 0) setTransactionLogs([...fresh, ...transactionLogs]);
    }
    await logAuditEvent(req, 'RECEIVE_PULLOUT_BIN', 'STOCK_OPERATIONS', `Received Pullout Bin`);
    const responseBody = op || { message: 'Stock operation received' };
    await rememberStockResponse(idemScope, idemSnapshot, idemKey, 200, responseBody);
    res.json(responseBody);
  } catch (err: any) {
    const mapped = errorResponse(err);
    if (mapped.status >= 500) console.error('Error receiving stock operation:', err);
    res.status(mapped.status).json({ message: mapped.message });
  }

}

/**
 * VOL-4b: branch scope for every device read. The route guard already refuses
 * an unscoped branch-role GET; this resolves the SAME rule from the session, so
 * the controller cannot be widened by an omitted or forged query parameter.
 * Returns null after answering 403.
 */
function resolveCustomerDeviceScope(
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

function customerDeviceQueryOptions(req: any, scope: { branchId?: unknown; branchScope?: string[] }) {
  return {
    branchId: scope.branchId,
    branchScope: scope.branchScope,
    query: req.query?.query,
    customerId: req.query?.customerId,
    status: req.query?.status,
    productName: req.query?.productName,
    issuedFrom: req.query?.issuedFrom,
    issuedTo: req.query?.issuedTo,
  };
}

/**
 * The demo mirror of buildCustomerDeviceWhere. Scope, indexed search columns,
 * status, product and issued-date window apply exactly as in SQL.
 */
function filterCustomerDeviceMirror(opts: any, list: readonly CustomerDeviceRecord[] = customerDeviceRecords): CustomerDeviceRecord[] {
  const statuses = normalizeCustomerDeviceStatuses(opts.status);
  const statusSet = new Set<string>(statuses);
  const scope = Array.isArray(opts.branchScope) ? new Set<string>(opts.branchScope) : null;
  const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';
  const productName = typeof opts.productName === 'string' ? opts.productName.trim() : '';
  const from = typeof opts.issuedFrom === 'string' ? opts.issuedFrom : '';
  const to = typeof opts.issuedTo === 'string' ? opts.issuedTo : '';
  return list
    .filter((c) => {
      if (scope) {
        if (scope.size === 0 || !scope.has(String(c.branchId || ''))) return false;
      } else if (opts.branchId && opts.branchId !== 'ALL' && c.branchId !== opts.branchId) {
        return false;
      }
      const customerId = typeof opts.customerId === 'string' ? opts.customerId.trim() : '';
      if (customerId && String(c.customerCode || '') !== customerId && String(c.customerId || '') !== customerId) {
        return false;
      }
      if (statusSet.size > 0 && !statusSet.has(String(c.status || '').toUpperCase())) return false;
      if (productName && String(c.productName || '') !== productName) return false;
      const issued = String(c.issuedDateAD || '').slice(0, 10);
      if (from && (!issued || issued < from)) return false;
      if (to && (!issued || issued > to)) return false;
      if (q) {
        const hay = [
          c.customerCode, c.customerName, c.productName, c.deviceSerial, c.ponSerial, c.macAddress, c.contactPhone,
        ].map((v) => String(v || '').toLowerCase()).join(' ');
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a: any, b: any) => {
      const at = String(a.createdAt || '');
      const bt = String(b.createdAt || '');
      if (at !== bt) return bt.localeCompare(at);
      return String(b.id).localeCompare(String(a.id));
    });
}

/**
 * VOL-4b: the register's paged read. Filters match the indexed expression, the
 * order is stable, and `all=1` is the CSV export (capped, truncation reported).
 */
export async function get_customerDevicesPage(req: any, res: Response): Promise<any> {
  const scope = resolveCustomerDeviceScope(req, res);
  if (!scope) return;
  const opts = customerDeviceQueryOptions(req, scope);
  const exportAll = req.query?.all === '1' || req.query?.all === 'true';
  const paging = normalizeCustomerDevicePaging(req.query?.page, req.query?.pageSize);

  if (scope.empty) {
    return res.json({ data: [], page: 1, pageSize: paging.pageSize, totalItems: 0 });
  }

  if (getPgConnected()) {
    try {
      const list = exportAll
        ? buildCustomerDeviceExportQuery(opts)
        : buildCustomerDevicePageQuery(opts, paging.page, paging.pageSize);
      const count = buildCustomerDeviceCountQuery(opts);
      const [rows, totals] = await Promise.all([
        pgPool.query(list.sql, list.params as any[]),
        pgPool.query(count.sql, count.params as any[]),
      ]);
      let data = rows.rows;
      const truncated = exportAll && data.length > CUSTOMER_DEVICE_EXPORT_MAX;
      if (truncated) data = data.slice(0, CUSTOMER_DEVICE_EXPORT_MAX);
      res.json({
        data,
        page: exportAll ? 1 : paging.page,
        pageSize: exportAll ? data.length : paging.pageSize,
        totalItems: Number(totals.rows[0]?.count) || 0,
        ...(exportAll ? { truncated } : {}),
      });
      return;
    } catch (err: any) {
      console.error('Error paging customer devices from DB:', err);
      return res.status(500).json({ message: 'Could not load the device register from the database. Reload to retry.' });
    }
  }

  const matching = filterCustomerDeviceMirror(opts);
  if (exportAll) {
    const truncated = matching.length > CUSTOMER_DEVICE_EXPORT_MAX;
    const data = truncated ? matching.slice(0, CUSTOMER_DEVICE_EXPORT_MAX) : matching;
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

/** Exact per-status counts for the register KPIs, under the current search filters. */
export async function get_customerDevicesOverview(req: any, res: Response): Promise<any> {
  const scope = resolveCustomerDeviceScope(req, res);
  if (!scope) return;
  const opts = customerDeviceQueryOptions(req, scope);
  if (scope.empty) return res.json({ total: 0, counts: {} });

  if (getPgConnected()) {
    try {
      const overview = buildCustomerDeviceOverviewQuery(opts);
      const r = await pgPool.query(overview.sql, overview.params as any[]);
      const counts: Record<string, number> = {};
      let total = 0;
      for (const row of r.rows) {
        const status = String(row.status || '').toUpperCase();
        if (!status) continue;
        const count = Number(row.count) || 0;
        counts[status] = (counts[status] || 0) + count;
        total += count;
      }
      return res.json({ total, counts });
    } catch (err: any) {
      console.error('Error counting customer devices from DB:', err);
      return res.status(500).json({ message: 'Could not count the device register. Reload to retry.' });
    }
  }

  const mirror = filterCustomerDeviceMirror({ ...opts, status: undefined });
  const counts: Record<string, number> = {};
  for (const row of mirror) {
    const status = String(row.status || '').toUpperCase();
    if (!status) continue;
    counts[status] = (counts[status] || 0) + 1;
  }
  res.json({ total: mirror.length, counts });
}

/** Forwarded from inventory.routes.ts (post_customerDevices). */
export async function post_customerDevices(req: any, res: Response): Promise<any> {
try {
    const newRecord: CustomerDeviceRecord = {
      id: req.body.id || `cust-${Date.now()}`,
      ...req.body,
    };
    const normalizedDeviceSerial = String(newRecord.deviceSerial || '').trim().toUpperCase();
    const normalizedPonSerial = String(newRecord.ponSerial || '').trim().toUpperCase();
    if (!normalizedDeviceSerial || !normalizedPonSerial) {
      res.status(400).json({ message: 'Device serial and PON serial are required.' });
      return;
    }
    const duplicateLocal = findCdrDuplicate(customerDeviceRecords, newRecord);
    if (duplicateLocal) {
      return res.status(409).json({ message: cdrDuplicateMessage(duplicateLocal.field) });
    }
    if (getPgConnected()) {
      const duplicateDb = await pgPool.query(
        CDR_DUPLICATE_CHECK_SQL,
        [newRecord.id, normalizedDeviceSerial, normalizedPonSerial, macKey(newRecord.macAddress)]
      );
      if (duplicateDb.rowCount) {
        return res.status(409).json({ message: cdrDuplicateMessage(cdrDuplicateFromRow(duplicateDb.rows[0]).field) });
      }
    }
    const custCode = newRecord.customerCode || newRecord.customerId;
    const branchId = newRecord.branchId || 'WH001';
    const nextStatus = String(newRecord.status || 'ACTIVE').trim().toUpperCase() as CustomerDeviceRecord['status'];
    if (isLegacyCdrStatus(nextStatus)) {
      return res.status(400).json({
        message: `${nextStatus} is a legacy read-only status. Use ROUTER_COLLECTED for a collection or REFUND/IN_STOCK for a return.`,
      });
    }
    const previousRecord = customerDeviceRecords.find((c) => c.id === newRecord.id);
    let previousStatus = previousRecord?.status;
    if (getPgConnected() && !previousStatus) {
      const existingRecord = await pgPool.query(CDR_EXISTING_STATUS_SQL, [newRecord.id]);
      previousStatus = existingRecord.rows[0]?.status;
    }
    const wasAssigned = Boolean(previousStatus && previousStatus !== 'IN_STOCK');
    const isAssigned = nextStatus !== 'IN_STOCK';
    const assignmentDelta = (isAssigned ? 1 : 0) - (wasAssigned ? 1 : 0);
    const product = products.find((entry) => entry.name.trim().toLowerCase() === String(newRecord.productName || '').trim().toLowerCase());
    if (isAssigned && !product) return res.status(400).json({ message: 'A valid product is required when assigning a device.' });

    const issuedDateAD = newRecord.issuedDateAD || businessDateAD();
    const issuedDateBS = newRecord.issuedDateBS || todayBs(); // C4: from bs_day_records cache
    const remainsAssigned = serialStatusForCdrStatus(nextStatus) === 'CUSTOMER_ASSIGNED';

    // WTY-5: the customer promise is captured with the issue, in the same
    // transaction as the device row. The switch is explicit, so "no warranty"
    // is a declaration rather than an empty field that would re-derive 12.
    const sellerWarrantyPlan = remainsAssigned && normalizedDeviceSerial
      ? buildSellerCoverageCaptures({
          startDateAD: issuedDateAD,
          entries: [{
            deviceSerial: normalizedDeviceSerial,
            productId: product?.id || null,
            productName: product?.name || String(newRecord.productName || ''),
            warrantyCovered: req.body.sellerWarrantyCovered,
            warrantyEndDateAD: req.body.sellerWarrantyEndDateAD,
          }],
          productFor: () => product,
          partyId: newRecord.customerId || newRecord.customerCode || null,
          partyName: newRecord.customerName || null,
          branchId,
          sourceType: 'CUSTOMER_DEVICE',
          sourceId: newRecord.id,
          sourceNumber: normalizedDeviceSerial,
          itemCategory: 'CPE',
          startBasis: 'ISSUE_DATE',
          deviceRecordIdFor: () => newRecord.id,
        })
      : { captures: [], error: null };
    if (sellerWarrantyPlan.error) return res.status(400).json({ message: sellerWarrantyPlan.error });

    // ---------------------------------------------------------------------
    // Single-movement guard (stock-movement audit): a unit deployed by the
    // Assign Fixed Asset flow (deployFromStock) already consumed one stock
    // unit and wrote its own STOCK_OUT ledger row (`txn-asset-<assetId>`).
    // The rental-CPE record that same flow creates must NOT consume a second
    // unit: when the serial carries that proof, the stock change (either
    // direction) is skipped and the asset's ledger row stands as the single
    // movement for the device. Every stock change this endpoint DOES apply
    // writes its own ledger row below, so the movement ledger always matches
    // inventory_stock.
    // ---------------------------------------------------------------------
    let stockAlreadyConsumedByAsset = false;
    if (assignmentDelta !== 0 && normalizedDeviceSerial) {
      if (getPgConnected()) {
        const proof = await pgPool.query(CDR_ASSET_DEPLOY_PROOF_SQL, [normalizedDeviceSerial]);
        stockAlreadyConsumedByAsset = (proof.rowCount ?? 0) > 0;
      } else {
        const deployed = serialLogs.find(
          (entry) =>
            String(entry.deviceSerial || '').trim().toUpperCase() === normalizedDeviceSerial &&
            entry.sourceType === 'FIXED_ASSET' &&
            entry.sourceId
        );
        stockAlreadyConsumedByAsset = Boolean(
          deployed && transactionLogs.some((txn) => txn.id === `txn-asset-${deployed.sourceId}`)
        );
      }
    }
    const applyStockChange = assignmentDelta !== 0 && Boolean(product) && !stockAlreadyConsumedByAsset;

    /** Ledger row for the ±1 stock movement this endpoint applies. */
    const buildAssignmentTxn = (quantityBefore: number, quantityAfter: number): TransactionLog => ({
      id: `txn-cdr-${newRecord.id}-${assignmentDelta > 0 ? 'assign' : 'release'}`,
      transactionNumber: `TXN-CDR-${Math.floor(10000 + Math.random() * 90000)}`,
      productId: product!.id,
      productSku: product!.sku || '',
      productName: product!.name || newRecord.productName || 'Product',
      branchId,
      changeType: (assignmentDelta > 0 ? 'STOCK_OUT' : 'MANUAL_ADJUSTMENT') as TransactionLog['changeType'],
      quantityBefore,
      quantityChanged: quantityAfter - quantityBefore,
      quantityAfter,
      unitCost: Number(product!.costPrice) || 0,
      referenceDocId: custCode || normalizedDeviceSerial || newRecord.id,
      timestampAD: issuedDateAD,
      timestampBS: issuedDateBS,
    });

    // Assignment picks a unit out of branch stock: the DEVICE SERIAL must name
    // an IN_STOCK register row of this branch. Without this gate a CDR row
    // could name a unit the register never received (or one held elsewhere),
    // and the UPDATE-if-exists sync below would silently no-op.
    const assignmentGateEntry = {
      deviceSerial: normalizedDeviceSerial,
      ponSerial: '',
      macAddress: '',
      productId: product?.id || '',
      productName: product?.name || String(newRecord.productName || ''),
    };
    const assignmentGateRules = { branchId, allowedStatuses: ['IN_STOCK'] as const, matchProduct: false };
    if (isAssigned && normalizedDeviceSerial && !stockAlreadyConsumedByAsset && !getPgConnected()) {
      resolveSerialGateInMemory(serialLogs as any, [assignmentGateEntry], assignmentGateRules, {
        action: 'assigned to a customer',
      });
    }

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        if (isAssigned && normalizedDeviceSerial && !stockAlreadyConsumedByAsset) {
          await resolveSerialGateInDb(client, [assignmentGateEntry], assignmentGateRules, {
            action: 'assigned to a customer',
          });
        }
        if (applyStockChange && product) {
          const stockChange = assignmentDelta < 0 ? 1 : -1;
          // A release restores the unit at the cost its assignment recorded;
          // an issue relieves the row's current weighted average. Both flows
          // carry that value into the stock row and the journal together.
          let releaseCost = 0;
          if (stockChange > 0) {
            const prior = await client.query(TXN_ISSUE_COST_SQL, [`txn-cdr-${newRecord.id}-assign`]);
            releaseCost = Math.max(
              0,
              Number(prior.rows[0]?.unitCost) || Number(product.costPrice) || 0
            );
          }
          // Both directions return the true post-update balance so the ledger
          // row records database-accurate before/after quantities.
          const stockResult = stockChange < 0
            ? await client.query(
                CDR_ASSIGNMENT_STOCK_SQL,
                cdrAssignmentStockParams(stockChange, product.id, branchId, 1)
              )
            : await client.query(
                CDR_ASSIGNMENT_STOCK_RETURN_SQL,
                cdrAssignmentReturnParams(stockChange, product.id, branchId, releaseCost)
              );
          if (stockResult.rowCount !== 1) throw new Error(`Insufficient available stock for ${newRecord.productName}.`);
          const quantityAfter = Number(stockResult.rows[0]?.quantity_on_hand);
          const issueCost = stockChange < 0
            ? Math.max(
                0,
                Number((await loadStockAverageCosts(client, branchId, [product.id])).get(product.id)) ||
                  Number(product.costPrice) ||
                  0
              )
            : releaseCost;
          const assignmentTxn = buildAssignmentTxn(quantityAfter - stockChange, quantityAfter);
          assignmentTxn.unitCost = issueCost;
          await client.query(TXN_INSERT_ON_CONFLICT_SQL, txnInsertOnConflictParams(assignmentTxn));
          const cpeInput = {
            branchId,
            productId: product.id,
            quantity: 1,
            unitCost: issueCost,
            dateAD: issuedDateAD,
            sourceType: 'CPE_DEVICE' as const,
            sourceId: String(newRecord.id),
            memo: `Customer device ${stockChange < 0 ? 'assignment' : 'release'} ${newRecord.deviceSerial || newRecord.id}`,
            actor: getUserFromReq(req)?.email || null,
          };
          if (stockChange < 0) {
            await postCpeIssueJournal(client, cpeInput);
          } else {
            await postCpeReleaseJournal(client, cpeInput);
          }
        }
        await client.query(
          CDR_UPSERT_SQL,
          customerDeviceInsertParams({
            ...newRecord,
            customerId: newRecord.customerId || custCode,
            customerCode: custCode,
            branchId,
            status: nextStatus,
            issuedDateAD,
            issuedDateBS,
          } as CustomerDeviceRecord)
        );

        // The promise follows the device row in the same transaction; a
        // release/collection retires it instead of leaving a phantom term.
        if (remainsAssigned) {
          await writeSellerCoveragePlan(client, sellerWarrantyPlan.captures);
        } else {
          await supersedeSellerCoverageForDevice(client, newRecord.id);
        }

        // Sync the Serial Log Register: assigning (or releasing) a device in
        // this directory must flip the unit's register status, or the
        // register's status filter disagrees with the customer directory
        // (CDR↔serial_log audit). UPDATE-if-exists — a serial the register
        // never received is not fabricated here.
        if (normalizedDeviceSerial) {
          const serialStatus = serialStatusForCdrStatus(nextStatus);
          if (serialStatus) {
            await client.query(
              SERIAL_LOG_SYNC_ON_CDR_SQL,
              serialLogCdrSyncParams({
                status: serialStatus,
                customerId: newRecord.customerId || custCode || null,
                customerName: newRecord.customerName || null,
                branchId,
                historyEntry: cdrHistoryEntry(
                  serialStatus,
                  newRecord.id,
                  issuedDateAD,
                  `Customer device assignment: status ${nextStatus} for ${newRecord.customerName}`
                ),
                deviceSerial: normalizedDeviceSerial,
              })
            );
          }
        }

        const countDelta = assignmentDelta;
        await client.query(
          CDR_CUSTOMER_COUNT_UPSERT_SQL,
          customerCountUpsertParams({
            id: custCode || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
            customerId: custCode || `CUS-${Math.floor(10000 + Math.random() * 90000)}`,
            customerName: newRecord.customerName,
            username: newRecord.customerName.toLowerCase().replace(/\s+/g, '.'),
            contactPhone: newRecord.contactPhone || '9800000000',
            branchId: newRecord.branchId || 'WH001',
            installationAddress: newRecord.installationAddress || 'Nepal',
            countDelta,
          })
        );
      });
    } else if (applyStockChange && product) {
      const stockRecord = inventoryStock.find((entry) => entry.productId === product.id && entry.branchId === branchId);
      if (assignmentDelta > 0 && (!stockRecord || stockRecord.quantityOnHand < 1)) {
        res.status(400).json({ message: `Insufficient available stock for ${newRecord.productName}.` });
        return;
      }
      const quantityBefore = Number(stockRecord?.quantityOnHand) || 0;
      const quantityAfter = assignmentDelta > 0 ? quantityBefore - 1 : quantityBefore + 1;
      if (stockRecord) {
        stockRecord.quantityOnHand = quantityAfter;
        stockRecord.lastUpdated = new Date().toISOString();
      } else {
        // Release materialises the branch row the same way the PG path does.
        setInventoryStock(withAppended(inventoryStock, {
          id: `stk-${branchId.toLowerCase()}-${product.id}`,
          productId: product.id,
          branchId,
          quantityOnHand: quantityAfter,
          damagedQty: 0,
          reservedQty: 0,
          incomingQty: 0,
          minReorderLevel: 5,
          lastUpdated: new Date().toISOString(),
        }));
      }
      setTransactionLogs(withPrepended(transactionLogs, buildAssignmentTxn(quantityBefore, quantityAfter)));
    }
    // The CPE count upsert above is an INSERT ... ON CONFLICT: for an unknown
    // customer id it creates the customer_records row (ACTIVE, credit 0), so it
    // moves the directory's count too, not just assigned_devices_count.
    if (getPgConnected()) invalidateCustomerKpis();
    const idx = customerDeviceRecords.findIndex((c) => c.id === newRecord.id);
    setCustomerDeviceRecords(idx >= 0
      ? withReplaced(customerDeviceRecords, idx, { ...newRecord, status: nextStatus, branchId })
      : withPrepended(customerDeviceRecords, { ...newRecord, status: nextStatus, branchId }));
    // Demo twin of the seller coverage write above.
    if (!getPgConnected()) {
      if (remainsAssigned) {
        for (const capture of sellerWarrantyPlan.captures) recordWarrantyCoverageMirror(capture);
      } else {
        supersedeSellerCoverageForDeviceMirror(newRecord.id);
      }
    }
    // Demo mode: mirror the register flip the PG path wrote above.
    if (!getPgConnected() && normalizedDeviceSerial) {
      const serialStatus = serialStatusForCdrStatus(nextStatus);
      if (serialStatus) {
        setSerialLogs(flipSerialMirror(
          serialLogs,
          normalizedDeviceSerial,
          serialStatus,
          newRecord.customerId || custCode || null,
          newRecord.customerName || null,
          cdrHistoryEntry(
            serialStatus,
            newRecord.id,
            issuedDateAD,
            `Customer device assignment: status ${nextStatus} for ${newRecord.customerName}`
          )
        ));
      }
    }
    await logAuditEvent(req, 'ASSIGN_CUSTOMER_CPE', 'CPE_MANAGEMENT', `Assigned CPE Device Serial ${newRecord.deviceSerial} (PON: ${newRecord.ponSerial || 'N/A'}) to customer ${newRecord.customerName}`, newRecord.branchId);
    res.status(201).json(newRecord);
  } catch (err: any) {
    console.error('Error adding customer device:', err);
    const mapped = errorResponse(err);
    res.status(mapped.status).json({ message: mapped.message });
  }

}

/** Forwarded from inventory.routes.ts (patch_status2). */
export async function patch_status2(req: any, res: Response): Promise<any> {
  let record: any = null;
  let statusBefore: any = null;
try {
    const { id } = req.params;
    const { status } = req.body;
    record = customerDeviceRecords.find((c) => c.id === id);

    if (getPgConnected() && !record) {
      const r = await pgPool.query(CDR_FIND_NARROW_SQL, [id]);
      if (r.rows.length > 0) record = r.rows[0];
    }
    if (!record) return res.status(404).json({ message: 'Customer device record not found' });

    // Object-level branch check. The app-level enforceBranchAccess middleware
    // runs before Express has populated req.params.id, so a PATCH whose body
    // carries no branchId (this one) would otherwise let a branch user patch a
    // record in another branch. Match that middleware's branch rule here, before
    // any mirror or database mutation.
    const actor = getUserFromReq(req);
    const isHq = actor.role === 'SUPER_ADMIN' || actor.role === 'HEAD_OFFICE_ADMIN';
    if (!isHq) {
      const allowedBranches = new Set<string>([actor.branchId || '', ...(actor.allowedBranchIds || [])].filter(Boolean));
      if (!record.branchId || !allowedBranches.has(String(record.branchId))) {
        return res.status(403).json({ message: 'Forbidden: this record belongs to another branch.' });
      }
    }

    const oldStatus = record.status;
    statusBefore = record.status;
    const newStatusStr = String(status || '').trim().toUpperCase() as CustomerDeviceRecord['status'];
    if (!newStatusStr) {
      return res.status(400).json({ message: 'A device status is required.' });
    }
    if (isLegacyCdrStatus(newStatusStr)) {
      return res.status(400).json({
        message: `${newStatusStr} is a legacy read-only status. Use ROUTER_COLLECTED for a collection or REFUND/IN_STOCK for a return.`,
      });
    }

    record.status = newStatusStr;

    // CPE-3/D1: a collection status moves the linked fixed asset too. The
    // same service the approval path uses keys the stock credit on the asset
    // id, so a status PATCH after an approved collection cannot credit twice.
    const collectionStatus = serialStatusForCdrStatus(newStatusStr) === 'IN_STOCK';
    const todayAD = businessDateAD();
    let collectionLedger: TransactionLog | null = null;

    if (getPgConnected()) {
      // One transaction: the CDR status flip, the Serial Log Register flip
      // and the fixed-asset lifecycle commit together or not at all.
      await withTransaction(async (client) => {
        await client.query(CDR_UPDATE_STATUS_SQL, [newStatusStr, id]);
        // WTY-5: a collection, refund or stock return ends the customer
        // promise. The old period stays for audit; the register stops showing
        // it as current.
        if (serialStatusForCdrStatus(newStatusStr) !== 'CUSTOMER_ASSIGNED') {
          await supersedeSellerCoverageForDevice(client, id);
        }
        const serialStatus = serialStatusForCdrStatus(newStatusStr);
        if (serialStatus && record!.deviceSerial) {
          await client.query(
            SERIAL_LOG_SYNC_ON_CDR_SQL,
            serialLogCdrSyncParams({
              status: serialStatus,
              customerId: (record as any).customerId ?? null,
              customerName: (record as any).customerName ?? null,
              branchId: (record as any).branchId ?? null,
              historyEntry: cdrHistoryEntry(
                serialStatus,
                id,
                todayAD,
                `CPE status change: ${oldStatus} → ${newStatusStr}`
              ),
              deviceSerial: record!.deviceSerial,
            })
          );
        }
        if (collectionStatus) {
          const collected = await collectCpeFixedAsset({
            client,
            cpeId: id,
            deviceSerial: record.deviceSerial,
            requestNumber: `CPE-STATUS-${id}`,
            todayAD,
            todayBS: todayBs(),
            branchId: record.branchId,
            products,
            fallbackProduct: products.find(
              (p) => p.name.trim().toLowerCase() === String(record!.productName || '').trim().toLowerCase()
            ),
            allowUnlinkedRestock: true,
            changeType: 'PULLOUT',
            actor: getUserFromReq(req)?.email || null,
          });
          collectionLedger = collected.ledger;
        }
      });
      if (collectionLedger) setTransactionLogs(withPrepended(transactionLogs, collectionLedger));
    }
    // Demo mode: mirror the register flip so both surfaces stay in step.
    if (!getPgConnected()) {
      if (serialStatusForCdrStatus(newStatusStr) !== 'CUSTOMER_ASSIGNED') {
        supersedeSellerCoverageForDeviceMirror(id);
      }
      const serialStatus = serialStatusForCdrStatus(newStatusStr);
      if (serialStatus && record.deviceSerial) {
        setSerialLogs(flipSerialMirror(
          serialLogs,
          record.deviceSerial,
          serialStatus,
          (record as any).customerId ?? null,
          (record as any).customerName ?? null,
          cdrHistoryEntry(
            serialStatus,
            id,
            businessDateAD(),
            `CPE status change: ${oldStatus} → ${newStatusStr}`
          )
        ));
      }
    }
    await logAuditEvent(req, 'UPDATE_CPE_DEVICE_STATUS', 'CPE_MANAGEMENT', `Updated CPE Device ${record.deviceSerial} status from ${oldStatus} to ${newStatusStr}`, record.branchId);
    res.json(record);
  } catch (err: any) {
    // The status flip is written to the mirror before the transaction; undo it
    // when the transaction (including the asset lifecycle) refuses.
    if (record && statusBefore) record.status = statusBefore;
    const { status: errStatus, message } = errorResponse(err);
    if (errStatus >= 500) console.error('Error updating CPE device status:', err);
    res.status(errStatus).json({ message });
  }

}

/**
 * One serial value → the device that holds it, or null. Shared by the serial
 * edit lookup and the exchange lookup so the two can never disagree about where
 * a unit is.
 */
async function resolveSerialRow(value: string, exclude: string[]): Promise<any | null> {
  const { params, serialLogSql, customerDeviceSql, fixedAssetSql } = buildSerialLookupSql(value, exclude);

  // 1. serial_log (register — one row per serial)
  const slRes = await pgPool.query(serialLogSql, params);
  if (slRes.rows.length > 0) return { ...slRes.rows[0], source: 'SERIAL_LOG' };

  // 2. customer_device_records (customer assignments)
  const cdrRes = await pgPool.query(customerDeviceSql, params);
  if (cdrRes.rows.length > 0) return { ...cdrRes.rows[0], source: 'CUSTOMER_DEVICE' };

  // 3. fixed_assets (device serial stored as tag_number)
  const faRes = await pgPool.query(fixedAssetSql, params);
  if (faRes.rows.length > 0) {
    return {
      deviceSerial: faRes.rows[0].deviceSerial,
      ponSerial: null,
      macAddress: null,
      productName: faRes.rows[0].productName,
      branchId: faRes.rows[0].branchId,
      branchName: faRes.rows[0].branchName,
      customerId: null,
      customerName: null,
      status: 'IN_STOCK',
      source: 'FIXED_ASSET',
    };
  }
  return null;
}

/** Forwarded from inventory.routes.ts (get_lookup). */
export async function get_lookup(req: any, res: Response): Promise<any> {
try {
    const value = String(req.query.value || '').trim();
    const exclude = Array.isArray(req.query.exclude)
      ? req.query.exclude.map((v: any) => String(v || '').trim().toUpperCase()).filter(Boolean)
      : String(req.query.exclude || '').trim().toUpperCase()
        ? [String(req.query.exclude).trim().toUpperCase()]
        : [];
    if (!value) return res.status(400).json({ message: 'value query parameter is required.' });
    if (!getPgConnected()) return res.status(503).json({ message: 'Database not connected.' });

    const row = await resolveSerialRow(value, exclude);
    if (!row) return res.status(404).json({ message: 'No device holds this serial.' });
    res.json(row);
    return;
  } catch (err: any) {
    console.error('Error looking up serial:', err);
    res.status(500).json({ message: err.message || 'Database error' });
    return;
  }

}

/**
 * Forwarded from inventory.routes.ts (get_exchangeLookup). Same resolution, but
 * open to the exchange audience (which includes branch-bound FIELD_TECHNICIAN /
 * BRANCH_MANAGER), so a unit held OUTSIDE their branches reports only its state
 * and branch — never the customer holding it.
 */
export async function get_exchangeLookup(req: any, res: Response): Promise<any> {
try {
    const value = String(req.query.value || '').trim();
    if (!value) return res.status(400).json({ message: 'value query parameter is required.' });
    if (!getPgConnected()) return res.status(503).json({ message: 'Database not connected.' });

    const row = await resolveSerialRow(value, []);
    if (!row) return res.status(404).json({ message: 'No device holds this serial.' });

    const user = req.user || {};
    const allowed = new Set<string>([user.branchId, ...(user.allowedBranchIds || [])].filter(Boolean));
    const isHq = user.role === 'SUPER_ADMIN' || user.role === 'HEAD_OFFICE_ADMIN';
    if (!isHq && row.branchId && !allowed.has(String(row.branchId))) {
      delete row.customerName;
      delete row.customerId;
    }
    res.json(row);
    return;
  } catch (err: any) {
    console.error('Error looking up serial for exchange:', err);
    res.status(500).json({ message: err.message || 'Database error' });
    return;
  }

}

/** Forwarded from inventory.routes.ts (get_lookup2). */
/** Forwarded from inventory.routes.ts (get_lookup3). */
/** Forwarded from inventory.routes.ts (post_dual). */
export async function post_dual(req: any, res: Response): Promise<any> {
try {
    const { a, b } = req.body || {};
    const validationError = validateDualEditPayload(a, b);
    if (validationError) {
      res.status(validationError.status).json({ message: validationError.message });
      return;
    }

    const result = await applyDualEdit(runSerialEditCapture, req.user, a, b, generateParkTag());
    if (result.ok === false) {
      // One transaction per edit; a failed step leaves prior steps applied
      // (each step is itself atomic). The failure payload reports which step
      // failed so the client can show the exact conflict.
      res.status(result.status).json(result.payload);
      return;
    }

    res.json({ success: true, message: 'Serial corrections applied across all inventory records.', results: result.results });
    return;
  } catch (err: any) {
    console.error('Error applying dual serial correction:', err);
    res.status(err.status || 500).json({ message: err.message || 'Database error' });
    return;
  }

}

/**
 * Audit a refused replacement: the serial, the register's own status and branch
 * (never the caller's claim), and the reason it was refused. A refusal changes
 * no state, so this records an ATTEMPT — the pattern a register exists to
 * expose, e.g. the same unit claimed from two branches in one afternoon.
 */
async function logExchangeRefusal(
  req: any,
  serial: string,
  reason: string,
  branchId?: string
): Promise<void> {
  const normalized = String(serial || '').trim().toUpperCase();
  if (!normalized) return;
  const key = normalized;
  let status = 'UNKNOWN';
  let heldAt = String(branchId || '').trim();
  try {
    if (getPgConnected()) {
      const row = await resolveSerialRow(normalized, []);
      if (row) {
        status = String(row.status || 'UNKNOWN').toUpperCase();
        heldAt = String(row.branchId || heldAt);
      }
    } else {
      const row: any = serialLogs.find(
        (r: any) => String(r.deviceSerial || '').trim().toUpperCase() === key
      );
      if (row) {
        status = String(row.status || 'UNKNOWN').toUpperCase();
        heldAt = String(row.branchId || heldAt);
      }
    }
  } catch {
    // Diagnostic read only: the refusal must not fail because the audit could
    // not name the status.
  }
  const details = `Refused replacement SN ${normalized} — register status ${status}${heldAt ? ` at branch ${heldAt}` : ''}. ${String(reason || 'Replacement refused.').slice(0, 300)}`;
  try {
    if (getPgConnected()) {
      // Await the insert on the caller's scope so the row exists by the time
      // the refusal is returned (tests and audits both read it immediately).
      await logAuditEvent(req, 'DEVICE_EXCHANGE_REFUSED', 'CPE_MANAGEMENT', details, heldAt || undefined, pgPool);
    } else {
      await logAuditEvent(req, 'DEVICE_EXCHANGE_REFUSED', 'CPE_MANAGEMENT', details, heldAt || undefined);
    }
  } catch (e: any) {
    console.error('audit_logs persist failed: DEVICE_EXCHANGE_REFUSED', e?.message || e);
  }
}

/**
 * Forwarded from inventory.routes.ts (post_exchangeRefusal). The dialogs refuse
 * a known-bad replacement before submitting, so those attempts never reach
 * post_exchange; they report them here. Audit only — nothing is written except
 * the audit row, and the server re-resolves the unit rather than trusting the
 * client's description of it.
 */
export async function post_exchangeRefusal(req: any, res: Response): Promise<any> {
  const serial = String(req.body?.serial || '').trim();
  if (!serial) return res.status(400).json({ message: 'serial is required.' });
  await logExchangeRefusal(
    req,
    serial,
    String(req.body?.reason || ''),
    String(req.body?.branchId || '')
  );
  return res.status(204).end();
}

/** Forwarded from inventory.routes.ts (post_exchange). */
export async function post_exchange(req: any, res: Response): Promise<any> {
  // Hoisted so the catch block can undo mirror writes when PG refuses.
  let mirrorOld: any = null;
  let mirroredNewRecordId: string | null = null;
  let mirrorStatusBefore: { status: unknown; notes: unknown } | null = null;
  // Hoisted so the catch block can audit a refused replacement.
  let refusalSerial = '';
  let refusalBranchId = '';
try {
    const {
      oldDeviceId,
      exchangeReason,
      oldDeviceAction,
      newProductName,
      newDeviceSerial,
      notes,
      branchId,
    } = req.body;
    // Hydrated below from the register when blank (one-field UX).
    let { newPonSerial, newMacAddress } = req.body;
    // Kept for the catch block: a refusal still has to name what was refused.
    refusalSerial = String(newDeviceSerial || '').trim();
    refusalBranchId = String(branchId || '');

    // Mirror step 3: PG-first — the full-row read below used to run only on
    // a mirror miss, so a stale mirror row could seed the exchange response.
    mirrorOld = customerDeviceRecords.find((c) => c.id === oldDeviceId);
    let oldRecord: any;
    if (getPgConnected()) {
      const r = await pgPool.query(CDR_FIND_ALL_BY_ID_SQL, [oldDeviceId]);
      if (r.rows.length > 0) {
        const row = r.rows[0];
        oldRecord = {
          id: row.id,
          customerId: row.customer_id,
          customerName: row.customer_name,
          customerCode: row.customer_code,
          contactPhone: row.contact_phone,
          installationAddress: row.installation_address,
          branchId: row.branch_id,
          productName: row.product_name,
          deviceSerial: row.device_serial,
          ponSerial: row.pon_serial,
          macAddress: row.mac_address,
          status: row.status,
          issuedDateAD: row.issued_date_ad,
          issuedDateBS: row.issued_date_bs,
          purchaseBillRef: row.purchase_bill_ref,
          notes: row.notes,
        };
      }
    }

    if (!oldRecord) oldRecord = mirrorOld;

    if (!oldRecord) return res.status(404).json({ message: 'Old customer device record not found' });

    // Fill blank PON/MAC from the register row BEFORE the duplicate probe
    // (one-field UX). Otherwise a caller who sends only the replacement serial
    // would skip the MAC/PON half of the conflict check and reach the unique
    // index with the identity the register supplies.
    const replacementSerialForIdentity = String(newDeviceSerial || '').trim();
    if (replacementSerialForIdentity) {
      if (getPgConnected()) {
        const identity = await pgPool.query(SERIAL_LOG_IDENTITY_BY_SERIAL_SQL, [replacementSerialForIdentity]);
        const row = identity.rows[0];
        if (row) {
          if (!String(newPonSerial || '').trim()) newPonSerial = row.ponSerial || undefined;
          if (!String(newMacAddress || '').trim()) newMacAddress = row.macAddress || undefined;
        }
      } else {
        const row: any = serialLogs.find((r) => serialGateKey(r.deviceSerial) === serialGateKey(replacementSerialForIdentity));
        if (row) {
          if (!String(newPonSerial || '').trim()) newPonSerial = row.ponSerial || undefined;
          if (!String(newMacAddress || '').trim()) newMacAddress = row.macAddress || undefined;
        }
      }
    }

    // The register holds one row per serial (and per PON serial), so a
    // replacement identity that another device already owns can never be
    // written. Checked BEFORE any state is touched (mirror row included) so a
    // conflict is a clean 409 rather than a half-applied exchange that ends in
    // a unique-index 500 and a rolled-back stock movement.
    // The replacement must not reuse another row's serial, PON or MAC. The
    // local mirror is checked too, so the demo path gives the same 409 instead
    // of reaching the unique index.
    const exchangeDuplicate = findCdrDuplicate(customerDeviceRecords, {
      id: '',
      deviceSerial: newDeviceSerial,
      ponSerial: newPonSerial,
      macAddress: newMacAddress,
    });
    if (exchangeDuplicate) {
      const duplicateMessage = cdrDuplicateMessage(exchangeDuplicate.field);
      await logExchangeRefusal(req, String(newDeviceSerial), duplicateMessage, String(branchId || oldRecord.branchId || ''));
      res.status(409).json({ message: duplicateMessage });
      return;
    }
    if (getPgConnected() && newDeviceSerial) {
      const dupDevice = await pgPool.query(CDR_DUPLICATE_CHECK_SQL, [
        '',
        String(newDeviceSerial).trim().toUpperCase(),
        String(newPonSerial || '').trim().toUpperCase(),
        macKey(newMacAddress),
      ]);
      if (dupDevice.rowCount) {
        const duplicateMessage = cdrDuplicateMessage(cdrDuplicateFromRow(dupDevice.rows[0]).field);
        await logExchangeRefusal(req, String(newDeviceSerial), duplicateMessage, String(branchId || oldRecord.branchId || ''));
        res.status(409).json({ message: duplicateMessage });
        return;
      }
    }

    // The replacement unit has to BE stock: this endpoint used to trust the
    // client's newDeviceSerial outright, so an exchange could hand a customer a
    // serial the register never received (or one sitting at another branch) and
    // the UPDATE-if-exists sync further down would silently no-op while the
    // customer row claimed the device. The register is now the authority, and
    // the same rule is re-applied with a row lock inside the transaction.
    const replacementSerial = String(newDeviceSerial || '').trim();
    const exchBranchId = String(branchId || oldRecord.branchId || '');
    refusalBranchId = exchBranchId;
    const exchAction = String(oldDeviceAction || '').toUpperCase();
    const exchQty = 1;
    const replacementGateEntry = {
      deviceSerial: replacementSerial,
      ponSerial: String(newPonSerial || '').trim(),
      macAddress: String(newMacAddress || '').trim(),
      productId: '',
      productName: String(newProductName || oldRecord.productName || ''),
    };
    // A replacement may legitimately be a different model, so the product is not
    // matched; the branch and IN_STOCK are. Identity fields a caller DID send
    // are still checked, so a wrong PON/MAC is refused rather than overwritten.
    const replacementGateRules = {
      branchId: exchBranchId,
      allowedStatuses: ['IN_STOCK'] as const,
      matchProduct: false,
      matchPonWhenProvided: true,
      matchMac: true,
    };
    const replacementGateCtx = { action: 'used as a replacement device' };
    if (replacementSerial) {
      if (getPgConnected()) {
        // Pre-flight before any mirror state is touched, so a refusal is a clean
        // 400 that leaves the mirrors exactly as they were.
        await resolveSerialGateInDb(pgPool as any, [replacementGateEntry], replacementGateRules, replacementGateCtx);
      } else {
        resolveSerialGateInMemory(serialLogs as any, [replacementGateEntry], replacementGateRules, replacementGateCtx);
      }
    }

    const dateStrAD = businessDateAD();
    // A PG failure after the mirror writes below must not leave a phantom
    // replacement row and a flipped old record behind.
    mirrorStatusBefore = mirrorOld ? { status: mirrorOld.status, notes: mirrorOld.notes } : null;

    oldRecord.status = 'EXCHANGED';
    oldRecord.notes = `[EXCHANGED on ${dateStrAD}] Reason: ${exchangeReason || 'Defective / Replacement'}. Old device disposition: ${oldDeviceAction}. Replacement SN: ${newDeviceSerial}. ${oldRecord.notes || ''}`;
    // Dual-write: the mirror copy used to BE oldRecord (mirror-first read),
    // so flip it explicitly when the read came from PG.
    if (mirrorOld && mirrorOld !== oldRecord) {
      mirrorOld.status = oldRecord.status;
      mirrorOld.notes = oldRecord.notes;
    }

    const newRecord: CustomerDeviceRecord = {
      id: `cust-${Date.now()}`,
      customerId: oldRecord.customerId,
      customerName: oldRecord.customerName,
      customerCode: oldRecord.customerCode,
      contactPhone: oldRecord.contactPhone,
      installationAddress: oldRecord.installationAddress,
      branchId: branchId || oldRecord.branchId,
      productName: newProductName || oldRecord.productName,
      deviceSerial: newDeviceSerial,
      ponSerial: newPonSerial,
      macAddress: newMacAddress || undefined,
      status: 'RENTAL',
      issuedDateAD: dateStrAD,
      issuedDateBS: todayBs(), // C4: from bs_day_records cache, not a hardcoded date
      purchaseBillRef: oldRecord.purchaseBillRef,
      notes: `[REPLACEMENT DEVICE] Replaced previous SN ${oldRecord.deviceSerial} on ${dateStrAD}. ${notes || ''}`,
    };

    // WTY-5: an exchange restarts the customer promise on the replacement and
    // retires the old unit's row. The operator's switch/date wins; otherwise
    // the replacement product's seller term prefills it.
    const exchNewProd = products.find(
      (p) => p.name.trim().toLowerCase() === String(newProductName || oldRecord.productName || '').trim().toLowerCase()
    );
    const sellerWarrantyPlan = replacementSerial
      ? buildSellerCoverageCaptures({
          startDateAD: dateStrAD,
          entries: [{
            deviceSerial: replacementSerial,
            productId: exchNewProd?.id || null,
            productName: exchNewProd?.name || String(newProductName || oldRecord.productName || ''),
            warrantyCovered: req.body.sellerWarrantyCovered,
            warrantyEndDateAD: req.body.sellerWarrantyEndDateAD,
          }],
          productFor: () => exchNewProd,
          partyId: oldRecord.customerId || oldRecord.customerCode || null,
          partyName: oldRecord.customerName || null,
          branchId: exchBranchId,
          sourceType: 'CUSTOMER_EXCHANGE',
          sourceId: newRecord.id,
          sourceNumber: replacementSerial,
          itemCategory: 'CPE',
          startBasis: 'ISSUE_DATE',
          deviceRecordIdFor: () => newRecord.id,
        })
      : { captures: [], error: null };
    if (sellerWarrantyPlan.error) return res.status(400).json({ message: sellerWarrantyPlan.error });

    mirroredNewRecordId = newRecord.id;
    setCustomerDeviceRecords(upsertCdrMirror(customerDeviceRecords, newRecord).rows);

    // Stock maintenance for the OLD unit's disposition (exchange audit fix):
    // the Exchange form promises "RESTOCK → +1 Stock" and "DAMAGE →
    // Quarantined RMA Stock", but the handler never touched inventory_stock,
    // so restocked units vanished from branch inventory and RMA units never
    // reached the damaged bucket. Product resolved by name (CDR carries the
    // product name only, same pattern as the approval restock in misc).
    const exchProd = products.find((p) => p.name.trim().toLowerCase() === String(oldRecord.productName || '').trim().toLowerCase());
    const exchStockTxn = (changeType: 'PULLOUT' | 'DAMAGE', before: number, after: number): TransactionLog => ({
      id: `txn-exchange-${oldDeviceId}-${Date.now()}`,
      transactionNumber: `EXC-${oldDeviceId}-${Date.now()}`,
      productId: exchProd?.id || '',
      productSku: exchProd?.sku || '',
      productName: oldRecord.productName,
      branchId: exchBranchId,
      changeType,
      quantityBefore: before,
      quantityChanged: 1,
      quantityAfter: after,
      unitCost: exchProd?.costPrice || 0,
      referenceDocId: newRecord.id,
      timestampAD: dateStrAD,
      timestampBS: newRecord.issuedDateBS,
    });

    if (getPgConnected()) {
      await withTransaction(async (client) => {
        // Authoritative re-check: the pre-flight above could have been raced by
        // another consumer of this serial. FOR UPDATE pins the row until the
        // CUSTOMER_ASSIGNED flip below commits.
        if (replacementSerial) {
          await resolveSerialGateInDb(client, [replacementGateEntry], replacementGateRules, replacementGateCtx);
        }
        await client.query(CDR_EXCHANGE_STATUS_SQL, ['EXCHANGED', oldRecord.notes, oldDeviceId]);

        // Replacement row, serial-keyed: a serial the register has seen before
        // (e.g. a unit swapped back in) is re-activated instead of inserted.
        await registerCustomerDeviceRow(client, newRecord);

        // The old unit's promise ends; the replacement's begins — same
        // transaction, so the register cannot show two current rows for one
        // customer device.
        await supersedeSellerCoverageForDevice(client, oldDeviceId);
        await writeSellerCoveragePlan(client, sellerWarrantyPlan.captures);

        // +1 usable stock (RESTOCK) or +1 damaged stock (DAMAGE) at the
        // fulfilling branch; DISPOSED is scrap and correctly adds nothing.
        if (exchProd && (exchAction === 'RESTOCK' || exchAction === 'DAMAGE')) {
          const returnParams = cdrAssignmentReturnParams(exchQty, exchProd.id, exchBranchId);
          const stockRes = exchAction === 'RESTOCK'
            ? await client.query(CDR_ASSIGNMENT_STOCK_RETURN_SQL, returnParams)
            : await client.query(CDR_ASSIGNMENT_DAMAGED_RETURN_SQL, returnParams);
          const col = exchAction === 'RESTOCK' ? 'quantity_on_hand' : 'damaged_qty';
          const quantityAfter = Number(stockRes.rows[0]?.[col]);
          if (Number.isFinite(quantityAfter)) {
            await client.query(
              TXN_INSERT_ON_CONFLICT_SQL,
              txnInsertOnConflictParams(exchStockTxn(exchAction === 'RESTOCK' ? 'PULLOUT' : 'DAMAGE', quantityAfter - exchQty, quantityAfter))
            );
          }
        }

        // Sync the Serial Log Register with BOTH halves of the exchange:
        // the old unit's disposition (restock → IN_STOCK, damage/disposal →
        // DAMAGED) and the replacement unit taking over the customer
        // (CUSTOMER_ASSIGNED). Neither was recorded before, so the register
        // kept the old serial assigned and never knew the new one
        // (CDR↔serial_log audit finding). UPDATE-if-exists on both.
        const exchangeDateAD = dateStrAD;
        const oldSerialStatus = serialStatusForExchangeAction(oldDeviceAction);
        await client.query(
          SERIAL_LOG_SYNC_ON_CDR_SQL,
          serialLogCdrSyncParams({
            status: oldSerialStatus,
            customerId: null,
            customerName: null,
            branchId: branchId || oldRecord.branchId || null,
            historyEntry: cdrHistoryEntry(
              oldSerialStatus,
              newRecord.id,
              exchangeDateAD,
              `Device exchanged for ${oldRecord.customerName}: old unit ${oldDeviceAction} (replaced by SN ${newDeviceSerial})`
            ),
            deviceSerial: oldRecord.deviceSerial,
          })
        );
        await client.query(
          SERIAL_LOG_SYNC_ON_CDR_SQL,
          serialLogCdrSyncParams({
            status: 'CUSTOMER_ASSIGNED',
            customerId: newRecord.customerId || null,
            customerName: newRecord.customerName || null,
            branchId: newRecord.branchId || null,
            historyEntry: cdrHistoryEntry(
              'CUSTOMER_ASSIGNED',
              newRecord.id,
              exchangeDateAD,
              `Replacement device assigned to ${newRecord.customerName} (replaced SN ${oldRecord.deviceSerial})`
            ),
            deviceSerial: newRecord.deviceSerial,
          })
        );

        // CPE-3/D1: move the fixed asset's serial identity to the replacement
        // and post the replacement's STOCK_OUT here, so the branch stops
        // counting a unit the customer now holds in the same transaction that
        // credits the old unit's disposition. A registered asset can never
        // name the serial that just left.
        const exchangeAsset = await exchangeCpeFixedAsset({
          client,
          cpeId: oldDeviceId,
          oldSerial: oldRecord.deviceSerial,
          newSerial: newRecord.deviceSerial,
          newCdrId: newRecord.id,
          todayAD: exchangeDateAD,
          todayBS: newRecord.issuedDateBS,
          branchId: exchBranchId,
          newProductName: newRecord.productName,
          products,
        });

        // Stock value follows the units: a restocked old unit comes back at
        // its weighted average, and the replacement leaves at its own. When
        // both are the same model the two movements net to zero and the
        // service correctly posts nothing; a model change posts the net at
        // stock expense. Same transaction as the register flips and stock.
        const exchangeMovements: Array<{ productId: string; quantity: number; unitCost: number }> = [];
        const exchangeProductIds = [
          exchAction === 'RESTOCK' ? exchProd?.id : null,
          exchangeAsset.replacementStockDeducted ? exchangeAsset.replacementProductId : null,
        ].filter((id): id is string => Boolean(id));
        if (exchangeProductIds.length > 0) {
          const exchangeCosts = await loadStockAverageCosts(client, exchBranchId, exchangeProductIds);
          if (exchAction === 'RESTOCK' && exchProd) {
            const average = exchangeCosts.get(String(exchProd.id));
            exchangeMovements.push({
              productId: String(exchProd.id),
              quantity: 1,
              unitCost: average && average > 0 ? average : Number(exchProd.costPrice) || 0,
            });
          }
          if (exchangeAsset.replacementStockDeducted && exchangeAsset.replacementProductId) {
            const replacementId = String(exchangeAsset.replacementProductId);
            const average = exchangeCosts.get(replacementId);
            const replacement = products.find((entry) => entry.id === replacementId);
            exchangeMovements.push({
              productId: replacementId,
              quantity: -1,
              unitCost: average && average > 0 ? average : Number(replacement?.costPrice) || 0,
            });
          }
          await postStockValueJournal(client, {
            branchId: exchBranchId,
            journalDateAD: exchangeDateAD,
            sourceType: 'CPE_EXCHANGE',
            sourceId: newRecord.id,
            memo: `CPE exchange ${oldRecord.deviceSerial} → ${newRecord.deviceSerial}`,
            movements: exchangeMovements,
            actor: stockActor(req),
          });
        }
      });
    } else {
      // Demo mode: mirror both register flips.
      const oldSerialStatus = serialStatusForExchangeAction(oldDeviceAction);
      let nextSerials = flipSerialMirror(
        serialLogs,
        oldRecord.deviceSerial,
        oldSerialStatus,
        null,
        null,
        cdrHistoryEntry(
          oldSerialStatus,
          newRecord.id,
          dateStrAD,
          `Device exchanged for ${oldRecord.customerName}: old unit ${oldDeviceAction} (replaced by SN ${newDeviceSerial})`
        )
      );
      nextSerials = flipSerialMirror(
        nextSerials,
        newRecord.deviceSerial,
        'CUSTOMER_ASSIGNED',
        newRecord.customerId || null,
        newRecord.customerName || null,
        cdrHistoryEntry(
          'CUSTOMER_ASSIGNED',
          newRecord.id,
          dateStrAD,
          `Replacement device assigned to ${newRecord.customerName} (replaced SN ${oldRecord.deviceSerial})`
        )
      );
      setSerialLogs(nextSerials);
      // Demo mode twin of the coverage swap: the old unit's promise ends and
      // the replacement's starts in the same step.
      supersedeSellerCoverageForDeviceMirror(oldDeviceId);
      for (const capture of sellerWarrantyPlan.captures) recordWarrantyCoverageMirror(capture);
      // Demo-mode twin of the stock maintenance above.
      if (exchProd && (exchAction === 'RESTOCK' || exchAction === 'DAMAGE')) {
        let stk = inventoryStock.find((s) => s.productId === exchProd.id && s.branchId === exchBranchId);
        if (!stk) {
          stk = {
            id: `stk-${exchBranchId.toLowerCase()}-${exchProd.id}`,
            productId: exchProd.id,
            branchId: exchBranchId,
            quantityOnHand: 0,
            damagedQty: 0,
            reservedQty: 0,
            incomingQty: 0,
            averageCost: 0,
            lastUpdated: new Date().toISOString(),
          };
          setInventoryStock(withAppended(inventoryStock, stk));
        }
        const exchQohBefore = stk.quantityOnHand || 0;
        const exchDamagedBefore = stk.damagedQty || 0;
        if (exchAction === 'RESTOCK') stk.quantityOnHand = exchQohBefore + exchQty;
        else stk.damagedQty = exchDamagedBefore + exchQty;
        stk.lastUpdated = new Date().toISOString();
        setTransactionLogs(withPrepended(
          transactionLogs,
          exchStockTxn(
            exchAction === 'RESTOCK' ? 'PULLOUT' : 'DAMAGE',
            exchAction === 'RESTOCK' ? exchQohBefore : exchDamagedBefore,
            exchAction === 'RESTOCK' ? exchQohBefore + exchQty : exchDamagedBefore + exchQty
          )
        ));
      }

      // Demo-mode twin of CPE-3's replacement stock-out. Only moves when the
      // branch actually carries the replacement product, matching the PG path.
      const replProd =
        products.find(
          (p) => p.name.trim().toLowerCase() === String(newRecord.productName || '').trim().toLowerCase()
        ) || exchProd;
      const replStock = replProd
        ? inventoryStock.find((s) => s.productId === replProd.id && s.branchId === exchBranchId)
        : undefined;
      if (replProd && replStock && Number(replStock.quantityOnHand) >= 1) {
        const before = Number(replStock.quantityOnHand) || 0;
        replStock.quantityOnHand = before - 1;
        replStock.lastUpdated = new Date().toISOString();
        setTransactionLogs(
          withPrepended(transactionLogs, {
            id: exchangeOutLedgerId(newRecord.id),
            transactionNumber: `CPE-EXCHANGE-OUT-${newRecord.id}`,
            productId: replProd.id,
            productSku: replProd.sku || '',
            productName: replProd.name,
            branchId: exchBranchId,
            changeType: 'STOCK_OUT' as const,
            quantityBefore: before,
            quantityChanged: -1,
            quantityAfter: before - 1,
            unitCost: Number(replProd.costPrice) || 0,
            referenceDocId: newRecord.id,
            timestampAD: dateStrAD,
            timestampBS: newRecord.issuedDateBS,
          } as TransactionLog)
        );
      }
    }
    await logAuditEvent(req, 'DEVICE_EXCHANGE', 'CPE_MANAGEMENT', `Exchanged CPE Device for ${oldRecord.customerName}. Replaced SN ${oldRecord.deviceSerial} -> New SN ${newDeviceSerial}${exchProd && (exchAction === 'RESTOCK' || exchAction === 'DAMAGE') ? ` — old unit ${exchAction === 'RESTOCK' ? 'restocked to branch inventory' : 'quarantined as damaged stock'}` : ''}`, oldRecord.branchId);
    res.status(201).json({ oldRecord, newRecord, message: 'Customer device successfully exchanged and inventory synchronized.' });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    // A refused exchange is a normal outcome for the operator, not a crash:
    // only log real failures, so an expected 400 does not page anyone.
    if (status >= 500) console.error('Error exchanging customer device:', err);
    // ...but it is an EVENT worth recording: the actor, the unit, the register's
    // real state and the reason. The 4xx path is where a repeated claim on one
    // serial shows up (the client pre-flights the obvious cases and reports
    // those separately).
    if ([400, 409, 422].includes(status) && refusalSerial) {
      await logExchangeRefusal(req, refusalSerial, err?.message || '', refusalBranchId);
    }
    // Roll the mirrors back when PG refused after they were written, so a
    // refused exchange never leaves a replacement row the database rejected.
    if (getPgConnected()) {
      if (mirrorOld && mirrorStatusBefore) {
        mirrorOld.status = mirrorStatusBefore.status;
        mirrorOld.notes = mirrorStatusBefore.notes;
      }
      // Remove ONLY this request's replacement row: restoring a whole-array
      // snapshot would also wipe a concurrent exchange that committed while
      // this one was being refused. Null when the refusal happened before the
      // mirror write (the common case).
      if (mirroredNewRecordId) {
        const rejectedId = mirroredNewRecordId;
        setCustomerDeviceRecords(customerDeviceRecords.filter((r) => r.id !== rejectedId));
      }
    }
    res.status(status).json({ message: status === 500 ? `Database error: ${err.message}` : err.message });
  }

}

/**
 * The register's rows with the "in use" lines: which customer, which POP
 * location and what remarks the deployment carried. One extra query per page,
 * never per row; a page whose serials carry no deployment is unchanged.
 */
function withSerialUsage(rows: any[]): Promise<any[]> {
  return attachSerialUsage(rows, (sql, params) => pgPool.query(sql, params));
}

import { attachSerialUsage } from '../services/serialLogUsage.service';

/** Forwarded from inventory.routes.ts (get_serialLog). */
export async function get_serialLog(req: any, res: Response): Promise<any> {
try {
    const { branchId, status, query, dateFromAD, dateToAD, page, pageSize, all, cursor, limit } = req.query;
    const wantsCursor = cursor !== undefined || limit !== undefined;
    if (wantsCursor && !requireLargeTableScope(res, {
      branchId, dateFrom: dateFromAD, dateTo: dateToAD, report: true,
      table: 'serial_log', cursor, limit,
    })) return;
    const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'serial_log', 2);
    if (cursor !== undefined && !parsedCursor) {
      return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The serial-log cursor is invalid. Reload the list and retry.' });
    }
    const user = (req as any).user;
    // Branch scoping: non-global users may only read their own branches.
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
    const opts = { branchScope, globalBranchId, status, query, dateFromAD, dateToAD };
    // Paged mode: ?page=N (with optional pageSize) returns an envelope with
    // the page slice, the filtered total, and per-status counts for the KPI
    // cards. ?all=1 returns every filtered row (CSV export). No page param
    // keeps the legacy full-array shape for existing callers.
    const wantsPaged = page !== undefined || pageSize !== undefined || all === '1' || wantsCursor;
    if (wantsPaged) {
      if (wantsCursor && all !== '1') {
        const size = keysetLimit(limit, 50, 500);
        const q = buildSerialLogKeysetQuery(
          opts,
          parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
          size
        );
        const r = await pgPool.query(q.sql, q.params);
        const hasMore = r.rows.length > size;
        const items = hasMore ? r.rows.slice(0, size) : r.rows;
        const statusQ = buildSerialLogStatusCountQuery(opts);
        const statusR = await pgPool.query(statusQ.sql, statusQ.params);
        const statusCounts: Record<string, number> = {};
        for (const row of statusR.rows) statusCounts[String(row.status)] = Number(row.count);
        const last = items[items.length - 1];
        const nextCursor = hasMore && last
          ? encodeKeysetCursor(
              'serial_log',
              [cursorTimestamp(last.createdAt), String(last.id)],
              keysetRowsSoFar(cursor, 'serial_log') + items.length
            )
          : null;
        return res.json(
          keysetEnvelope(await withSerialUsage(items), nextCursor, hasMore, { statusCounts })
        );
      }
      const size = Math.max(1, Math.min(500, Number(pageSize) || 50));
      const n = Math.max(1, Math.min(Math.max(1, Math.floor(10000 / size)), Number(page) || 1));
      const countR = await pgPool.query(buildSerialLogCountQuery(opts).sql, buildSerialLogCountQuery(opts).params);
      const totalItems = Number(countR.rows[0]?.count || 0);
      const statusQ = buildSerialLogStatusCountQuery(opts);
      const statusR = await pgPool.query(statusQ.sql, statusQ.params);
      const statusCounts: Record<string, number> = {};
      for (const row of statusR.rows) statusCounts[String(row.status)] = Number(row.count);
      const listQ = buildSerialLogQuery(opts, all === '1' ? undefined : { page: n, pageSize: size });
      const r = await pgPool.query(listQ.sql, listQ.params);
      return res.json({
        data: await withSerialUsage(r.rows),
        page: all === '1' ? 1 : n,
        pageSize: all === '1' ? totalItems : size,
        totalItems,
        statusCounts,
      });
    }
    const { sql, params } = buildSerialLogQuery(opts);
    const r = await pgPool.query(sql, params);
    res.json(await withSerialUsage(r.rows));
  } catch (err) {
    console.error('Error fetching serial log:', err);
    res.status(500).json({ message: 'Database error' });
  }

}

/**
 * Serial Log Register — the register's own period read.
 *
 *   GET /api/serial-log/register
 *
 * The serial register is a PERIOD read, so its window is resolved here, before
 * any SQL runs: a BS month, quarter or fiscal year arrives as its one canonical
 * selector and is translated to its AD bounds by the shared rule, a typed AD
 * range resolves to itself, and a request that names no period is the coded 400
 * `EMPTY_WINDOW` instead of an unbounded list
 * (docs/dual-date-reporting-plan.md §8).
 *
 * It reads the SAME `serial_log` rows and the SAME filter fragment as
 * `/api/serial-log`, and its rows, its per-status counts (the KPI totals) and its
 * `all=1` CSV walk all use those two days. It lives on its own path because the
 * serial cache, the sellable-unit lookup and the customer form still call
 * `/api/serial-log` without a period (a lookup, a badge count), and that list
 * must stay available.
 */
export async function get_serialLogRegister(req: any, res: Response): Promise<any> {
  const query = req.query || {};
  const hasPeriod = ['from', 'to', 'bsMonth', 'bsQuarter', 'bsFiscalYear'].some(
    (key) => typeof query[key] === 'string' && String(query[key]).trim() !== ''
  );
  if (!hasPeriod) {
    throw new ApiError(400, 'A period is required: from/to, bsMonth, bsQuarter or bsFiscalYear.', {
      code: 'EMPTY_WINDOW',
    });
  }

  const { branchId, status, query: search, all, cursor, limit } = query;
  const user = (req as any).user;
  let branchScope: string[] | undefined;
  let globalBranchId: unknown;
  let noBranches = false;
  // Branch scoping: non-global users may only read their own branches.
  if (user && user.role !== 'SUPER_ADMIN' && user.role !== 'HEAD_OFFICE_ADMIN') {
    const allowed = new Set<string>([user.branchId || '', ...(user.allowedBranchIds || [])].filter(Boolean));
    const requestedBranchId = typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : undefined;
    if (requestedBranchId && !allowed.has(requestedBranchId)) {
      throw new ApiError(403, 'Forbidden: this account is not authorized for the requested branch.');
    }
    branchScope = requestedBranchId ? [requestedBranchId] : [...allowed];
    noBranches = allowed.size === 0;
  } else {
    globalBranchId = branchId;
  }

  const window = await resolveStatementWindow(pgPool, query, 'TRIAL_BALANCE', {
    branchId: typeof branchId === 'string' && branchId !== 'ALL' && branchId.trim() !== '' ? branchId : null,
    empty: noBranches,
  });
  const windowPayload = reportingWindowPayload(window.periodWindow);

  // A scoped account with no branch reads nothing, but its payload still names
  // the window it was asked for.
  if (noBranches) {
    return res.json(keysetEnvelope([], null, false, { statusCounts: {}, window: windowPayload }));
  }

  const opts: SerialLogQueryOptions = {
    branchScope,
    globalBranchId,
    status,
    query: search,
    dateFromAD: window.from as string,
    dateToAD: window.to,
  };

  const countsByStatus = async () => {
    const statusQ = buildSerialLogStatusCountQuery(opts);
    const statusR = await pgPool.query(statusQ.sql, statusQ.params);
    const counts: Record<string, number> = {};
    for (const row of statusR.rows) counts[String(row.status)] = Number(row.count);
    return counts;
  };

  // CSV export (?all=1): every filtered row in the SAME window, no paging.
  if (all === '1' || all === 'true') {
    const [counts, listQ] = await Promise.all([countsByStatus(), Promise.resolve(buildSerialLogQuery(opts))]);
    const r = await pgPool.query(listQ.sql, listQ.params);
    return res.json({ data: await withSerialUsage(r.rows), statusCounts: counts, window: windowPayload });
  }

  const wantsCursor = cursor !== undefined || limit !== undefined;
  if (wantsCursor && !requireLargeTableScope(res, {
    branchId, dateFrom: window.from, dateTo: window.to, report: true,
    table: 'serial_log', cursor, limit,
  })) return;

  const parsedCursor = cursor === undefined ? undefined : decodeKeysetCursor(cursor, 'serial_log', 2);
  if (cursor !== undefined && !parsedCursor) {
    throw new ApiError(400, 'The serial-log cursor is invalid. Reload the list and retry.', {
      code: 'INVALID_CURSOR',
    });
  }

  const size = keysetLimit(limit, 20, 500);
  const [statusCounts, listQ] = await Promise.all([
    countsByStatus(),
    Promise.resolve(
      buildSerialLogKeysetQuery(
        opts,
        parsedCursor ? [String(parsedCursor[0]), String(parsedCursor[1])] : undefined,
        size
      )
    ),
  ]);
  const r = await pgPool.query(listQ.sql, listQ.params);
  const hasMore = r.rows.length > size;
  const items = hasMore ? r.rows.slice(0, size) : r.rows;
  const last = items[items.length - 1];
  const nextCursor = hasMore && last
    ? encodeKeysetCursor(
        'serial_log',
        [cursorTimestamp(last.createdAt), String(last.id)],
        keysetRowsSoFar(cursor, 'serial_log') + items.length
      )
    : null;
  return res.json(
    keysetEnvelope(await withSerialUsage(items), nextCursor, hasMore, { statusCounts, window: windowPayload })
  );
}

/** Forwarded from inventory.routes.ts (post_serialLog). */
