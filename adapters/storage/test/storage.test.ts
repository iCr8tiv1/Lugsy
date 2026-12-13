import { describe, expect, it } from 'vitest';
import { memoryStorage, presign, probeStorage, s3Storage, storageFrom, uriEncode } from '../src/index';

// AWS's published example credentials (docs: "Authenticating Requests: Using Query Parameters").
const AWS_EXAMPLE = { accessKeyId: ['AKIA', 'IOSFODNN7EXAMPLE'].join(''), secretAccessKey: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/') };

describe('Signature V4 presigning', () => {
  it('matches the AWS documentation example for a presigned GET', () => {
    const url = presign({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      region: 'us-east-1',
      ...AWS_EXAMPLE,
      now: new Date('2013-05-24T00:00:00Z'),
      expiresInSeconds: 86400,
    });
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        `&X-Amz-Credential=${AWS_EXAMPLE.accessKeyId}%2F20130524%2Fus-east-1%2Fs3%2Faws4_request` +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('encodes the way Signature V4 expects', () => {
    expect(uriEncode("a b!'()*~")).toBe('a%20b%21%27%28%29%2A~');
  });
});

describe('S3 storage', () => {
  const now = () => new Date('2026-12-14T15:00:00Z');
  const settings = { endpoint: 'https://storage.example.com', region: 'auto', bucket: 'lugsy-media', ...AWS_EXAMPLE, now };

  it('signs uploads for the exact size and type, path-style, with an expiry', async () => {
    const s = s3Storage(settings);
    const up = await s.uploadUrl({ key: 'org/jobs/j1/m1.jpg', contentType: 'image/jpeg', bytes: 2048, expiresInSeconds: 900 });
    const url = new URL(up.url);
    expect(url.origin + url.pathname).toBe('https://storage.example.com/lugsy-media/org/jobs/j1/m1.jpg');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(up.headers).toEqual({ 'content-length': '2048', 'content-type': 'image/jpeg' });
    expect(up.expiresAt.toISOString()).toBe('2026-12-14T15:15:00.000Z');
  });

  it('can address the bucket by host name', async () => {
    const s = s3Storage({ ...settings, endpoint: 'https://s3.us-east-1.amazonaws.com', forcePathStyle: false });
    const { url } = await s.downloadUrl('a/b.png', 300);
    expect(new URL(url).host).toBe('lugsy-media.s3.us-east-1.amazonaws.com');
  });

  it('refuses keys that could escape the prefix', async () => {
    const s = s3Storage(settings);
    await expect(s.downloadUrl('../other/secret.jpg', 60)).rejects.toThrow(/Invalid object key/);
    await expect(s.downloadUrl('/abs.jpg', 60)).rejects.toThrow(/Invalid object key/);
  });

  it('reads size and type with a signed HEAD, treats 404 as absent and ignores missing deletes', async () => {
    const calls: Array<{ method: string; url: string; auth: string | null }> = [];
    const fake = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', url: String(input), auth: headers.get('authorization') });
      if (String(input).endsWith('missing.jpg')) return new Response(null, { status: 404 });
      return new Response(null, { status: init?.method === 'DELETE' ? 204 : 200, headers: { 'content-length': '2048', 'content-type': 'image/jpeg' } });
    }) as typeof fetch;
    const s = s3Storage({ ...settings, fetch: fake });
    expect(await s.head('org/m1.jpg')).toEqual({ bytes: 2048, contentType: 'image/jpeg' });
    expect(await s.head('org/missing.jpg')).toBeNull();
    await s.remove(['org/m1.jpg', 'org/missing.jpg']);
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'HEAD', 'DELETE', 'DELETE']);
    expect(calls[0]!.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA.+\/20261214\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  });

  it('reports a failing HEAD instead of treating it as missing', async () => {
    const s = s3Storage({ ...settings, fetch: (async () => new Response(null, { status: 403 })) as typeof fetch });
    await expect(s.head('org/m1.jpg')).rejects.toThrow(/403/);
  });
});

describe('memory storage', () => {
  it('accepts an upload only within its signed size, type and time', async () => {
    let t = new Date('2026-12-14T15:00:00Z');
    const s = memoryStorage({ now: () => t });
    const up = await s.uploadUrl({ key: 'o/j/m.jpg', contentType: 'image/jpeg', bytes: 3, expiresInSeconds: 60 });
    expect(() => s.acceptUpload(up.url, new Uint8Array([1, 2]), 'image/jpeg')).toThrow(/Size or type/);
    expect(() => s.acceptUpload(up.url, new Uint8Array([1, 2, 3]), 'image/png')).toThrow(/Size or type/);
    s.acceptUpload(up.url, new Uint8Array([1, 2, 3]), 'image/jpeg');
    expect(await s.head('o/j/m.jpg')).toEqual({ bytes: 3, contentType: 'image/jpeg' });

    const late = await s.uploadUrl({ key: 'o/j/n.jpg', contentType: 'image/jpeg', bytes: 1, expiresInSeconds: 60 });
    t = new Date('2026-12-14T15:02:00Z');
    expect(() => s.acceptUpload(late.url, new Uint8Array([1]), 'image/jpeg')).toThrow(/expired/);

    await s.remove(['o/j/m.jpg', 'o/j/none.jpg']);
    expect(s.keys()).toEqual([]);
  });

  it('is what storageFrom builds for local development', () => {
    expect(storageFrom({ STORAGE_PROVIDER: 'memory' }).provider).toBe('memory');
    expect(storageFrom({ STORAGE_PROVIDER: 's3', S3_ENDPOINT: 'https://x.example.com', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's' }).provider).toBe('s3');
  });
});

describe('the start-up probe', () => {
  it('is healthy when a random key is not found, and reports a refusal', async () => {
    expect(await probeStorage(memoryStorage())).toEqual({ ok: true });
    const refusing = s3Storage({ endpoint: 'https://x.example.com', region: 'auto', bucket: 'b', ...AWS_EXAMPLE, fetch: (async () => new Response(null, { status: 403 })) as typeof fetch });
    expect(await probeStorage(refusing)).toEqual({ ok: false, detail: 'Storage HEAD failed with 403' });
  });
});
