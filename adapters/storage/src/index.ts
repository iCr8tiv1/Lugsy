import { createHash, createHmac, randomUUID } from 'node:crypto';

/**
 * Private object storage for job photos and signatures. Nothing is public: uploads and downloads go
 * through short-lived signed links, so files never pass through the API and a leaked link expires.
 *
 * - `s3Storage` speaks the S3 API with Signature V4, so it works with AWS S3, Cloudflare R2, Railway
 *   buckets and Supabase Storage's S3 endpoint.
 * - `memoryStorage` keeps files in memory for tests and local development.
 */
export interface ObjectStorage {
  readonly provider: 's3' | 'memory';
  /** A link the phone PUTs the file to. The exact size and type are part of the signature. */
  uploadUrl(o: { key: string; contentType: string; bytes: number; expiresInSeconds: number }): Promise<{ url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: Date }>;
  /** A link to view the file until it expires. */
  downloadUrl(key: string, expiresInSeconds: number): Promise<{ url: string; expiresAt: Date }>;
  /** The stored file's size and type, or null when nothing is there. */
  head(key: string): Promise<{ bytes: number; contentType: string | null } | null>;
  /** Deletes the files; missing ones are fine. */
  remove(keys: readonly string[]): Promise<void>;
}

export class StorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

// S3 ----------------------------------------------------------------------

export interface S3Settings {
  /** e.g. https://s3.us-east-1.amazonaws.com, or a provider's S3 endpoint. */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** bucket in the path (endpoint/bucket/key) rather than the host name. Most non-AWS providers need it. */
  forcePathStyle?: boolean;
  now?: () => Date;
  fetch?: typeof fetch;
}

const sha256Hex = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding, as Signature V4 requires (encodeURIComponent leaves !'()* alone). */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function amzDates(now: Date): { amzDate: string; day: string } {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return { amzDate, day: amzDate.slice(0, 8) };
}

function signingKey(secret: string, day: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), 's3'), 'aws4_request');
}

/**
 * Builds a presigned URL (query-string Signature V4). Exported for the published AWS test vector.
 * `headers` are signed and must be sent unchanged with the request; host is always signed.
 */
