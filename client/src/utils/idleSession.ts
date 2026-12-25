/**
 * Idle logout for shared computers (2026-12-24).
 *
 * Login tokens live 8 hours. This monitor ends the browser session after
 * 30 minutes without pointer, key, wheel or touch activity. The last activity
 * timestamp is shared across tabs through localStorage, so activity in one tab
 * keeps the others signed in and an idle tab signs the browser out.
 *
 * The server still enforces the 8-hour absolute token life and the account
 * fingerprint; this is the walk-away control for a shop or office PC.
 */
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const LAST_ACTIVITY_STORAGE_KEY = 'inventory_last_activity_at';
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'mousemove', 'wheel', 'touchstart'] as const;

export interface IdleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface IdleMonitorOptions {
  timeoutMs?: number;
  now?: () => number;
  onIdle: () => void;
  target?: EventTarget;
  storage?: IdleStorage | null;
  checkEveryMs?: number;
}

function defaultStorage(): IdleStorage | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function readActivity(storage: IdleStorage | null, key: string): number | null {
  if (!storage) return null;
  try {
    const parsed = Number(storage.getItem(key));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

function writeActivity(storage: IdleStorage | null, key: string, at: number): void {
  if (!storage) return;
  try {
    storage.setItem(key, String(at));
  } catch {
    /* private mode: the in-memory clock still works in this tab */
  }
}

export function recordIdleActivity(now: number = Date.now(), storage: IdleStorage | null = defaultStorage()): void {
  writeActivity(storage, LAST_ACTIVITY_STORAGE_KEY, now);
}

export function clearIdleActivity(storage: IdleStorage | null = defaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(LAST_ACTIVITY_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function idleExpired(lastActivityAt: number, now: number, timeoutMs: number = IDLE_TIMEOUT_MS): boolean {
  return now - lastActivityAt >= timeoutMs;
}

export function startIdleMonitor(options: IdleMonitorOptions): () => void {
  const timeoutMs = options.timeoutMs ?? IDLE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const target = options.target ?? (typeof window !== 'undefined' ? window : undefined);
  const checkEveryMs = options.checkEveryMs ?? Math.min(30_000, Math.max(1_000, Math.floor(timeoutMs / 2)));

  const startedAt = now();
  let lastActivity = readActivity(storage, LAST_ACTIVITY_STORAGE_KEY) ?? startedAt;
  // A stored clock in the future (manual clock change) must not extend the session.
  if (lastActivity > startedAt) lastActivity = startedAt;
  let lastPersist = lastActivity;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (target) {
      for (const event of ACTIVITY_EVENTS) target.removeEventListener(event, touch as EventListener);
      target.removeEventListener('storage', onStorage as EventListener);
      target.removeEventListener('visibilitychange', onVisibility as EventListener);
    }
  };

  const touch = () => {
    if (stopped) return;
    const current = now();
    lastActivity = current;
    if (current - lastPersist >= 5000) {
      lastPersist = current;
      writeActivity(storage, LAST_ACTIVITY_STORAGE_KEY, current);
    }
  };

  const onStorage = (event: Event) => {
    const storageEvent = event as StorageEvent;
    if (storageEvent.key !== LAST_ACTIVITY_STORAGE_KEY) return;
    const next = Number(storageEvent.newValue);
    if (Number.isFinite(next) && next > lastActivity) lastActivity = next;
  };

  const check = () => {
    if (stopped) return;
    const stored = readActivity(storage, LAST_ACTIVITY_STORAGE_KEY);
    if (stored !== null && stored > lastActivity) lastActivity = stored;
    if (idleExpired(lastActivity, now(), timeoutMs)) {
      stop();
      options.onIdle();
    }
  };

  const onVisibility = () => check();

  if (target) {
    for (const event of ACTIVITY_EVENTS) target.addEventListener(event, touch as EventListener, { passive: true });
    target.addEventListener('storage', onStorage as EventListener);
    target.addEventListener('visibilitychange', onVisibility as EventListener);
  }
  // Persist the starting point so a reload cannot restart a stale 8-hour token
  // without any activity.
  if (readActivity(storage, LAST_ACTIVITY_STORAGE_KEY) === null) writeActivity(storage, LAST_ACTIVITY_STORAGE_KEY, startedAt);
  const timer = setInterval(check, checkEveryMs);
  return stop;
}
