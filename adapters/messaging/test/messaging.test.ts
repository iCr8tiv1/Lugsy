import { describe, expect, it } from 'vitest';
import { messagingFrom, recordingEmail, resendEmail, senderDisplayName } from '../src/index';

const email = { to: 'maria@example.com', senderName: 'Bay "Tire" <Co>', subject: 'Booked', text: 'Hi', html: '<p>Hi</p>', idempotencyKey: 'lugsy-e1-booking_confirmed-email' };

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('Resend email', () => {
  it('sends with the key, a safe sender name and both bodies', async () => {
    const { f, calls } = fakeFetch(200, { id: 're_123' });
    const r = await resendEmail({ apiKey: 'test-key', from: 'notify@lugsy.app', fetch: f }).send(email);
    expect(r).toEqual({ ok: true, provider: 'resend', ref: 're_123' });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    expect(headers['idempotency-key']).toBe(email.idempotencyKey);
    expect(headers.authorization).toBe('Bearer test-key');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: '"Bay Tire Co" <notify@lugsy.app>', to: ['maria@example.com'], subject: 'Booked', text: 'Hi', html: '<p>Hi</p>' });
  });

  it('treats a bad address as final and everything else as try again', async () => {
    for (const [status, permanent] of [[422, true], [400, true], [401, false], [429, false], [500, false], [409, false]] as const) {
      const { f } = fakeFetch(status, { name: 'some_error' });
      const r = await resendEmail({ apiKey: 'k', from: 'notify@lugsy.app', fetch: f }).send(email);
      expect(r, String(status)).toEqual({ ok: false, provider: 'resend', permanent, code: `${status}:some_error` });
    }
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    expect(await resendEmail({ apiKey: 'k', from: 'notify@lugsy.app', fetch: down }).send(email)).toMatchObject({ ok: false, permanent: false, code: 'network' });
  });
});

describe('recording senders and settings', () => {
  it('drop a repeated key like a real provider', async () => {
    const r = recordingEmail();
    await r.send(email);
    await r.send(email);
    expect(r.sent).toHaveLength(1);
  });

  it('build what the settings ask for', () => {
    expect(messagingFrom({ MESSAGING_EMAIL_PROVIDER: 'off', MESSAGING_SMS_PROVIDER: 'off' })).toEqual({ email: null, sms: null });
    const m = messagingFrom({ MESSAGING_EMAIL_PROVIDER: 'resend', MESSAGING_SMS_PROVIDER: 'test', RESEND_API_KEY: 'k', MESSAGING_EMAIL_FROM: 'notify@lugsy.app' });
    expect([m.email?.provider, m.sms?.provider]).toEqual(['resend', 'test']);
  });

  it('cleans sender names', () => {
    expect(senderDisplayName('  A\r\nB "C"  ')).toBe('A B C');
    expect(senderDisplayName('<>')).toBe('LUGSY');
  });
});
