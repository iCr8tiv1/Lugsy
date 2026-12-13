import type { EndpointInput, Endpoints, OperationId } from '@lugsy/contracts';
import { LugsyApiError, type LugsyClient } from '@lugsy/sdk';

/*
 * The outbox: everything the technician does is queued here first and sent in order when there is a
 * connection (ADR 0026). Each action keeps its own Idempotency-Key from the moment it is queued, so a
 * resend after a lost response is answered by the server's key store instead of being done twice.
 *
 * What a failure means:
 * - no connection, a timeout, rate limiting or a server error: stop here, keep the order, try later;
 * - signed out (401): stop until the technician signs in again;
 * - any other refusal (409, 422...): the action can never succeed as it is. It moves to `failed` for the
 *   technician to see, and the rest of the queue carries on.
 */

/** A queued API call: the operation, its input, and the key it will always be sent with. */
export interface QueuedCall {
  kind: 'call';
  id: string;
  operation: OperationId;
  input: unknown;
  key: string;
  label: string;
  jobId: string | null;
  queuedAt: string;
}

/**
 * A queued photo or signature. It is several calls: open an upload (create), send the file to its
 * link, confirm it (complete), then optionally record the checklist step it proves. Progress is saved
 * after each, so a retry picks up where it stopped. An upload link that expired is replaced by opening
 * a new upload under a new key (`linkAttempt`).
 */
export interface QueuedPhoto {
  kind: 'photo';
  id: string;
  jobId: string;
  mediaKind: 'before' | 'after' | 'torque' | 'damage' | 'tire_label' | 'other' | 'signature';
  contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/heic';
  bytes: number;
  takenAt: string;
  /** Where the file waits on the phone until it is uploaded. */
  blobId: string;
  /** The checklist step this photo proves, recorded once it is stored. */
  step: { key: string; at: string } | null;
  label: string;
  queuedAt: string;
  keyBase: string;
  linkAttempt: number;
  mediaId: string | null;
  upload: { url: string; headers: Record<string, string>; expiresAt: string } | null;
  uploaded: boolean;
  completed: boolean;
}

export type Queued = QueuedCall | QueuedPhoto;

/** An action the server refused; it stays here until the technician dismisses it. */
export interface Failed {
  action: Queued;
  status: number;
  code: string | null;
  title: string;
  detail: string | null;
  failedAt: string;
}

export interface OutboxState {
  queue: Queued[];
  failed: Failed[];
}

/** Keeps the outbox across app restarts (IndexedDB or localStorage on the web, a file on a phone). */
export interface OutboxPersistence {
  load(): Promise<OutboxState | null>;
  save(state: OutboxState): Promise<void>;
}

/** Holds photo files until they are uploaded. */
export interface BlobStore {
  put(id: string, data: Blob): Promise<void>;
  get(id: string): Promise<Blob | null>;
  remove(id: string): Promise<void>;
}

/** Sends a file to a signed upload link. */
export type Uploader = (url: string, headers: Record<string, string>, body: Blob) => Promise<{ status: number }>;

export type SyncStop = 'offline' | 'signed_out' | 'server_busy';
export interface SyncReport {
  sent: number;
  failed: number;
  /** Why the sync stopped before the end of the queue, if it did. */
  stoppedBy: SyncStop | null;
  remaining: number;
}

export interface OutboxOptions {
  client: LugsyClient;
  persistence: OutboxPersistence;
  blobs: BlobStore;
  upload: Uploader;
  now?: () => Date;
  newId?: () => string;
  /** Called whenever the queue or the failed list changes. */
  onChange?: (state: OutboxState) => void;
}

type Outcome = { ok: true } | { ok: false; stop: SyncStop } | { ok: false; refused: Omit<Failed, 'action' | 'failedAt'> };

/** How many times a photo may get a fresh upload link in one sync before it is reported. */
const MAX_LINK_ATTEMPTS = 3;

function classify(e: unknown): Outcome {
  if (e instanceof LugsyApiError) {
    if (e.status === 401) return { ok: false, stop: 'signed_out' };
    if (e.status === 408 || e.status === 425 || e.status === 429 || e.status >= 500) return { ok: false, stop: 'server_busy' };
    return { ok: false, refused: { status: e.status, code: e.problem?.code ?? null, title: e.problem?.title ?? `HTTP ${e.status}`, detail: e.problem?.detail ?? null } };
  }
  return { ok: false, stop: 'offline' };
}

export class Outbox {
  private state: OutboxState = { queue: [], failed: [] };
  private syncing: Promise<SyncReport> | null = null;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(private readonly o: OutboxOptions) {
    this.now = o.now ?? (() => new Date());
    this.newId = o.newId ?? (() => crypto.randomUUID());
  }

  /** Loads what was queued before the app last closed. */
  async open(): Promise<void> {
    this.state = (await this.o.persistence.load()) ?? { queue: [], failed: [] };
    this.o.onChange?.(this.snapshot());
  }

  snapshot(): OutboxState {
    return { queue: [...this.state.queue], failed: [...this.state.failed] };
  }

  /** Queues an API call. Its key is fixed now and used for every send. */
  async call<K extends OperationId>(operation: K, input: Omit<EndpointInput<Endpoints[K]>, 'idempotencyKey'>, meta: { label: string; jobId?: string | null }): Promise<QueuedCall> {
    const action: QueuedCall = { kind: 'call', id: this.newId(), operation, input, key: this.newId(), label: meta.label, jobId: meta.jobId ?? null, queuedAt: this.now().toISOString() };
    this.state.queue.push(action);
    await this.persist();
    return action;
  }

