/**
 * Asset lifecycle HTTP surface (Phase 4).
 *
 * Reads: the custody record for one asset or serial, and the Pending
 * Capitalization / Asset Review Queue. Writes: apply or reject one staged event.
 *
 * Authority is resolved per request, never from the body:
 *   - `assets-review` actions custody events (INSTALL, SWAP_OUT, SWAP_IN,
 *     RETURN) and nothing else;
 *   - `assets-capitalize-approve` actions CAPITALIZATION events and nothing
 *     else. A CAPITALIZATION apply still answers 409 because the ledger path is
 *     not wired in Phase 4 — the grant gate is checked first, so a store
 *     approver gets 403 and never a misleading 409.
 *
 * The queue is filtered by those allowed kinds in SQL, so a caller's list, its
 * total and its badge count only ever contain work it can actually decide.
 */
import type { Request, Response } from 'express';
import { getUserFromReq } from '../middleware/auth';
import { effectivePermission } from '../services/permissionOverrides.service';
import { allowedBranchScope } from '../middleware/branchScope';
import { permissionMatrix, userPermissionOverrides, userPermissionSetGrants } from '../app';
import { logAuditEvent } from '../services/audit.service';
import {
  applyAssetLifecycleEvent,
  getAssetCustody,
  getAssetLifecycleEvent,
  getSerialCustody,
  listAssetLifecycleQueue,
  rejectAssetLifecycleEvent,
} from '../services/assetLifecycle.service';

const LIFECYCLE_KIND = 'LIFECYCLE';
const CAPITALIZATION_KIND = 'CAPITALIZATION';

function scopeOf(req: Request): string[] | null {
  const scope = allowedBranchScope(getUserFromReq(req as any));
  return scope ? [...scope] : null;
}

function assertEventBranch(req: Request, event: any): boolean {
  const scope = scopeOf(req);
  if (!scope) return true;
  return scope.includes(String(event.branch_id));
}

interface ReviewAuthority {
  canReviewLifecycle: boolean;
  canApproveCapitalization: boolean;
  allowedKinds: string[];
}

