/**
 * Asset lifecycle HTTP surface (Phase 4).
 *
 * Reads: the custody record for one asset or serial, and the Pending
 * Capitalization / Asset Review Queue. Writes: apply or reject one staged event.
 *
 * Scope and authority are server decisions: the branch scope comes from the
 * session (`allowedBranchScope`), and whether the caller may approve a
 * CAPITALIZATION event is resolved from the finance grant (`assets-capitalize-
 * approve`) — never from the request body.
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

function scopeOf(req: Request): string[] | null {
  const scope = allowedBranchScope(getUserFromReq(req as any));
  return scope ? [...scope] : null;
}

function assertEventBranch(req: Request, event: any): boolean {
  const scope = scopeOf(req);
  if (!scope) return true;
  return scope.includes(String(event.branch_id));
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
  const queue = await listAssetLifecycleQueue({
    status: req.query.status ? String(req.query.status) : 'PENDING_REVIEW',
    reviewKind: req.query.kind ? String(req.query.kind) : null,
    branches: scopeOf(req),
    page: Number(req.query.page) || 1,
    pageSize: Number(req.query.pageSize) || 25,
  });
  res.set('Cache-Control', 'private, no-store');
  return res.json(queue);
}

export async function get_assetReviewEvent(req: Request, res: Response): Promise<any> {
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  res.set('Cache-Control', 'private, no-store');
  return res.json(event);
}

export async function post_assetReviewApply(req: Request, res: Response): Promise<any> {
  const user = getUserFromReq(req as any);
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  const canApproveCapitalization = effectivePermission(
    user,
    'assets-capitalize-approve',
    permissionMatrix,
    userPermissionOverrides,
    userPermissionSetGrants
  );
  const actor = String(user.email || user.name || user.id || 'unknown');
  const outcome = await applyAssetLifecycleEvent({
    eventId: String(req.params.id),
    actor,
    canApproveCapitalization,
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
  const event = await getAssetLifecycleEvent(String(req.params.id));
  if (!event) return res.status(404).json({ message: 'That review event was not found.' });
  if (!assertEventBranch(req, event)) {
    return res.status(403).json({ message: 'Forbidden: this event belongs to another branch.' });
  }
  const actor = String(user.email || user.name || user.id || 'unknown');
  const rejected = await rejectAssetLifecycleEvent({
    eventId: String(req.params.id),
    actor,
    reason: String(req.body?.reason || ''),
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
