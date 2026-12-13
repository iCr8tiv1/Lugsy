/*
 * What the messages module needs from a messaging provider. Business code never names one (rule 9):
 * the workers wire an adapter that matches these shapes.
 */

export interface OutboundEmail {
  to: string;
  /** Shown as the sender's name; the address is the platform's own. */
  senderName: string;
  replyTo?: string | undefined;
  subject: string;
  text: string;
  html: string;
  /** The same key always means the same message: providers drop a repeat. */
  idempotencyKey: string;
}

export interface OutboundSms {
  to: string;
  text: string;
  idempotencyKey: string;
}

/** permanent: the provider will never accept it (bad address, unsubscribed). Otherwise try again later. */
export type Delivery = { ok: true; provider: string; ref: string | null } | { ok: false; provider: string; permanent: boolean; code: string };

export interface MessageChannels {
  email: { send(m: OutboundEmail): Promise<Delivery> } | null;
  sms: { send(m: OutboundSms): Promise<Delivery> } | null;
}

/** Where links in messages point. */
export interface MessageLinks {
  /** The customer's tracking page for a token. */
  track(token: string): string;
  /** Where invited staff sign in and accept. */
  staffApp: string;
}

/** A provider could not take the message right now. The consumer throws it so the event is retried. */
export class TemporaryDeliveryError extends Error {
  constructor(readonly provider: string, readonly code: string) {
    super(`${provider} could not send right now (${code})`);
    this.name = 'TemporaryDeliveryError';
  }
}
