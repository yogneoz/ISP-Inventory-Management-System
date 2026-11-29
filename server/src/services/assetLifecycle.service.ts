/**
 * Asset lifecycle events (Phase 4).
 *
 * The one rule this module exists to enforce: a field action stages an intent,
 * and only an approver's apply changes a register. Mobile install/swap/return
 * call `stageAssetLifecycleEvent` and stop; nothing here is reachable from the
 * phone except staging.
 *
 * Approver split (owner ruling 2026-11-29):
 *   - LIFECYCLE events may be applied by the store or finance grant;
 *   - CAPITALIZATION events need the finance grant, because applying one posts
 *     the acquisition journal.
 *
 * Warranty rulings encoded here:
 *   - a return to shelf keeps the unit's SELLER coverage (warranty follows the
 *     serial, not the customer site);
 *   - a swap keeps each unit's VENDOR coverage on its own serial and gives the
 *     replacement the customer's original installation window, so a defective
 *     unit does not reset or shorten what the customer was promised.
 */
import { pgPool } from '../app';
import { withTransaction } from '../db/transactions';
import { ApiError } from '../errors/ApiError';
import {
  ASSET_BY_SERIAL_SQL,
  ASSET_CLEAR_ASSIGNMENT_SQL,
  ASSET_CUSTODY_BY_ID_SQL,
  ASSET_CUSTODY_TIMELINE_SQL,
  ASSET_LIFECYCLE_BY_ID_SQL,
  ASSET_LIFECYCLE_BY_KEY_SQL,
  ASSET_LIFECYCLE_INSERT_SQL,
  ASSET_LIFECYCLE_LOCK_SQL,
  ASSET_LIFECYCLE_MARK_APPLIED_SQL,
  ASSET_LIFECYCLE_MARK_REJECTED_SQL,
  ASSET_LIFECYCLE_QUEUE_COUNT_SQL,
  ASSET_LIFECYCLE_QUEUE_COUNTS_SQL,
  ASSET_LIFECYCLE_QUEUE_SQL,
  ASSET_LIFECYCLE_RECORD_ERROR_SQL,
  ASSET_SERIAL_ADVISORY_LOCK_SQL,
  SELLER_COVERAGE_WINDOW_SQL,
  SERIAL_CUSTODY_BY_SERIAL_SQL,
  SERIAL_CUSTODY_LOCK_SQL,
  SERIAL_SET_CUSTOMER_SQL,
  SERIAL_SET_STOCK_SQL,
  SERIAL_SET_VENDOR_WARRANTY_SQL,
  VENDOR_WARRANTY_EXPIRY_SQL,
} from '../models/assetLifecycle.repo';
import { FIXED_ASSET_HELD_BY_SERIAL_SQL } from '../models/inventory.repo';
import { resolveBsDateForLedgerSync } from '../utils/bsDate';
import { CustodyInstallRefusal, installHeldAssetAtCustomer } from './custodyInstall.service';

export type AssetLifecycleEventType =
  | 'CAPITALIZE'
  | 'INSTALL'
  | 'SWAP_OUT'
  | 'SWAP_IN'
  | 'RETURN'
  | 'TRANSFER'
  | 'WRITE_OFF'
  | 'REINSTALL';

export type AssetLifecycleReviewKind = 'CAPITALIZATION' | 'LIFECYCLE';
export type AssetLifecycleSource = 'MOBILE' | 'WEB' | 'SYSTEM';

export interface StageAssetLifecycleInput {
  eventType: AssetLifecycleEventType;
  reviewKind?: AssetLifecycleReviewKind;
  assetId?: string | null;
  deviceSerial?: string | null;
  productId?: string | null;
  branchId: string;
  workOrderId?: string | null;
  customerId?: string | null;
  technicianId?: string | null;
  fromLocationKind?: string | null;
  fromLocationId?: string | null;
  toLocationKind?: string | null;
  toLocationId?: string | null;
  occurredOnAD: string;
  quantity?: number;
  unitCost?: number | null;
  priorEventId?: string | null;
  originalInstallDateAD?: string | null;
  warrantyEndDateAD?: string | null;
  source: AssetLifecycleSource;
  sourceRef: string;
  idempotencyKey: string;
  requestedBy: string;
}

export interface StagedAssetLifecycleEvent {
  event: any;
  /** False when this key was already staged (an offline replay). */
  created: boolean;
}

/**
 * Stage one intent. Idempotent on `idempotency_key`: a retried completion
 * returns the row it already wrote and creates nothing.
 */
