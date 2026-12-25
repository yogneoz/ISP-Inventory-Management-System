/**
 * Persistent queue storage for the Expo app.
 *
 * AsyncStorage is imported lazily so a test harness without native modules can
 * mount the screens; a failed read returns an empty queue and a failed write
 * does not crash the form. Listeners refresh the App's sync bar after a change.
 */
import type { QueueStorage, QueuedAction } from './offlineQueue';

export const OFFLINE_QUEUE_STORAGE_KEY = 'inventory_mobile_offline_queue_v1';

const listeners = new Set<() => void>();

export function subscribeOfflineQueue(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a listener must never break a save */
    }
  }
}

async function storageModule(): Promise<any | null> {
  try {
    const mod = await import('@react-native-async-storage/async-storage');
    return (mod as any)?.default || mod;
  } catch {
    return null;
  }
}

export const asyncQueueStorage: QueueStorage = {
  async load(): Promise<QueuedAction[]> {
    const store = await storageModule();
    if (!store) return [];
    try {
      const raw = await store.getItem(OFFLINE_QUEUE_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  },
  async save(actions: QueuedAction[]): Promise<void> {
    const store = await storageModule();
    try {
      if (store) await store.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify(actions));
    } catch {
      /* keep the in-memory list usable for this session */
    } finally {
      notify();
    }
  },
};
