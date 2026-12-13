import type { Message, MessageChannel, MessageKind } from '@lugsy/contracts';
import { getCustomer } from '@lugsy/booking';
import { emit, invitationForMessage, listRoles, memberDisplayName, organizationProfile, type Tx } from '@lugsy/core';
import { trackingFacts, trackingLinkFor } from '@lugsy/jobs';
import { TemporaryDeliveryError, type Delivery, type MessageChannels, type MessageLinks } from '../domain/channels';
import { renderCustomerMessage, renderInvitation, type Rendered } from '../domain/templates';

/*
 * Sends a message for an event and records it (ADR 0028). Each (event, kind, channel) is recorded once:
 * a redelivered event finds its row and sends nothing. The provider also gets an idempotency key made
 * from the same three, so a send whose transaction rolled back is dropped by the provider when retried.
 *
 * A provider that cannot take the message right now throws TemporaryDeliveryError; the consumer lets
 * it propagate, nothing is recorded, and the relay retries the event later.
 */

type CustomerKind = Exclude<MessageKind, 'staff_invitation'>;
type SkipReason = 'no_address' | 'no_consent' | 'customer_erased' | 'not_configured' | 'not_applicable' | 'outdated';

/** Which kinds carry the tracking link. */
const WITH_LINK: ReadonlySet<CustomerKind> = new Set(['booking_confirmed', 'booking_moved', 'on_the_way']);

export interface SendReport {
  email: Message['status'] | 'already';
  sms: Message['status'] | 'already';
}

async function already(tx: Tx, eventId: string, kind: MessageKind, channel: MessageChannel): Promise<boolean> {
  const { rows } = await tx.query('select 1 from messages.messages where source_event_id = $1 and kind = $2 and channel = $3', [eventId, kind, channel]);
  return rows.length > 0;
}

async function record(
  tx: Tx,
  m: { eventId: string; kind: MessageKind; channel: MessageChannel; customerId?: string | null; jobId?: string | null; invitationId?: string | null },
  outcome: { status: 'sent'; delivery: Extract<Delivery, { ok: true }> } | { status: 'failed'; delivery: Extract<Delivery, { ok: false }> } | { status: 'skipped'; reason: SkipReason },
): Promise<Message['status']> {
  const provider = outcome.status === 'skipped' ? null : outcome.delivery.provider;
  const ref = outcome.status === 'sent' ? outcome.delivery.ref : null;
  const error = outcome.status === 'failed' ? outcome.delivery.code.slice(0, 80) : null;
  const reason = outcome.status === 'skipped' ? outcome.reason : null;
  const { rows } = await tx.query<{ id: string }>(
    `insert into messages.messages (org_id, source_event_id, kind, channel, customer_id, job_id, invitation_id, status, skip_reason, provider, provider_ref, error_code)
     values ((select core.current_org_id()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     returning id`,
    [m.eventId, m.kind, m.channel, m.customerId ?? null, m.jobId ?? null, m.invitationId ?? null, outcome.status, reason, provider, ref, error],
  );
  const id = rows[0]!.id;
  await emit(tx, outcome.status === 'sent' ? 'message.sent' : 'message.not_sent', { type: 'message', id }, {
    messageId: id,
    kind: m.kind,
    channel: m.channel,
    status: outcome.status,
    jobId: m.jobId ?? null,
    reason: reason ?? error,
  });
  return outcome.status;
}

function settle(d: Delivery): { status: 'sent'; delivery: Extract<Delivery, { ok: true }> } | { status: 'failed'; delivery: Extract<Delivery, { ok: false }> } {
  if (d.ok) return { status: 'sent', delivery: d };
  if (!d.permanent) throw new TemporaryDeliveryError(d.provider, d.code);
  return { status: 'failed', delivery: d };
}

const key = (eventId: string, kind: MessageKind, channel: MessageChannel) => `lugsy-${eventId}-${kind}-${channel}`;
const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? null;

/**
 * Whether the message is still true when the event is handled. Events can arrive late (a backlog, a
 * retry): an "on the way" text after the job is done, or a confirmation of a window that has since
 * moved, would mislead. Those are recorded as skipped, outdated.
 */
export function stillCurrent(kind: CustomerKind, job: { status: string; window: { start: string; end: string } }, at: { now: Date; windowStart?: string | undefined }): boolean {
  const finished = ['installed', 'paid', 'closed', 'cancelled', 'failed'].includes(job.status);
  switch (kind) {
    case 'booking_confirmed':
      return !finished && Date.parse(job.window.end) > at.now.getTime();
    case 'booking_moved':
      return !finished && Date.parse(job.window.end) > at.now.getTime() && (!at.windowStart || Date.parse(at.windowStart) === Date.parse(job.window.start));
    case 'on_the_way':
      return job.status === 'en_route';
    case 'job_done':
      return ['installed', 'paid', 'closed'].includes(job.status);
    case 'booking_cancelled':
      return job.status === 'cancelled';
  }
}