export async function stageAssetLifecycleEvent(
  client: any,
  input: StageAssetLifecycleInput
): Promise<StagedAssetLifecycleEvent> {
  const dateAD = String(input.occurredOnAD || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateAD)) {
    throw new ApiError(400, 'A lifecycle event needs its AD date.');
  }
  const dateBS = resolveBsDateForLedgerSync(dateAD);
  const originalInstallDateBS = input.originalInstallDateAD
    ? resolveBsDateForLedgerSync(String(input.originalInstallDateAD).slice(0, 10))
    : null;
  const warrantyEndDateBS = input.warrantyEndDateAD
    ? resolveBsDateForLedgerSync(String(input.warrantyEndDateAD).slice(0, 10))
    : null;
  const inserted = (
    await client.query(ASSET_LIFECYCLE_INSERT_SQL, [
      input.eventType,
      input.reviewKind || 'LIFECYCLE',
      input.assetId || null,
      input.deviceSerial ? String(input.deviceSerial).trim() : null,
      input.productId || null,
      input.branchId,
      input.workOrderId || null,
      input.customerId || null,
      input.technicianId || null,
      input.fromLocationKind || null,
      input.fromLocationId || null,
      input.toLocationKind || null,
      input.toLocationId || null,
      dateAD,
      dateBS,
      Math.max(1, Math.trunc(Number(input.quantity) || 1)),
      input.unitCost ?? null,
      input.priorEventId || null,
      input.originalInstallDateAD || null,
      originalInstallDateBS,
      input.warrantyEndDateAD || null,
      warrantyEndDateBS,
      input.source,
      input.sourceRef,
      input.idempotencyKey,
      input.requestedBy,
    ])
  ).rows[0];
  if (inserted) return { event: inserted, created: true };
  const existing = (await client.query(ASSET_LIFECYCLE_BY_KEY_SQL, [input.idempotencyKey])).rows[0];
  if (!existing) throw new ApiError(409, 'The lifecycle event could not be staged.');
  return { event: existing, created: false };
}

export interface MobileStageInput {
  client: any;
  employee: any;
  order: any;
  dateAD: string;
  /** Serials the phone names as the CPE it installed. */
  installSerials: readonly string[];
  /** Serials the customer handed back on this visit. */
  returnedSerials?: readonly string[];
  /** Pairs the visit swapped: the unit leaving and the unit taking its place. */
  swaps?: ReadonlyArray<{ out: string; in: string }>;
  actor: string;
}

export interface MobileStageResult {
  installs: any[];
  returns: any[];
  swaps: any[];
  staged: any[];
}

/**
 * Stage everything a phone's completion asks for. This function performs no
 * register write: it reads the units to resolve ids/warranty windows and writes
 * `asset_lifecycle_events` rows only.
 */
