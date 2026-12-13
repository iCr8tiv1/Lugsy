import { describe, expect, it } from 'vitest';
import { countdown, groupWindows, readEmail, readPhone, readTireSize, refusal, slugFrom } from '../src/booking/logic';

describe('the booking site', () => {
  it('finds the company from the page address, and ignores what is not a slug', () => {
    expect(slugFrom('/bay-tire', '')).toBe('bay-tire');
    expect(slugFrom('/', '#book/bay-tire')).toBe('bay-tire');
    expect(slugFrom('/', '')).toBeNull();
    expect(slugFrom('/index.html', '')).toBeNull();
    expect(slugFrom('/Bay_Tire', '')).toBeNull();
    expect(slugFrom('/-bay', '')).toBeNull();
  });

  it('reads tire sizes the way people type them', () => {
    expect(readTireSize('225/65r17')).toBe('225/65R17');
    expect(readTireSize(' 225 65 17 ')).toBe('225/65R17');
    expect(readTireSize('P225/65R17')).toBe('225/65R17');
    expect(readTireSize('lt265/70r17')).toBe('LT265/70R17');
    expect(readTireSize('245/40ZR18')).toBe('245/40ZR18');
    expect(readTireSize('33x12.50R15')).toBe('33x12.50R15');
    expect(readTireSize('225/65')).toBeNull();
    expect(readTireSize('Michelin')).toBeNull();
  });

  it('reads phone numbers and emails', () => {
    expect(readPhone('(813) 555-0142')).toBe('+18135550142');
    expect(readPhone('1 813 555 0142')).toBe('+18135550142');
    expect(readPhone('+44 20 7946 0958')).toBe('+442079460958');
    expect(readPhone('555-0142')).toBeNull();
    expect(readEmail('')).toBeUndefined();
    expect(readEmail('sam@mail.example')).toBe('sam@mail.example');
    expect(readEmail('sam@mail')).toBeNull();
  });

  it('groups times by day in the company’s time zone, in order', () => {
    const now = Date.parse('2026-03-05T15:00:00Z'); // 10:00 in New York
    const days = groupWindows(
      [
        { start: '2026-03-06T13:00:00Z', end: '2026-03-06T15:00:00Z' },
        { start: '2026-03-05T19:00:00Z', end: '2026-03-05T21:00:00Z' },
        { start: '2026-03-07T03:00:00Z', end: '2026-03-07T05:00:00Z' }, // 10 pm on the 6th in New York
        { start: '2026-03-09T14:00:00Z', end: '2026-03-09T16:00:00Z' },
      ],
      'America/New_York',
      now,
    );
    expect(days.map((d) => [d.label, d.windows.map((w) => w.label)])).toEqual([
      ['Today', ['2 pm – 4 pm']],
      ['Tomorrow', ['8 am – 10 am', '10 pm – 12 am']],
      ['Mon, Mar 9', ['10 am – 12 pm']],
    ]);
  });

  it('counts a hold down, and says where each refusal sends the customer', () => {
    expect(countdown('2026-03-05T15:05:07Z', Date.parse('2026-03-05T15:00:00Z'))).toBe('5:07');
    expect(countdown('2026-03-05T15:00:00Z', Date.parse('2026-03-05T15:00:00Z'))).toBeNull();
    expect(refusal('booking.price_changed', '').backTo).toBe('tires');
    expect(refusal('booking.window_unavailable', '').backTo).toBe('time');
    expect(refusal('booking.out_of_area', '').backTo).toBe('address');
    expect(refusal('something.else', 'Try again')).toEqual({ message: 'Try again', backTo: null });
  });
});
