import { describe, expect, it } from 'vitest';
import { renderCustomerMessage, renderInvitation, windowText } from '../src/public';

const facts = {
  companyName: 'Bay Tire Co',
  timeZone: 'America/New_York',
  firstName: 'Maria',
  window: { start: '2026-12-14T13:00:00Z', end: '2026-12-14T15:00:00Z' },
  technicianFirstName: 'Alex',
  trackUrl: 'https://lugsy.app/t/AbCdEfGhIjKlMnOpQrStUvWxYz012345',
};

describe('message templates', () => {
  it('writes the window in the company time zone', () => {
    expect(windowText(facts.window, facts.timeZone)).toBe('Mon, Dec 14, 8-10 AM');
    expect(windowText({ start: '2026-12-14T16:30:00Z', end: '2026-12-14T18:00:00Z' }, facts.timeZone)).toBe('Mon, Dec 14, 11:30 AM-1 PM');
  });

  it('confirms a booking with the tracking link in email and text', () => {
    const r = renderCustomerMessage('booking_confirmed', facts);
    expect(r.subject).toBe("You're booked with Bay Tire Co");
    expect(r.text).toContain('Hi Maria,');
    expect(r.text).toContain('Mon, Dec 14, 8-10 AM');
    expect(r.html).toContain(`href="${facts.trackUrl}"`);
    expect(r.sms).toBe(`Bay Tire Co: you're booked for Mon, Dec 14, 8-10 AM. Track it: ${facts.trackUrl} Reply STOP to stop texts.`);
  });

  it('keeps every text to one plain-character segment for a typical company name', () => {
    for (const kind of ['booking_confirmed', 'booking_moved', 'on_the_way', 'job_done', 'booking_cancelled'] as const) {
      const sms = renderCustomerMessage(kind, facts).sms!;
      expect(sms.length, kind).toBeLessThanOrEqual(160);
      expect(sms, kind).toMatch(/^[\x20-\x7E]+$/);
      expect(sms, kind).toMatch(/Reply STOP to stop texts\.$/);
    }
  });

  it('names the technician on the way, and works without a name or a link', () => {
    expect(renderCustomerMessage('on_the_way', facts).subject).toBe('Alex is on the way');
    const bare = renderCustomerMessage('on_the_way', { ...facts, technicianFirstName: null, trackUrl: null, firstName: null });
    expect(bare.subject).toBe('Your technician is on the way');
    expect(bare.text.startsWith('Hi,')).toBe(true);
    expect(bare.html).not.toContain('<a ');
  });

  it('escapes names in the email', () => {
    const r = renderCustomerMessage('job_done', { ...facts, companyName: 'A&B <Tires>', firstName: '"Jo"' });
    expect(r.html).toContain('A&amp;B &lt;Tires&gt;');
    expect(r.html).toContain('&quot;Jo&quot;');
    expect(r.html).not.toContain('<Tires>');
  });

  it('invites staff by email only, with the address to sign in with', () => {
    const r = renderInvitation({ companyName: 'Bay Tire Co', invitedByName: 'Sam Ortiz', email: 'alex@example.com', roleNames: ['Technician'], expiresAt: '2026-12-21T12:00:00Z', timeZone: 'America/New_York', staffAppUrl: 'https://tech.lugsy.app' });
    expect(r.subject).toBe('Sam Ortiz invited you to Bay Tire Co on LUGSY');
    expect(r.text).toContain('as technician');
    expect(r.text).toContain('(alex@example.com)');
    expect(r.text).toContain('December 21');
    expect(r.sms).toBeNull();
  });
});