export async function stageMobileLifecycleEvents(
  input: MobileStageInput
): Promise<MobileStageResult> {
  const { client, employee, order } = input;
  const branchId = String(order.branch_id || employee.branch_id || '');
  const customerId = order.customer_id ? String(order.customer_id) : null;
  const technicianId = String(employee.id);
  const base = {
    branchId,
    workOrderId: String(order.id),
    customerId,
    technicianId,
    occurredOnAD: input.dateAD,
    source: 'MOBILE' as const,
    sourceRef: `WORK_ORDER:${order.id}`,
    requestedBy: input.actor,
  };

  const installs: any[] = [];
  const returns: any[] = [];
  const swaps: any[] = [];

  for (const raw of input.installSerials) {
    const serial = String(raw || '').trim();
    if (!serial) continue;
    const held = (
      await client.query(FIXED_ASSET_HELD_BY_SERIAL_SQL, [serial, technicianId])
    ).rows[0];
    if (!held) continue;
    const staged = await stageAssetLifecycleEvent(client, {
      ...base,
      eventType: 'INSTALL',
      assetId: String(held.id),
      deviceSerial: serial,
      productId: held.product_id ? String(held.product_id) : null,
      fromLocationKind: 'EMPLOYEE',
      fromLocationId: technicianId,
      toLocationKind: 'CUSTOMER',
      toLocationId: customerId,
      idempotencyKey: `MOBILE_WO:${order.id}:INSTALL:${serial}`,
    });
    installs.push(staged.event);
  }

  for (const raw of input.returnedSerials || []) {
    const serial = String(raw || '').trim();
    if (!serial) continue;
    const asset = (await client.query(ASSET_BY_SERIAL_SQL, [serial])).rows[0];
    const staged = await stageAssetLifecycleEvent(client, {
      ...base,
      eventType: 'RETURN',
      assetId: asset ? String(asset.id) : null,
      deviceSerial: serial,
      productId: null,
      fromLocationKind: 'CUSTOMER',
      fromLocationId: customerId,
      toLocationKind: 'BRANCH',
      toLocationId: branchId,
      idempotencyKey: `MOBILE_WO:${order.id}:RETURN:${serial}`,
    });
    returns.push(staged.event);
  }

  for (const pair of input.swaps || []) {
    const outSerial = String(pair?.out || '').trim();
    const inSerial = String(pair?.in || '').trim();
    if (!outSerial || !inSerial) continue;
    // The customer's original window follows the replacement. Read at staging
    // so a later reissue cannot move the promise the customer already had.
    const window = (
      await client.query(SELLER_COVERAGE_WINDOW_SQL, [outSerial])
    ).rows[0];
    const outAsset = (await client.query(ASSET_BY_SERIAL_SQL, [outSerial])).rows[0];
    const outEvent = (
      await stageAssetLifecycleEvent(client, {
        ...base,
        eventType: 'SWAP_OUT',
        assetId: outAsset ? String(outAsset.id) : null,
        deviceSerial: outSerial,
        productId: null,
        fromLocationKind: 'CUSTOMER',
        fromLocationId: customerId,
        toLocationKind: 'BRANCH',
        toLocationId: branchId,
        idempotencyKey: `MOBILE_WO:${order.id}:SWAP_OUT:${outSerial}`,
      })
    ).event;
    const held = (
      await client.query(FIXED_ASSET_HELD_BY_SERIAL_SQL, [inSerial, technicianId])
    ).rows[0];
    const inEvent = (
      await stageAssetLifecycleEvent(client, {
        ...base,
        eventType: 'SWAP_IN',
        assetId: held ? String(held.id) : null,
        deviceSerial: inSerial,
        productId: held?.product_id ? String(held.product_id) : null,
        fromLocationKind: 'EMPLOYEE',
        fromLocationId: technicianId,
        toLocationKind: 'CUSTOMER',
        toLocationId: customerId,
        priorEventId: outEvent.id,
        originalInstallDateAD: window?.start_date_ad || null,
        warrantyEndDateAD: window?.end_date_ad || null,
        idempotencyKey: `MOBILE_WO:${order.id}:SWAP_IN:${inSerial}`,
      })
    ).event;
    swaps.push(outEvent, inEvent);
  }

  return { installs, returns, swaps, staged: [...installs, ...returns, ...swaps] };
}

async function vendorExpiry(client: any, serial: string): Promise<string | null> {
  const row = (await client.query(VENDOR_WARRANTY_EXPIRY_SQL, [serial])).rows[0];
  return row?.end_date_ad || null;
}

/**
 * INSTALL / SWAP_IN: the unit leaves the technician at the visit's customer.
 * SWAP_IN passes the preserved window, so the replacement starts on the
 * customer's original installation date and ends on the original expiry.
 */
async function applyInstall(
  client: any,
  event: any,
  actor: string,
  keepCustomerWindow: boolean
): Promise<void> {
  const serial = String(event.device_serial || '').trim();
  if (!serial) throw new ApiError(409, 'This event has no device serial to install.');
  let assetId = event.asset_id ? String(event.asset_id) : '';
  if (!assetId) {
    const asset = (await client.query(ASSET_BY_SERIAL_SQL, [serial])).rows[0];
    assetId = asset ? String(asset.id) : '';
  }
  if (!assetId) {
    throw new ApiError(409, `Serial ${serial} is not a fixed asset; nothing was installed.`);
  }
  if (!event.technician_id) {
    throw new ApiError(409, 'This event has no technician whose custody the unit leaves.');
  }
  if (!event.work_order_id) {
    throw new ApiError(409, 'This event has no work order to install against.');
  }

  const installed = await installHeldAssetAtCustomer({
    client,
    assetId,
    employeeId: String(event.technician_id),
    workOrderId: String(event.work_order_id),
    dateAD: String(event.occurred_on_ad),
    dateBS: String(event.occurred_on_bs),
    actor,
    ...(keepCustomerWindow
      ? {
          coverageStartDateAD: event.original_install_date_ad
            ? String(event.original_install_date_ad)
            : undefined,
          coverageEndDateAD: event.warranty_end_date_ad
            ? String(event.warranty_end_date_ad)
            : undefined,
        }
      : {}),
  });

  await client.query(SERIAL_SET_CUSTOMER_SQL, [
    serial,
    installed.customerId,
    installed.customerName,
    String(event.occurred_on_ad),
    String(event.occurred_on_bs),
    String(event.branch_id),
  ]);
  const expiry = await vendorExpiry(client, serial);
  if (expiry) {
    await client.query(SERIAL_SET_VENDOR_WARRANTY_SQL, [serial, expiry, String(event.branch_id)]);
  }
}

