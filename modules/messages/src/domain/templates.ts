import type { MessageKind } from '@lugsy/contracts';

/*
 * The words of every message (ADR 0028). Pure: the same facts always give the same text, and nothing
 * here reads the clock or the database. Texts stay in plain characters (no curly quotes or dashes) so
 * an SMS fits one 160-character segment where it can; every text ends with how to stop texts.
 */

export interface MessageFacts {
  companyName: string;
  timeZone: string;
  /** The customer's first name, or null (erased customers are never messaged). */
  firstName: string | null;
  window: { start: string; end: string } | null;
  technicianFirstName: string | null;
  trackUrl: string | null;
}

export interface InvitationFacts {
  companyName: string;
  invitedByName: string;
  email: string;
  roleNames: string[];
  expiresAt: string;
  timeZone: string;
  staffAppUrl: string;
}

export interface Rendered {
  subject: string;
  text: string;
  html: string;
  /** Null for kinds that are never texted. */
  sms: string | null;
}

const STOP = 'Reply STOP to stop texts.';

/** "Mon, Dec 14, 8-10 AM" in the company's time zone. */
export function windowText(w: { start: string; end: string }, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(new Date(w.start));
  const parts = (iso: string) => {
    const p = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).formatToParts(new Date(iso));
    const get = (t: string) => p.find((x) => x.type === t)?.value ?? '';
    return { time: get('minute') === '00' ? get('hour') : `${get('hour')}:${get('minute')}`, period: get('dayPeriod') };
  };
  const a = parts(w.start);
  const b = parts(w.end);
  return a.period === b.period ? `${day}, ${a.time}-${b.time} ${b.period}` : `${day}, ${a.time} ${a.period}-${b.time} ${b.period}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A plain, accessible email: the company's name on top, the message, one button. */
function page(o: { company: string; heading: string; paragraphs: string[]; button?: { label: string; url: string } | undefined; footer: string }): string {
  const button = o.button
    ? `<p style="margin:24px 0"><a href="${esc(o.button.url)}" style="background:#0750C6;color:#ffffff;text-decoration:none;font-weight:700;padding:14px 22px;border-radius:12px;display:inline-block">${esc(o.button.label)}</a></p>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(o.heading)}</title></head>
<body style="margin:0;background:#F4F3EE;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#112842">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#112842;color:#ffffff;padding:18px 24px;font-weight:700;font-size:18px">${esc(o.company)}</td></tr>
<tr><td style="padding:24px">
<h1 style="font-size:22px;margin:0 0 12px">${esc(o.heading)}</h1>
${o.paragraphs.map((p) => `<p style="font-size:16px;line-height:1.5;margin:0 0 12px">${esc(p)}</p>`).join('\n')}
${button}
</td></tr>
<tr><td style="padding:16px 24px;color:#5B6068;font-size:13px;border-top:1px solid #E2E0D8">${esc(o.footer)}</td></tr>
</table></td></tr></table></body></html>`;
}

function textBody(paragraphs: string[], link?: { label: string; url: string }, footer?: string): string {
  return [...paragraphs, ...(link ? [`${link.label}: ${link.url}`] : []), ...(footer ? ['', footer] : [])].join('\n\n');
}

const footerFor = (company: string) => `Sent by LUGSY for ${company} about your appointment.`;

export function renderCustomerMessage(kind: Exclude<MessageKind, 'staff_invitation'>, f: MessageFacts): Rendered {
  const hi = f.firstName ? `Hi ${f.firstName},` : 'Hi,';
  const when = f.window ? windowText(f.window, f.timeZone) : null;
  const track = f.trackUrl ? { label: 'Track your appointment', url: f.trackUrl } : undefined;
  const footer = footerFor(f.companyName);
  const c = f.companyName;

  const build = (subject: string, heading: string, paragraphs: string[], sms: string | null, link = track): Rendered => ({
    subject,
    text: textBody([hi, ...paragraphs], link, footer),
    html: page({ company: c, heading, paragraphs: [hi, ...paragraphs], button: link, footer }),
    sms,
  });

  switch (kind) {
    case 'booking_confirmed':
      return build(
        `You're booked with ${c}`,
        "You're booked",
        [`Your tire appointment with ${c} is ${when ?? 'booked'}.`, "We'll let you know when your technician is on the way."],
        `${c}: you're booked for ${when ?? 'your appointment'}.${f.trackUrl ? ` Track it: ${f.trackUrl}` : ''} ${STOP}`,
      );
    case 'booking_moved':
      return build(
        `Your appointment with ${c} has moved`,
        'Your appointment has moved',
        [`Your tire appointment with ${c} is now ${when ?? 'at a new time'}.`, 'If this time does not work for you, contact us.'],
        `${c}: your appointment moved to ${when ?? 'a new time'}.${f.trackUrl ? ` ${f.trackUrl}` : ''} ${STOP}`,
      );
    case 'on_the_way': {
      const who = f.technicianFirstName ?? 'Your technician';
      return build(
        `${who} is on the way`,
        `${who} is on the way`,
        [`${who} from ${c} is heading to you now.`, 'Follow the van on the map until they arrive.'],
        `${c}: ${who} is on the way.${f.trackUrl ? ` Follow along: ${f.trackUrl}` : ''} ${STOP}`,
        f.trackUrl ? { label: 'Follow your technician', url: f.trackUrl } : undefined,
      );
    }
    case 'job_done':
      return build(
        `Your tires are done`,
        'All done',
        [`Your new tires are on. Thank you for choosing ${c}.`, 'Your receipt follows once payment is taken.'],
        `${c}: your tires are done. Thank you! ${STOP}`,
        undefined,
      );
    case 'booking_cancelled':
      return build(
        `Your appointment with ${c} was cancelled`,
        'Your appointment was cancelled',
        [`Your tire appointment${when ? ` for ${when}` : ''} with ${c} was cancelled.`, `If you did not expect this, contact ${c}.`],
        `${c}: your appointment${when ? ` for ${when}` : ''} was cancelled. ${STOP}`,
        undefined,
      );
  }
}

export function renderInvitation(f: InvitationFacts): Rendered {
  const expires = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', timeZone: f.timeZone }).format(new Date(f.expiresAt));
  const roles = f.roleNames.length > 0 ? ` as ${f.roleNames.join(' and ').toLowerCase()}` : '';
  const paragraphs = [
    `${f.invitedByName} invited you to join ${f.companyName} on LUGSY${roles}.`,
    `Open LUGSY, then sign in or create an account with this email address (${f.email}) to accept.`,
    `The invitation is open until ${expires}.`,
  ];
  const link = { label: 'Open LUGSY', url: f.staffAppUrl };
  const footer = 'If you were not expecting this, you can ignore it.';
  return {
    subject: `${f.invitedByName} invited you to ${f.companyName} on LUGSY`,
    text: textBody(paragraphs, link, footer),
    html: page({ company: f.companyName, heading: `Join ${f.companyName}`, paragraphs, button: link, footer }),
    sms: null,
  };
}
