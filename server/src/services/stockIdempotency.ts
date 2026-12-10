/**
 * Optional idempotency for stock-mutating POSTs (finding 8).
 *
 * A client that retries a dispatch after a timeout used to move stock twice:
 * the first attempt committed, its response was lost, and the retry ran the
 * whole path again. The `idempotency_keys` table already stores one response per
 * (scope, key); this module is the thin adapter the stock endpoints use, so the
 * table is not re-implemented per controller.
 *
 * The header is OPTIONAL. A caller that sends no `Idempotency-Key` keeps the
 * legacy behaviour — every existing client, script and test is unchanged — and
 * that includes a repeated POST moving stock again, exactly as before.
 *
 * Scope naming keeps surfaces apart: `shipments.dispatch`, `stock.operations`.
 * A key reused with a different body is a 409 from `replayIfSeen`, not a replay.
 */
import { rememberResponse, replayIfSeen } from './integration.service';

export const IDEMPOTENCY_HEADER = 'idempotency-key';

/** Longest key the table's column accepts; longer keys are refused, not cut. */
export const IDEMPOTENCY_KEY_MAX = 200;

/** The request's key, trimmed, or null when the header is absent or empty. */
export function idempotencyKeyOf(req: any): string | null {
  const header = req?.headers?.[IDEMPOTENCY_HEADER];
  const raw = Array.isArray(header) ? header[0] : header;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed ? trimmed : null;
}

/**
 * The request fingerprint a key is bound to. The body alone is not enough for
 * a route with a path parameter (a receive carries the shipment id there).
 */
export function idempotencyPayload(req: any): unknown {
  return { params: req?.params || {}, body: req?.body ?? null };
}

/**
 * The fingerprint as it was when the request arrived.
 *
 * The handlers stamp values onto `req.body` while they run (a line's
 * `unitCost`, a serial's status), so a fingerprint taken at the end of a
 * successful POST no longer equals the one its retry sends — the retry was
 * refused as "a different request body". Freeze the shape up front and use the
 * same snapshot for the replay check and the remember call.
 */
export function idempotencySnapshot(req: any): unknown {
  return JSON.parse(JSON.stringify(idempotencyPayload(req)));
}

export interface IdempotentReplay {
  /** The body the first attempt returned, when this key was already used. */
  body: any;
}

/**
 * Answers a retry from the recorded first response.
 *
 * `null` means "this is the first attempt with this key (or no key was sent)".
 * A key already used for a DIFFERENT body throws the 409 `replayIfSeen` builds,
 * so a mistaken reuse is reported instead of silently answering with another
 * request's shipment.
 */
export async function replayStockRequest(
  scope: string,
  snapshot: unknown,
  key: string | null
): Promise<IdempotentReplay | null> {
  if (!key) return null;
  const prior = await replayIfSeen(scope, key, snapshot);
  return prior.replayed ? { body: prior.body } : null;
}

/**
 * Records the response a later retry receives. Best effort: the write already
 * committed, so a failure here must not turn a successful dispatch into a 500 —
 * the caller logs it and the retry behaves as it did before this feature.
 */
export async function rememberStockResponse(
  scope: string,
  snapshot: unknown,
  key: string | null,
  status: number,
  body: unknown
): Promise<void> {
  if (!key) return;
  try {
    await rememberResponse(scope, key, snapshot, status, body);
  } catch (err: any) {
    console.error('Could not record the idempotency response:', err?.message || err);
  }
}
