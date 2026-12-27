/**
 * Offline capture queue for the Expo client (2026-12-24).
 *
 * A failed save is the one loss a technician cannot recover without a second
 * visit. This module is the pure queue used by the screens: it keeps the exact
 * payload and idempotency key, flushes through the documented
 * `POST /api/v1/sync/push` batch (at most 50), and decides per result what to
 * do. It has no React Native imports so the tests can run it under Node.
 */
export type OfflineActionKind = 'PUNCH' | 'CLAIM' | 'WORK_ORDER_COMPLETE';

export interface QueuedAction {
  clientId: string;
  kind: OfflineActionKind;
  idempotencyKey: string;
  payload: Record<string, any>;
  createdAt: string;
  attempts: number;
  lastError?: string;
}

export interface QueueStorage {
  load(): Promise<QueuedAction[]>;
  save(actions: QueuedAction[]): Promise<void>;
}

export interface SyncPushItemResult {
  clientId: string;
  kind: string;
  status: 'ACCEPTED' | 'FLAGGED' | 'HELD' | 'REJECTED';
  code?: string | null;
  message?: string | null;
  retryable?: boolean;
  result?: any;
}

export interface SyncPushResponse {
  receivedCount?: number;
  acceptedCount?: number;
  flaggedCount?: number;
  heldCount?: number;
  rejectedCount?: number;
  results?: SyncPushItemResult[];
  serverTimestampEpochMs?: number;
}

export interface FlushSummary {
  accepted: number;
  flagged: number;
  held: number;
  rejected: number;
  kept: number;
  error: string | null;
}

export const MAX_PUSH_BATCH = 50;

let clientCounter = 0;

export function nextClientId(prefix = 'q'): string {
  clientCounter += 1;
  return `${prefix}-${Date.now()}-${clientCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A network drop, a timeout or a 5xx is worth retrying. A 4xx refusal is not. */
export function isRetryableError(err: unknown): boolean {
  const status = Number((err as any)?.status);
  const code = String((err as any)?.code || '').toUpperCase();
  if (code === 'NETWORK' || status === 0) return true;
  if (Number.isFinite(status) && status >= 500) return true;
  return false;
}

export class OfflineQueue {
  private storage: QueueStorage;

  constructor(storage: QueueStorage) {
    this.storage = storage;
  }

  async list(): Promise<QueuedAction[]> {
    const stored = await this.storage.load();
    return Array.isArray(stored) ? stored : [];
  }

  async count(): Promise<number> {
    return (await this.list()).length;
  }

  /** Save the captured action without changing its payload or idempotency key. */
  async enqueue(
    kind: OfflineActionKind,
    payload: Record<string, any>,
    options: { idempotencyKey?: string } = {}
  ): Promise<QueuedAction> {
    const clientId = nextClientId(kind === 'PUNCH' ? 'punch' : kind === 'CLAIM' ? 'claim' : 'job');
    const idempotencyKey = String(options.idempotencyKey || payload?.idempotencyKey || `${kind.toLowerCase()}-${clientId}`);
    const record: QueuedAction = {
      clientId,
      kind,
      idempotencyKey,
      payload: { ...payload, idempotencyKey },
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    const actions = await this.list();
    actions.push(record);
    await this.storage.save(actions);
    return record;
  }

  /**
   * Send the first batch (up to 50) and reconcile the per-item results.
   *
   * - Network/5xx batch failure: keep everything, increment attempts, stop.
   * - ACCEPTED / FLAGGED / HELD: done, remove from the queue.
   * - REJECTED + retryable: keep for retry.
   * - REJECTED + not retryable: remove locally; the server keeps the whole
   *   payload in `mobile_sync_rejections` for Needs attention.
   * - A missing result for a sent item: keep it, never drop silently.
   */
  async flush(
    sendBatch: (
      batch: Array<{ clientId: string; kind: OfflineActionKind; idempotencyKey: string; payload: Record<string, any> }>
    ) => Promise<SyncPushResponse>
  ): Promise<{ remaining: QueuedAction[]; summary: FlushSummary }> {
    const actions = await this.list();
    const empty: FlushSummary = {
      accepted: 0,
      flagged: 0,
      held: 0,
      rejected: 0,
      kept: 0,
      error: null,
    };
    if (actions.length === 0) return { remaining: [], summary: empty };

    const batch = actions.slice(0, MAX_PUSH_BATCH);
    const batchIds = new Set(batch.map((action) => action.clientId));

    let response: SyncPushResponse;
    try {
      response = await sendBatch(
        batch.map((action) => ({
          clientId: action.clientId,
          kind: action.kind,
          idempotencyKey: action.idempotencyKey,
          payload: action.payload,
        }))
      );
    } catch (err: any) {
      const retryable = isRetryableError(err);
      const message = String(err?.message || err || 'Sync failed');
      const updated = actions.map((action) =>
        batchIds.has(action.clientId)
          ? {
              ...action,
              attempts: action.attempts + (retryable ? 1 : 0),
              lastError: message,
            }
          : action
      );
      await this.storage.save(updated);
      return {
        remaining: updated,
        summary: { ...empty, kept: batch.length, error: message },
      };
    }

    const results = Array.isArray(response?.results) ? response.results : [];
    const byId = new Map<string, SyncPushItemResult>();
    for (const item of results) {
      if (item && typeof item.clientId === 'string') byId.set(item.clientId, item);
    }

    const remaining: QueuedAction[] = [];
    const summary: FlushSummary = { ...empty };
    const kept: QueuedAction[] = [];

    for (const action of actions) {
      if (!batchIds.has(action.clientId)) {
        kept.push(action);
        continue;
      }
      const result = byId.get(action.clientId);
      if (!result) {
        kept.push({ ...action, attempts: action.attempts + 1, lastError: 'Server did not return a result for this action.' });
        summary.kept += 1;
        summary.error = summary.error || 'Server did not return a result for every queued action.';
        continue;
      }
      if (result.status === 'ACCEPTED') {
        summary.accepted += 1;
      } else if (result.status === 'FLAGGED') {
        summary.flagged += 1;
      } else if (result.status === 'HELD') {
        summary.held += 1;
      } else {
        summary.rejected += 1;
        if (result.retryable) {
          kept.push({
            ...action,
            attempts: action.attempts + 1,
            lastError: String(result.message || result.code || 'Rejected'),
          });
          summary.kept += 1;
        }
      }
    }

    remaining.push(...kept);
    await this.storage.save(remaining);
    return { remaining, summary };
  }
}

