/**
 * SSE broadcast engine (SCALE-1: cross-worker fan-out).
 *
 * Each worker keeps only its own response handles. `broadcastChange` writes to
 * those handles immediately, then publishes the same event to Redis; every
 * worker's subscriber writes it to its own clients. A client connected to
 * worker B therefore sees a write handled by worker A. If Redis is absent the
 * process still serves local clients (single-worker development/tests).
 *
 * The per-client `dataVersion` contract is unchanged: the event carries the
 * version, the handshake carries the local current version, and a reconnect
 * resyncs from the client's last version.
 */
import type express from 'express';
import { randomUUID } from 'node:crypto';
import { resolveDomain } from '../syncDomains';
import { getSharedStore, isRedisSharedState, type SharedStore } from '../state/sharedStore';

export const SSE_CHANNEL = 'isp:sse:changes';
const INSTANCE_ID = randomUUID();

export interface SseEvent {
  type: string;
  entity?: string;
  branchId?: string;
  domain?: string;
  dataVersion?: number;
  timestamp?: string;
}

export interface SseHub {
  readonly clients: Set<express.Response>;
  deliver(payload: string): void;
  /** Clients this hub dropped for a stalled socket (tests and metrics). */
  readonly droppedCount: () => number;
}

/**
 * A stalled client's guard (finding 5): 1 MiB of un-drained frames, or 60 s
 * without a `drain`. `res.write` returning false means Node buffered the frame
 * in its own writable queue; a client that never reads (a phone off the
 * network, a paused tab behind a proxy that stopped ACKing) would otherwise
 * grow that queue until the worker runs out of heap.
 */
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const DEFAULT_MAX_STALLED_MS = 60_000;

export interface SseHubOptions {
  maxBufferedBytes?: number;
  maxStalledMs?: number;
  /** Test and metrics hook: called once per dropped client. */
  onDrop?: (reason: 'write-error' | 'buffered' | 'stalled') => void;
}