/**
 * SWAP_OUT / RETURN: the unit comes back to the branch shelf. Its SELLER
 * coverage is deliberately left current — warranty follows the serial, not the
 * customer site, and only damage/RMA or an explicit scrap ends it.
 */
async function applyReturnToStock(client: any, event: any): Promise<void> {
  const serial = String(event.device_serial || '').trim();
  if (!serial) throw new ApiError(409, 'This event has no device serial to return.');
  const custody = (await client.query(SERIAL_CUSTODY_LOCK_SQL, [serial])).rows[0];
  if (!custody) throw new ApiError(409, `Serial ${serial} is not in the serial register.`);
  if (String(custody.status) !== 'CUSTOMER_ASSIGNED') {
    throw new ApiError(
      409,
      `Serial ${serial} is ${custody.status}, not at a customer; nothing was returned.`
    );
  }
  await client.query(SERIAL_SET_STOCK_SQL, [serial, String(event.branch_id), String(event.branch_id)]);
  let assetId = event.asset_id ? String(event.asset_id) : '';
  if (!assetId) {
    const asset = (await client.query(ASSET_BY_SERIAL_SQL, [serial])).rows[0];
    assetId = asset ? String(asset.id) : '';
  }
  if (assetId) await client.query(ASSET_CLEAR_ASSIGNMENT_SQL, [assetId]);
}

/**
 * Apply one event. `canApproveCapitalization` is resolved by the controller from
 * the finance grant, never by the browser.
 */
export async function applyAssetLifecycleEvent(input: {
  eventId: string;
  actor: string;
  canReviewLifecycle: boolean;
  canApproveCapitalization: boolean;
  note?: string | null;
}): Promise<{ event: any; alreadyApplied: boolean }> {
  try {
    return await withTransaction(async (client) => {
      const event = (await client.query(ASSET_LIFECYCLE_LOCK_SQL, [input.eventId])).rows[0];
      if (!event) throw new ApiError(404, 'That review event was not found.');
      if (event.status === 'APPLIED') return { event, alreadyApplied: true };
      if (event.status !== 'PENDING_REVIEW') {
        throw new ApiError(409, `This event is ${event.status}; it cannot be applied.`);
      }
      if (event.review_kind === 'CAPITALIZATION' && !input.canApproveCapitalization) {
        throw new ApiError(
          403,
          'Capitalisation approvals need the finance grant; a store approver cannot post to the ledger.'
        );
      }
      // The mirror gate: widening the route to either grant means a finance-only
      // caller could otherwise reach this switch and move a unit.
      if (event.review_kind !== 'CAPITALIZATION' && !input.canReviewLifecycle) {
        throw new ApiError(
          403,
          'Custody events need the store review grant; a finance-only approver cannot move a unit.'
        );
      }

      const serial = String(event.device_serial || '');
      if (serial) await client.query(ASSET_SERIAL_ADVISORY_LOCK_SQL, [serial]);

      switch (String(event.event_type)) {
        case 'INSTALL':
          await applyInstall(client, event, input.actor, false);
          break;
        case 'SWAP_IN':
          await applyInstall(client, event, input.actor, true);
          break;
        case 'SWAP_OUT':
        case 'RETURN':
          await applyReturnToStock(client, event);
          break;
        default:
          throw new ApiError(
            409,
            `A ${event.event_type} event is not applied by the custody endpoint.`
          );
      }

      const applied = (
        await client.query(ASSET_LIFECYCLE_MARK_APPLIED_SQL, [
          input.eventId,
          input.actor,
          input.note || null,
        ])
      ).rows[0];
      return { event: applied, alreadyApplied: false };
    });
  } catch (error) {
    // A refusal must leave the event pending with its reason visible, so the
    // queue can be corrected instead of silently losing the attempt. That write
    // is its own transaction because the failed one rolled back.
    const message =
      error instanceof CustodyInstallRefusal || error instanceof ApiError
        ? String((error as Error).message).slice(0, 500)
        : 'The apply attempt failed.';
    try {
      await pgPool.query(ASSET_LIFECYCLE_RECORD_ERROR_SQL, [input.eventId, message]);
    } catch {
      // The original refusal is the answer; a bookkeeping miss must not mask it.
    }
    if (error instanceof CustodyInstallRefusal) {
      throw new ApiError(error.status, error.message, { code: error.code });
    }
    throw error;
  }
}

