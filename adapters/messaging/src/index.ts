/**
 * Email and SMS for LUGSY's messages (ADR 0028). Each sender takes one message with an idempotency key
 * and answers sent, refused for good (a bad address) or try again later (the provider is busy or down).
 *
 * - `resendEmail` sends through Resend's API, which drops a repeat of the same key for 24 hours.
 * - `recordingEmail` and `recordingSms` keep messages in memory: tests, local development and staging
 *   before a real provider is set up. Nothing leaves the process.
 *
 * A real SMS provider is added here when an organization turns texts on for customers.
 */

export interface Email {
  to: string;
  senderName: string;
  replyTo?: string | undefined;
  subject: string;
  text: string;
  html: string;
  idempotencyKey: string;
}

export interface Sms {
  to: string;
  text: string;
  idempotencyKey: string;
}

export type SendResult = { ok: true; provider: string; ref: string | null } | { ok: false; provider: string; permanent: boolean; code: string };

export interface EmailSender {
  readonly provider: string;
  send(m: Email): Promise<SendResult>;
}
export interface SmsSender {
  readonly provider: string;
  send(m: Sms): Promise<SendResult>;
}

/** A display name safe inside a From header: no quotes, angle brackets or line breaks. */
export function senderDisplayName(name: string): string {
  const clean = name.replace(/[\r\n]+/g, ' ').replace(/["<>\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 70);
  return clean || 'LUGSY';
}

export function resendEmail(o: { apiKey: string; from: string; fetch?: typeof fetch; baseUrl?: string }): EmailSender {
  const doFetch = o.fetch ?? fetch;
  const base = o.baseUrl ?? 'https://api.resend.com';
  return {
    provider: 'resend',
    async send(m) {
      let res: Response;
      try {
        res = await doFetch(`${base}/emails`, {
          method: 'POST',
          headers: { authorization: `Bearer ${o.apiKey}`, 'content-type': 'application/json', 'idempotency-key': m.idempotencyKey.slice(0, 256) },
          body: JSON.stringify({
            from: `"${senderDisplayName(m.senderName)}" <${o.from}>`,
            to: [m.to],
            subject: m.subject,
            text: m.text,
            html: m.html,
            ...(m.replyTo ? { reply_to: m.replyTo } : {}),
          }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        return { ok: false, provider: 'resend', permanent: false, code: 'network' };
      }
      const body = (await res.json().catch(() => ({}))) as { id?: string; name?: string };
      if (res.ok) return { ok: true, provider: 'resend', ref: body.id ?? null };
      const code = `${res.status}${body.name ? `:${body.name}` : ''}`.slice(0, 80);
      // A bad address or content is refused for good. A bad key, rate limit, clash on the key or outage
      // is retried: fixing the setting lets waiting messages go out instead of losing them.
      const permanent = res.status === 400 || res.status === 422;
      return { ok: false, provider: 'resend', permanent, code };
    },
  };
}

export interface Recorded<T> {
  sent: T[];
}

/** Keeps emails in memory. A repeat of a key is dropped, as a real provider would. */
export function recordingEmail(o: { refuse?: (m: Email) => SendResult | null } = {}): EmailSender & Recorded<Email> {
  const keys = new Set<string>();
  const sent: Email[] = [];
  return {
    provider: 'test',
    sent,
    async send(m) {
      const refused = o.refuse?.(m);
      if (refused) return refused;
      if (!keys.has(m.idempotencyKey)) {
        keys.add(m.idempotencyKey);
        sent.push(m);
      }
      return { ok: true, provider: 'test', ref: `test-${m.idempotencyKey}` };
    },
  };
}

export function recordingSms(o: { refuse?: (m: Sms) => SendResult | null } = {}): SmsSender & Recorded<Sms> {
  const keys = new Set<string>();
  const sent: Sms[] = [];
  return {
    provider: 'test',
    sent,
    async send(m) {
      const refused = o.refuse?.(m);
      if (refused) return refused;
      if (!keys.has(m.idempotencyKey)) {
        keys.add(m.idempotencyKey);
        sent.push(m);
      }
      return { ok: true, provider: 'test', ref: `test-${m.idempotencyKey}` };
    },
  };
}

export interface MessagingSettings {
  MESSAGING_EMAIL_PROVIDER: 'resend' | 'test' | 'off';
  MESSAGING_SMS_PROVIDER: 'test' | 'off';
  RESEND_API_KEY?: string | undefined;
  MESSAGING_EMAIL_FROM?: string | undefined;
}

/** The senders the settings ask for; null for a channel that is off. */
export function messagingFrom(s: MessagingSettings, o: { fetch?: typeof fetch } = {}): { email: EmailSender | null; sms: SmsSender | null } {
  const email =
    s.MESSAGING_EMAIL_PROVIDER === 'resend'
      ? resendEmail({ apiKey: s.RESEND_API_KEY!, from: s.MESSAGING_EMAIL_FROM!, ...(o.fetch ? { fetch: o.fetch } : {}) })
      : s.MESSAGING_EMAIL_PROVIDER === 'test'
        ? recordingEmail()
        : null;
  const sms = s.MESSAGING_SMS_PROVIDER === 'test' ? recordingSms() : null;
  return { email, sms };
}