/** The server's answer for this session; an empty list can act on nothing. */
function reviewAuthorityOf(req: Request): ReviewAuthority {
  const user = getUserFromReq(req as any);
  const canReviewLifecycle = effectivePermission(
    user,
    'assets-review',
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
  const canApproveCapitalization = effectivePermission(
    user,
    'assets-capitalize-approve',
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
  const allowedKinds: string[] = [];
  if (canReviewLifecycle) allowedKinds.push(LIFECYCLE_KIND);
  if (canApproveCapitalization) allowedKinds.push(CAPITALIZATION_KIND);
  return { canReviewLifecycle, canApproveCapitalization, allowedKinds };
}

function mayActOnKind(authority: ReviewAuthority, reviewKind: string): boolean {
  return reviewKind === CAPITALIZATION_KIND
    ? authority.canApproveCapitalization
    : authority.canReviewLifecycle;
}

function kindRefusal(reviewKind: string): string {
  return reviewKind === CAPITALIZATION_KIND
    ? 'Forbidden: capitalisation events need the finance capitalisation grant.'
    : 'Forbidden: custody events need the store asset-review grant.';
}

export async function get_assetCustody(req: Request, res: Response): Promise<any> {
  const custody = await getAssetCustody(String(req.params.assetId));
  if (!custody) return res.status(404).json({ message: 'That fixed asset was not found.' });
  const scope = scopeOf(req);
  if (scope && !scope.includes(String(custody.branch_id))) {
    return res.status(403).json({ message: 'Forbidden: this asset belongs to another branch.' });
  }
  res.set('Cache-Control', 'private, no-store');
  return res.json(custody);
}

export async function get_serialCustody(req: Request, res: Response): Promise<any> {
  const custody = await getSerialCustody(String(req.params.serial));
  if (!custody) return res.status(404).json({ message: 'That serial is not in the register.' });
  const scope = scopeOf(req);
  if (scope && !scope.includes(String(custody.branch_id))) {
    return res.status(403).json({ message: 'Forbidden: this unit belongs to another branch.' });
  }
  res.set('Cache-Control', 'private, no-store');
  return res.json(custody);
}

export async function get_assetReviewQueue(req: Request, res: Response): Promise<any> {
  const authority = reviewAuthorityOf(req);
  if (authority.allowedKinds.length === 0) {
    return res.status(403).json({
      message: 'Forbidden: the asset review queue needs assets-review or assets-capitalize-approve.',
    });
  }

  const scope = scopeOf(req);
  let branches = scope;
  const requestedBranch = req.query.branchId ? String(req.query.branchId) : '';
  if (requestedBranch && requestedBranch !== 'ALL') {
    // A branch outside the session scope is a refusal, not a silent widening
    // or a silent narrowing: the caller learns the filter was rejected.
    if (scope && !scope.includes(requestedBranch)) {
      return res.status(403).json({ message: 'Forbidden: that branch is outside your scope.' });
    }
    branches = [requestedBranch];
  }

  const queue = await listAssetLifecycleQueue({
    status: req.query.status ? String(req.query.status) : 'PENDING_REVIEW',
    reviewKind: req.query.kind ? String(req.query.kind) : null,
    eventType: req.query.eventType ? String(req.query.eventType) : null,
    search: req.query.search ? String(req.query.search).slice(0, 100) : null,
    branches,
    allowedKinds: authority.allowedKinds,
    page: Number(req.query.page) || 1,
    pageSize: Number(req.query.pageSize) || 25,
  });
  res.set('Cache-Control', 'private, no-store');
  return res.json(queue);
}

export async function get_assetReviewEvent(req: Request, res: Response): Promise<any> {
  const authority = reviewAuthorityOf(req);
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  if (!mayActOnKind(authority, String(event.review_kind))) {
    return res.status(403).json({ message: kindRefusal(String(event.review_kind)) });
  }
  res.set('Cache-Control', 'private, no-store');
  return res.json(event);
}

export async function post_assetReviewApply(req: Request, res: Response): Promise<any> {
  const user = getUserFromReq(req as any);
  const authority = reviewAuthorityOf(req);
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  if (!mayActOnKind(authority, String(event.review_kind))) {
    return res.status(403).json({ message: kindRefusal(String(event.review_kind)) });
  }
  const actor = String(user.email || user.name || user.id || 'unknown');
  const outcome = await applyAssetLifecycleEvent({
    eventId: String(req.params.id),
    actor,
    canReviewLifecycle: authority.canReviewLifecycle,
    canApproveCapitalization: authority.canApproveCapitalization,
    note: req.body?.note ? String(req.body.note).slice(0, 500) : null,
  });
  if (!outcome.alreadyApplied) {
    await logAuditEvent(
      req as any,
      'ASSET_LIFECYCLE_APPLY',
      'FIXED_ASSETS',
      `Applied ${event.event_type} for ${event.device_serial || event.asset_id} (${event.review_kind})`,
      String(event.branch_id)
    );
  }
  res.set('Cache-Control', 'private, no-store');
  return res.json({ ...outcome.event, alreadyApplied: outcome.alreadyApplied });
}

export async function post_assetReviewReject(req: Request, res: Response): Promise<any> {
  const user = getUserFromReq(req as any);
  const authority = reviewAuthorityOf(req);
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  // The same kind gate as apply: an assets-review-only approver must not be
  // able to discard a capitalisation request they cannot decide.
  if (!mayActOnKind(authority, String(event.review_kind))) {
    return res.status(403).json({ message: kindRefusal(String(event.review_kind)) });
  }
  const actor = String(user.email || user.name || user.id || 'unknown');
  const rejected = await rejectAssetLifecycleEvent({
    eventId: String(req.params.id),
    actor,
    reason: String(req.body?.reason || ''),
    canReviewLifecycle: authority.canReviewLifecycle,
    canApproveCapitalization: authority.canApproveCapitalization,
  });
  await logAuditEvent(
    req as any,
    'ASSET_LIFECYCLE_REJECT',
    'FIXED_ASSETS',
    `Rejected ${event.event_type} for ${event.device_serial || event.asset_id}: ${String(
      req.body?.reason || ''
    ).slice(0, 200)}`,
    String(event.branch_id)
  );
  res.set('Cache-Control', 'private, no-store');
  return res.json(rejected);
}
