import type { BlobStore, OutboxPersistence, OutboxState } from '@lugsy/field-client';

/*
 * The phone's own storage. The outbox and photos waiting to upload live in IndexedDB, which survives
 * the app being closed, the phone restarting and browsers clearing small caches. Each signed-in user
 * gets a database of their own, removed when they sign out.
 */

const STORES = ['outbox', 'blobs', 'cache'] as const;
type Store = (typeof STORES)[number];

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run<T>(db: IDBDatabase, store: Store, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = op(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export interface PhoneStorage {
  outbox: OutboxPersistence;
  blobs: BlobStore;
  cacheGet<T>(key: string): Promise<T | null>;
  cacheSet(key: string, value: unknown): Promise<void>;
  /** Removes everything this user left on the phone. */
  destroy(): Promise<void>;
}

export async function phoneStorage(userKey: string): Promise<PhoneStorage> {
  const name = `lugsy-field-${userKey}`;
  const db = await openDb(name);
  // Ask the browser not to clear this storage under pressure; refused quietly where unsupported.
  void navigator.storage?.persist?.().catch(() => false);
  return {
    outbox: {
      load: async () => ((await run(db, 'outbox', 'readonly', (s) => s.get('state'))) as OutboxState | undefined) ?? null,
      save: async (state) => {
        await run(db, 'outbox', 'readwrite', (s) => s.put(state, 'state'));
      },
    },
    blobs: {
      put: async (id, data) => {
        await run(db, 'blobs', 'readwrite', (s) => s.put(data, id));
      },
      get: async (id) => ((await run(db, 'blobs', 'readonly', (s) => s.get(id))) as Blob | undefined) ?? null,
      remove: async (id) => {
        await run(db, 'blobs', 'readwrite', (s) => s.delete(id));
      },
    },
    cacheGet: async <T,>(key: string) => ((await run(db, 'cache', 'readonly', (s) => s.get(key))) as T | undefined) ?? null,
    cacheSet: async (key, value) => {
      await run(db, 'cache', 'readwrite', (s) => s.put(value, key));
    },
    destroy: async () => {
      db.close();
      await new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      });
    },
  };
}

/** Storage that lasts only while the page is open: for browsers that refuse IndexedDB (private modes, sandboxed previews). */
export function memoryStorage(): PhoneStorage {
  let state: OutboxState | null = null;
  const blobs = new Map<string, Blob>();
  const cache = new Map<string, unknown>();
  return {
    outbox: { load: async () => (state ? structuredClone(state) : null), save: async (s) => void (state = structuredClone(s)) },
    blobs: { put: async (id, b) => void blobs.set(id, b), get: async (id) => blobs.get(id) ?? null, remove: async (id) => void blobs.delete(id) },
    cacheGet: async <T,>(k: string) => (cache.get(k) as T | undefined) ?? null,
    cacheSet: async (k, v) => void cache.set(k, structuredClone(v)),
    destroy: async () => {
      state = null;
      blobs.clear();
      cache.clear();
    },
  };
}

/** The phone's storage, or page-only storage (with a warning) where the browser refuses it. */
export async function openStorage(userKey: string): Promise<{ storage: PhoneStorage; durable: boolean }> {
  try {
    if (typeof indexedDB === 'undefined') throw new Error('no IndexedDB');
    return { storage: await phoneStorage(userKey), durable: true };
  } catch {
    return { storage: memoryStorage(), durable: false };
  }
}