  /** Queues a photo or signature: the file is kept on the phone until it is uploaded. */
  async photo(p: { jobId: string; mediaKind: QueuedPhoto['mediaKind']; file: Blob; contentType: QueuedPhoto['contentType']; takenAt: string; step: { key: string; at: string } | null; label: string }): Promise<QueuedPhoto> {
    const id = this.newId();
    await this.o.blobs.put(id, p.file);
    const action: QueuedPhoto = {
      kind: 'photo', id, jobId: p.jobId, mediaKind: p.mediaKind, contentType: p.contentType, bytes: p.file.size, takenAt: p.takenAt,
      blobId: id, step: p.step, label: p.label, queuedAt: this.now().toISOString(), keyBase: this.newId(), linkAttempt: 0,
      mediaId: null, upload: null, uploaded: false, completed: false,
    };
    this.state.queue.push(action);
    await this.persist();
    return action;
  }

  /** Removes a refused action from the failed list once the technician has seen it. */
  async dismiss(actionId: string): Promise<void> {
    const failed = this.state.failed.find((f) => f.action.id === actionId);
    this.state.failed = this.state.failed.filter((f) => f.action.id !== actionId);
    if (failed?.action.kind === 'photo') await this.o.blobs.remove(failed.action.blobId);
    await this.persist();
  }

  /** Sends the queue in order. Only one sync runs at a time; a second call waits for the first. */
  sync(): Promise<SyncReport> {
    this.syncing ??= this.run().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async run(): Promise<SyncReport> {
    let sent = 0;
    let failed = 0;
    while (this.state.queue.length > 0) {
      const action = this.state.queue[0]!;
      const outcome = action.kind === 'call' ? await this.sendCall(action) : await this.sendPhoto(action);
      if (outcome.ok) {
        this.state.queue.shift();
        if (action.kind === 'photo') await this.o.blobs.remove(action.blobId);
        sent += 1;
      } else if ('refused' in outcome) {
        this.state.queue.shift();
        this.state.failed.push({ action, ...outcome.refused, failedAt: this.now().toISOString() });
        failed += 1;
      } else {
        await this.persist();
        return { sent, failed, stoppedBy: outcome.stop, remaining: this.state.queue.length };
      }
      await this.persist();
    }
    return { sent, failed, stoppedBy: null, remaining: 0 };
  }

  private async sendCall(a: QueuedCall): Promise<Outcome> {
    try {
      await this.o.client.call(a.operation, { ...(a.input as object), idempotencyKey: a.key } as never);
      return { ok: true };
    } catch (e) {
      return classify(e);
    }
  }

  private async sendPhoto(a: QueuedPhoto): Promise<Outcome> {
    for (let tries = 0; tries <= MAX_LINK_ATTEMPTS; tries += 1) {
      try {
        if (!a.mediaId || !a.upload) {
          const created = await this.o.client.call('createMedia', {
            params: { jobId: a.jobId },
            body: { kind: a.mediaKind, contentType: a.contentType, bytes: a.bytes, takenAt: a.takenAt },
            idempotencyKey: `${a.keyBase}-create-${a.linkAttempt}`,
          });
          a.mediaId = created.media.id;
          a.upload = { url: created.upload.url, headers: created.upload.headers, expiresAt: created.upload.expiresAt };
          await this.persist();
        }
        if (!a.uploaded) {
          const file = await this.o.blobs.get(a.blobId);
          if (!file) return { ok: false, refused: { status: 410, code: 'field.photo_missing', title: 'The photo is no longer on this phone', detail: 'Take it again.' } };
          const res = await this.o.upload(a.upload.url, a.upload.headers, file);
          if (res.status === 400 || res.status === 403 || res.status === 404) {
            // The link expired or was refused: open a new upload under a new key and try again.
            this.newLink(a);
            await this.persist();
            continue;
          }
          if (res.status < 200 || res.status >= 300) return { ok: false, stop: res.status >= 500 || res.status === 429 ? 'server_busy' : 'offline' };
          a.uploaded = true;
          await this.persist();
        }
        if (!a.completed) {
          try {
            await this.o.client.call('completeMedia', { params: { jobId: a.jobId, mediaId: a.mediaId }, idempotencyKey: `${a.keyBase}-complete-${a.linkAttempt}` });
          } catch (e) {
            if (e instanceof LugsyApiError && e.code === 'job.media_not_uploaded') {
              this.newLink(a);
              await this.persist();
              continue;
            }
            throw e;
          }
          a.completed = true;
          await this.persist();
        }
        if (a.step) {
          await this.o.client.call('recordStep', {
            params: { jobId: a.jobId, stepKey: a.step.key },
            body: { at: a.step.at, mediaId: a.mediaId },
            idempotencyKey: `${a.keyBase}-step-${a.linkAttempt}`,
          });
        }
        return { ok: true };
      } catch (e) {
        return classify(e);
      }
    }
    return { ok: false, refused: { status: 409, code: 'field.upload_failed', title: 'The photo could not be uploaded', detail: 'Take it again, or try on a better connection.' } };
  }

  private newLink(a: QueuedPhoto): void {
    a.linkAttempt += 1;
    a.mediaId = null;
    a.upload = null;
    a.uploaded = false;
    a.completed = false;
  }

  private async persist(): Promise<void> {
    await this.o.persistence.save(this.state);
    this.o.onChange?.(this.snapshot());
  }
}
