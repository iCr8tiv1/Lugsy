import type { BlobStore, OutboxPersistence, OutboxState, Uploader } from './outbox';

/** Keeps the outbox in memory (tests, demos). Apps use a store that survives restarts. */
export function memoryPersistence(initial: OutboxState | null = null): OutboxPersistence & { current(): OutboxState | null } {
  let state: OutboxState | null = initial ? structuredClone(initial) : null;
  return {
    load: async () => (state ? structuredClone(state) : null),
    save: async (s) => {
      state = structuredClone(s);
    },
    current: () => state,
  };
}

export function memoryBlobs(): BlobStore & { size(): number } {
  const blobs = new Map<string, Blob>();
  return {
    put: async (id, data) => {
      blobs.set(id, data);
    },
    get: async (id) => blobs.get(id) ?? null,
    remove: async (id) => {
      blobs.delete(id);
    },
    size: () => blobs.size,
  };
}

/** Sends a file to a signed upload link with fetch. A network failure throws (the outbox treats it as offline). */
export const fetchUploader: Uploader = async (url, headers, body) => {
  // Browsers set Content-Length themselves and refuse it as a header.
  const sendable = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'content-length'));
  const res = await fetch(url, { method: 'PUT', headers: sendable, body });
  return { status: res.status };
};