export function presign(o: {
  method: 'GET' | 'PUT';
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
  expiresInSeconds: number;
  headers?: Record<string, string>;
}): string {
  const { amzDate, day } = amzDates(o.now);
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const headers: Record<string, string> = { host: o.url.host };
  for (const [k, v] of Object.entries(o.headers ?? {})) headers[k.toLowerCase()] = v.trim();
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const query: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${o.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(o.expiresInSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k]!)}`)
    .join('&');
  const canonicalRequest = [
    o.method,
    o.url.pathname,
    canonicalQuery,
    names.map((n) => `${n}:${headers[n]}\n`).join(''),
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(o.secretAccessKey, day, o.region)).update(stringToSign).digest('hex');
  return `${o.url.origin}${o.url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** Signs a request with an Authorization header (used for HEAD and DELETE from the server). */
function authorization(o: { method: string; url: URL; region: string; accessKeyId: string; secretAccessKey: string; now: Date }): Record<string, string> {
  const { amzDate, day } = amzDates(o.now);
  const scope = `${day}/${o.region}/s3/aws4_request`;
  const headers: Record<string, string> = { host: o.url.host, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', 'x-amz-date': amzDate };
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [o.method, o.url.pathname, '', names.map((n) => `${n}:${headers[n]}\n`).join(''), signedHeaders, 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = createHmac('sha256', signingKey(o.secretAccessKey, day, o.region)).update(stringToSign).digest('hex');
  return {
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    'x-amz-date': amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function checkKey(key: string): void {
  if (!key || key.length > 512 || key.startsWith('/') || key.includes('..') || !/^[A-Za-z0-9/_.-]+$/.test(key)) throw new StorageError(`Invalid object key: ${key}`);
}

export function s3Storage(settings: S3Settings): ObjectStorage {
  const now = settings.now ?? (() => new Date());
  const doFetch = settings.fetch ?? fetch;
  const endpoint = new URL(settings.endpoint);
  const pathStyle = settings.forcePathStyle ?? true;
  const objectUrl = (key: string): URL => {
    checkKey(key);
    const path = key.split('/').map(uriEncode).join('/');
    if (pathStyle) return new URL(`${endpoint.origin}${endpoint.pathname.replace(/\/$/, '')}/${uriEncode(settings.bucket)}/${path}`);
    return new URL(`${endpoint.protocol}//${settings.bucket}.${endpoint.host}/${path}`);
  };
  const creds = { region: settings.region, accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey };

  return {
    provider: 's3',
    async uploadUrl({ key, contentType, bytes, expiresInSeconds }) {
      const at = now();
      const headers = { 'content-length': String(bytes), 'content-type': contentType };
      const url = presign({ method: 'PUT', url: objectUrl(key), ...creds, now: at, expiresInSeconds, headers });
      return { url, method: 'PUT', headers, expiresAt: new Date(at.getTime() + expiresInSeconds * 1000) };
    },
    async downloadUrl(key, expiresInSeconds) {
      const at = now();
      return { url: presign({ method: 'GET', url: objectUrl(key), ...creds, now: at, expiresInSeconds }), expiresAt: new Date(at.getTime() + expiresInSeconds * 1000) };
    },
    async head(key) {
      const url = objectUrl(key);
      const res = await doFetch(url, { method: 'HEAD', headers: authorization({ method: 'HEAD', url, ...creds, now: now() }) });
      if (res.status === 404) return null;
      if (!res.ok) throw new StorageError(`Storage HEAD failed with ${res.status}`, res.status);
      return { bytes: Number(res.headers.get('content-length') ?? 0), contentType: res.headers.get('content-type') };
    },
    async remove(keys) {
      for (const key of keys) {
        const url = objectUrl(key);
        const res = await doFetch(url, { method: 'DELETE', headers: authorization({ method: 'DELETE', url, ...creds, now: now() }) });
        if (!res.ok && res.status !== 404) throw new StorageError(`Storage DELETE failed with ${res.status}`, res.status);
      }
    },
  };
}

// Memory ------------------------------------------------------------------

export interface MemoryStorage extends ObjectStorage {
  readonly provider: 'memory';
  /** What a phone does with an upload link: refused if the link expired or the size or type differ. */
  acceptUpload(url: string, body: Uint8Array, contentType: string): void;
  /** Puts a file directly (tests). */
  put(key: string, body: Uint8Array, contentType: string): void;
  has(key: string): boolean;
  keys(): string[];
}

/** In-memory storage for tests and local development. Links look like memory://<key>?token=… */
export function memoryStorage(o: { now?: () => Date } = {}): MemoryStorage {
  const now = o.now ?? (() => new Date());
  const files = new Map<string, { body: Uint8Array; contentType: string }>();
  const slots = new Map<string, { key: string; contentType: string; bytes: number; expiresAt: Date }>();
  return {
    provider: 'memory',
    async uploadUrl({ key, contentType, bytes, expiresInSeconds }) {
      checkKey(key);
      const token = randomUUID();
      const expiresAt = new Date(now().getTime() + expiresInSeconds * 1000);
      slots.set(token, { key, contentType, bytes, expiresAt });
      return { url: `memory://${key}?token=${token}`, method: 'PUT', headers: { 'content-length': String(bytes), 'content-type': contentType }, expiresAt };
    },
    async downloadUrl(key, expiresInSeconds) {
      checkKey(key);
      return { url: `memory://${key}?download=1`, expiresAt: new Date(now().getTime() + expiresInSeconds * 1000) };
    },
    async head(key) {
      const f = files.get(key);
      return f ? { bytes: f.body.byteLength, contentType: f.contentType } : null;
    },
    async remove(keys) {
      for (const k of keys) files.delete(k);
    },
    acceptUpload(url, body, contentType) {
      const token = new URL(url).searchParams.get('token') ?? '';
      const slot = slots.get(token);
      if (!slot) throw new StorageError('Unknown upload link', 403);
      if (now() > slot.expiresAt) throw new StorageError('Upload link expired', 403);
      if (body.byteLength !== slot.bytes || contentType !== slot.contentType) throw new StorageError('Size or type differs from the signed upload', 403);
      files.set(slot.key, { body, contentType });
    },
    put(key, body, contentType) {
      checkKey(key);
      files.set(key, { body, contentType });
    },
    has: (key) => files.has(key),
    keys: () => [...files.keys()],
  };
}

// Probe ---------------------------------------------------------------------

/**
 * Checks storage is reachable with working credentials by asking for a file that does not exist:
 * "not found" is the healthy answer. Run at start-up and logged, so a misconfiguration shows at once.
 */
export async function probeStorage(storage: ObjectStorage): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    const found = await storage.head(`lugsy-probe/${randomUUID()}.txt`);
    return found === null ? { ok: true } : { ok: false, detail: 'a random probe key unexpectedly exists' };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}

// Selection ----------------------------------------------------------------

export interface StorageConfig {
  STORAGE_PROVIDER: 'memory' | 's3';
  S3_ENDPOINT?: string | undefined;
  S3_REGION?: string | undefined;
  S3_BUCKET?: string | undefined;
  S3_ACCESS_KEY_ID?: string | undefined;
  S3_SECRET_ACCESS_KEY?: string | undefined;
  S3_FORCE_PATH_STYLE?: boolean | undefined;
}

/** Builds the configured storage. Configuration checks (s3 settings present) happen when config loads. */
export function storageFrom(config: StorageConfig): ObjectStorage {
  if (config.STORAGE_PROVIDER === 'memory') return memoryStorage();
  return s3Storage({
    endpoint: config.S3_ENDPOINT!,
    region: config.S3_REGION ?? 'auto',
    bucket: config.S3_BUCKET!,
    accessKeyId: config.S3_ACCESS_KEY_ID!,
    secretAccessKey: config.S3_SECRET_ACCESS_KEY!,
    forcePathStyle: config.S3_FORCE_PATH_STYLE ?? true,
  });
}