/** A message to a job's customer, by email and, if they agreed to texts, by SMS. */
export async function sendJobMessage(
  tx: Tx,
  channels: MessageChannels,
  links: MessageLinks,
  m: { eventId: string; kind: CustomerKind; jobId: string; now: Date; windowStart?: string | undefined },
): Promise<SendReport | null> {
  const job = await trackingFacts(tx, m.jobId);
  const org = await organizationProfile(tx);
  if (!job || !org) return null;
  const done = { email: await already(tx, m.eventId, m.kind, 'email'), sms: await already(tx, m.eventId, m.kind, 'sms') };
  if (done.email && done.sms) return { email: 'already', sms: 'already' };

  const customer = await getCustomer(tx, job.customerId);
  const base = { eventId: m.eventId, kind: m.kind, customerId: job.customerId, jobId: m.jobId };
  const report: SendReport = { email: 'already', sms: 'already' };
  if (!stillCurrent(m.kind, job, m)) {
    if (!done.email) report.email = await record(tx, { ...base, channel: 'email' }, { status: 'skipped', reason: 'outdated' });
    if (!done.sms) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'outdated' });
    return report;
  }

  let rendered: Rendered | null = null;
  const render = async () => {
    if (rendered) return rendered;
    const token = WITH_LINK.has(m.kind) ? await trackingLinkFor(tx, m.jobId) : null;
    const tech = m.kind === 'on_the_way' && job.assignedUserId ? await memberDisplayName(tx, job.assignedUserId) : null;
    rendered = renderCustomerMessage(m.kind, {
      companyName: org.name,
      timeZone: org.timeZone,
      firstName: customer ? firstName(customer.name) : null,
      window: job.window,
      technicianFirstName: tech ? firstName(tech) : null,
      trackUrl: token ? links.track(token) : null,
    });
    return rendered;
  };

  if (!done.email) {
    const email = customer?.email ?? null;
    if (!customer || customer.erasedAt) report.email = await record(tx, { ...base, channel: 'email' }, { status: 'skipped', reason: 'customer_erased' });
    else if (!email) report.email = await record(tx, { ...base, channel: 'email' }, { status: 'skipped', reason: 'no_address' });
    else if (!channels.email) report.email = await record(tx, { ...base, channel: 'email' }, { status: 'skipped', reason: 'not_configured' });
    else {
      const r = await render();
      const d = await channels.email.send({ to: email, senderName: org.name, subject: r.subject, text: r.text, html: r.html, idempotencyKey: key(m.eventId, m.kind, 'email') });
      report.email = await record(tx, { ...base, channel: 'email' }, settle(d));
    }
  }

  if (!done.sms) {
    const phone = customer?.phone ?? null;
    if (!customer || customer.erasedAt) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'customer_erased' });
    else if (!phone) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'no_address' });
    else if (!customer.textsOk) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'no_consent' });
    else if (!channels.sms) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'not_configured' });
    else {
      const r = await render();
      if (!r.sms) report.sms = await record(tx, { ...base, channel: 'sms' }, { status: 'skipped', reason: 'not_applicable' });
      else {
        const d = await channels.sms.send({ to: phone, text: r.sms, idempotencyKey: key(m.eventId, m.kind, 'sms') });
        report.sms = await record(tx, { ...base, channel: 'sms' }, settle(d));
      }
    }
  }
  return report;
}

/** The email to someone invited to join, sent once per invitation. Revoked or expired invitations get nothing. */
export async function sendInvitationEmail(
  tx: Tx,
  channels: MessageChannels,
  links: MessageLinks,
  m: { eventId: string; invitationId: string },
): Promise<Message['status'] | 'already' | 'closed' | null> {
  const invitation = await invitationForMessage(tx, m.invitationId);
  const org = await organizationProfile(tx);
  if (!invitation || !org) return null;
  if (invitation.status !== 'pending' || invitation.expired) return 'closed';
  if (await already(tx, m.eventId, 'staff_invitation', 'email')) return 'already';
  const base = { eventId: m.eventId, kind: 'staff_invitation' as const, channel: 'email' as const, invitationId: m.invitationId };
  if (!channels.email) return record(tx, base, { status: 'skipped', reason: 'not_configured' });
  const roles = await listRoles(tx);
  const r = renderInvitation({
    companyName: org.name,
    invitedByName: invitation.invitedByName,
    email: invitation.email,
    roleNames: invitation.roleKeys.map((k) => roles.find((x) => x.key === k)?.name ?? k),
    expiresAt: invitation.expiresAt,
    timeZone: org.timeZone,
    staffAppUrl: links.staffApp,
  });
  const d = await channels.email.send({ to: invitation.email, senderName: org.name, subject: r.subject, text: r.text, html: r.html, idempotencyKey: key(m.eventId, 'staff_invitation', 'email') });
  return record(tx, base, settle(d));
}

/** What a job's customer was sent, oldest first. */
export async function listJobMessages(tx: Tx, jobId: string): Promise<Message[]> {
  const { rows } = await tx.query<{ id: string; kind: MessageKind; channel: MessageChannel; status: Message['status']; skip_reason: string | null; error_code: string | null; created_at: Date }>(
    'select id, kind, channel, status, skip_reason, error_code, created_at from messages.messages where job_id = $1 order by created_at, id',
    [jobId],
  );
  return rows.map((r) => ({ id: r.id, kind: r.kind, channel: r.channel, status: r.status, skipReason: r.skip_reason, errorCode: r.error_code, createdAt: r.created_at.toISOString() }));
}