interface SseClientState {
  bufferedBytes: number;
  awaitingDrain: boolean;
  stallTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * One hub per worker. `deliver` writes to every local client and drops the ones
 * that cannot keep up: a write that throws, a buffer past the cap, or a stall
 * longer than the deadline. Dropping is the safe failure — the client's browser
 * sees the stream close, reconnects, and its handshake carries the current
 * dataVersion, so it resyncs instead of streaming into a dead socket.
 */
export function createSseHub(options: SseHubOptions = {}): SseHub {
  const maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const maxStalledMs = options.maxStalledMs ?? DEFAULT_MAX_STALLED_MS;
  const clients = new Set<express.Response>();
  const states = new WeakMap<express.Response, SseClientState>();
  let dropped = 0;

  function stateOf(client: express.Response): SseClientState {
    let state = states.get(client);
    if (!state) {
      state = { bufferedBytes: 0, awaitingDrain: false, stallTimer: null };
      states.set(client, state);
    }
    return state;
  }

  function drop(client: express.Response, reason: 'write-error' | 'buffered' | 'stalled'): void {
    const state = states.get(client);
    if (state?.stallTimer) clearTimeout(state.stallTimer);
    states.delete(client);
    if (clients.delete(client)) dropped += 1;
    options.onDrop?.(reason);
    try {
      client.end();
    } catch {
      // The socket is already gone; nothing left to close.
    }
  }

  return {
    clients,
    droppedCount: () => dropped,
    deliver(payload: string) {
      const frame = `data: ${payload}\n\n`;
      for (const client of clients) {
        const state = stateOf(client);
        let flushed: boolean;
        try {
          flushed = client.write(frame);
        } catch {
          drop(client, 'write-error');
          continue;
        }
        if (flushed) {
          // Drained: nothing is waiting on this socket any more.
          state.bufferedBytes = 0;
          continue;
        }
        state.bufferedBytes += frame.length;
        if (state.bufferedBytes > maxBufferedBytes) {
          drop(client, 'buffered');
          continue;
        }
        if (!state.awaitingDrain) {
          state.awaitingDrain = true;
          state.stallTimer = setTimeout(() => drop(client, 'stalled'), maxStalledMs);
          // Never hold the process open just for a stall deadline.
          if (typeof (state.stallTimer as any)?.unref === 'function') (state.stallTimer as any).unref();
          // A real ServerResponse emits 'drain'; a test double need not.
          if (typeof (client as any).once !== 'function') continue;
          client.once('drain', () => {
            const settled = states.get(client);
            if (!settled) return;
            if (settled.stallTimer) clearTimeout(settled.stallTimer);
            settled.stallTimer = null;
            settled.awaitingDrain = false;
            settled.bufferedBytes = 0;
          });
        }
      }
    },
  };
}

const defaultHub = createSseHub();
export const sseClients = defaultHub.clients;
/** Wall-clock seed so the handshake version stays comparable with the bootstrap's. */
let dataVersion = Date.now();

/**
 * H4 (audit 2026-11-28): the change version must be STRICTLY increasing.
 *
 * It used to be `Date.now()` on every broadcast, so two events in the same
 * millisecond carried the same number - and the client only refreshes when
 * `event.dataVersion > serverDataVersionRef.current`, so the second event was
 * silently dropped. `Math.max(now, previous + 1)` keeps the value on the
 * wall-clock scale the bootstrap version uses while guaranteeing a new number
 * per event.
 */
function advanceDataVersion(preferred: number = Date.now()): number {
  const candidate = Math.floor(preferred);
  dataVersion = Number.isFinite(candidate) ? Math.max(candidate, dataVersion + 1) : dataVersion + 1;
  return dataVersion;
}

export interface SseBus {
  broadcastChange(event: { type: string; entity?: string; branchId?: string }): void;
  startSubscriber(): Promise<void>;
}

/**
 * Builds an independent bus around a hub. The production module uses one
 * default hub; tests use two buses with the same memory store to prove that a
 * write on one reaches a client on the other.
 */
/**
 * Fan-out health (finding 5). A failed publish means this worker's event never
 * reached the other workers' clients, and no local retry can repair that. What
 * the server CAN do is stop pretending it is healthy: the flag is served by
 * GET /api/sync/version, and the client's steady version poll (60 s while the
 * stream is up) then notices the missed version bump and re-reads the data
 * instead of staying silently stale. The flag clears on the next publish that
 * succeeds, so a transient Redis blip is visible for exactly as long as it
 * lasted.
 */
let fanoutDegradedSince: number | null = null;

export function isFanoutDegraded(): boolean {
  return fanoutDegradedSince !== null;
}

/** Epoch ms when the last publish failed, or null while fan-out is healthy. */
export function fanoutDegradedSinceMs(): number | null {
  return fanoutDegradedSince;
}

/** Test hook: forget a recorded outage (a later publish clears it in prod). */
export function markFanoutHealthy(): void {
  fanoutDegradedSince = null;
}

export function createSseBus(hub: SseHub, store: SharedStore = getSharedStore(), origin: string = INSTANCE_ID): SseBus {
  async function publishRemote(payload: string): Promise<void> {
    try {
      await store.publish(SSE_CHANNEL, JSON.stringify({ origin, payload: JSON.parse(payload) }));
      if (fanoutDegradedSince !== null) {
        fanoutDegradedSince = null;
        console.log('✅ SSE fan-out publish recovered: cross-worker events flow again.');
      }
    } catch (err: any) {
      if (fanoutDegradedSince === null) {
        console.error(
          'SSE fan-out publish failed (local clients still served; clients fall back to /api/sync/version polling):',
          err?.message || err
        );
      }
      fanoutDegradedSince = Date.now();
    }
  }

  return {
    broadcastChange(event) {
      dataVersion = advanceDataVersion();
      const domain = resolveDomain(event.type, event.entity);
      const payload = JSON.stringify({
        ...event,
        domain,
        dataVersion,
        timestamp: new Date().toISOString(),
      });
      hub.deliver(payload);
      if (store.kind === 'redis') void publishRemote(payload);
    },
    async startSubscriber() {
      if (store.kind !== 'redis') return;
      await store.subscribe(SSE_CHANNEL, (raw) => {
        try {
          const message = JSON.parse(raw);
          if (!message || message.origin === origin) return;
          dataVersion = advanceDataVersion(Number(message.payload?.dataVersion));
          hub.deliver(JSON.stringify(message.payload));
        } catch (err: any) {
          console.error('Ignoring malformed SSE fan-out message:', err?.message || err);
        }
      });
    },
  };
}

const defaultBus = createSseBus(defaultHub);

export function broadcastChange(event: { type: string; entity?: string; branchId?: string }): void {
  defaultBus.broadcastChange(event);
}

export function getDataVersion(): number {
  return dataVersion;
}

/** Boot-time subscriber; a Redis outage is logged and only local fan-out remains. */
export async function startSseSubscriber(): Promise<void> {
  if (!isRedisSharedState()) return;
  await defaultBus.startSubscriber();
  console.log('✅ SSE subscriber connected: writes fan out across workers.');
}

/** Shutdown hook: the shared store closes the subscriber before the pool closes. */
export async function stopSseSubscriber(): Promise<void> {
  // SharedStore.close() owns the Redis subscriber connection. This function is
  // kept explicit so lifecycle ordering is visible and future fan-out backends
  // have one shutdown point.
}