export async function rejectAssetLifecycleEvent(input: {
  eventId: string;
  actor: string;
  reason: string;
  canReviewLifecycle: boolean;
  canApproveCapitalization: boolean;
}): Promise<any> {
  const reason = String(input.reason || '').trim();
  if (reason.length < 5) {
    throw new ApiError(400, 'A rejection needs a reason of at least 5 characters.');
  }
  return withTransaction(async (client) => {
    const event = (await client.query(ASSET_LIFECYCLE_LOCK_SQL, [input.eventId])).rows[0];
    if (!event) throw new ApiError(404, 'That review event was not found.');
    if (event.status === 'REJECTED') return event;
    if (event.status !== 'PENDING_REVIEW') {
      throw new ApiError(409, `This event is ${event.status}; it cannot be rejected.`);
    }
    // Rejecting is a decision too: an assets-review-only approver must not be
    // able to discard a capitalisation request they cannot apply.
    if (event.review_kind === 'CAPITALIZATION' && !input.canApproveCapitalization) {
      throw new ApiError(
        403,
        'Capitalisation approvals need the finance grant; a store approver cannot reject one.'
      );
    }
    if (event.review_kind !== 'CAPITALIZATION' && !input.canReviewLifecycle) {
      throw new ApiError(
        403,
        'Custody events need the store review grant; a finance-only approver cannot reject one.'
      );
    }
    const rejected = (
      await client.query(ASSET_LIFECYCLE_MARK_REJECTED_SQL, [
        input.eventId,
        input.actor,
        reason,
      ])
    ).rows[0];
    return rejected;
  });
}

export async function listAssetLifecycleQueue(input: {
  status?: string | null;
  reviewKind?: string | null;
  eventType?: string | null;
  search?: string | null;
  branches: string[] | null;
  /** The review kinds this caller may action; the SQL filters on it. */
  allowedKinds: string[];
  page?: number;
  pageSize?: number;
}): Promise<{
  rows: any[];
  total: number;
  page: number;
  pageSize: number;
  counts: { lifecycle: number; capitalization: number; total: number };
}> {
  const page = Math.max(1, Math.trunc(Number(input.page) || 1));
  const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(input.pageSize) || 25)));
  const status = input.status ? String(input.status).toUpperCase() : null;
  const reviewKind = input.reviewKind ? String(input.reviewKind).toUpperCase() : null;
  const eventType = input.eventType ? String(input.eventType).toUpperCase() : null;
  const search = input.search ? String(input.search).trim() : null;
  // Never an empty array here: `= ANY('{}')` already matches nothing, but the
  // sentinel keeps the intent obvious and survives a caller passing [].
  const allowedKinds = input.allowedKinds.length > 0 ? input.allowedKinds : ['__none__'];
  const [rows, count, counts] = await Promise.all([
    pgPool.query(ASSET_LIFECYCLE_QUEUE_SQL, [
      status,
      reviewKind,
      input.branches,
      allowedKinds,
      eventType,
      search,
      pageSize,
      (page - 1) * pageSize,
    ]),
    pgPool.query(ASSET_LIFECYCLE_QUEUE_COUNT_SQL, [
      status,
      reviewKind,
      input.branches,
      allowedKinds,
      eventType,
      search,
    ]),
    // The badge: pending, branch-scoped, allowed-kind only — never the list's
    // current status/kind/search filters.
    pgPool.query(ASSET_LIFECYCLE_QUEUE_COUNTS_SQL, [input.branches, allowedKinds]),
  ]);
  const badge = counts.rows[0] || {};
  return {
    rows: rows.rows,
    total: Number(count.rows[0]?.total || 0),
    page,
    pageSize,
    counts: {
      lifecycle: Number(badge.lifecycle || 0),
      capitalization: Number(badge.capitalization || 0),
      total: Number(badge.total || 0),
    },
  };
}

export async function getAssetLifecycleEvent(id: string): Promise<any | null> {
  return (await pgPool.query(ASSET_LIFECYCLE_BY_ID_SQL, [id])).rows[0] || null;
}

export async function getAssetCustody(assetId: string): Promise<any | null> {
  const row = (await pgPool.query(ASSET_CUSTODY_BY_ID_SQL, [assetId])).rows[0];
  if (!row) return null;
  const timeline = (
    await pgPool.query(ASSET_CUSTODY_TIMELINE_SQL, [assetId, null])
  ).rows;
  return { ...row, timeline };
}

export async function getSerialCustody(serial: string): Promise<any | null> {
  const row = (await pgPool.query(SERIAL_CUSTODY_BY_SERIAL_SQL, [serial])).rows[0];
  if (!row) return null;
  const timeline = (
    await pgPool.query(ASSET_CUSTODY_TIMELINE_SQL, [null, serial])
  ).rows;
  return { ...row, timeline };
}
