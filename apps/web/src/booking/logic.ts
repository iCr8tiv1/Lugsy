/*
 * The booking site's rules that do not need a browser: reading what customers type, grouping times by
 * day, and what each refusal means for them. Pure, so it is tested on its own.
 */

/** The page address's booking slug: /<slug>, or #book/<slug> where paths are not available (previews). */
export function slugFrom(pathname: string, hash: string): string | null {
  const fromHash = /^#book\/([a-z0-9-]{3,40})$/.exec(hash)?.[1];
  if (fromHash) return fromHash;
  const segment = pathname.split('/').filter(Boolean).pop() ?? '';
  return /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(segment) && segment !== 'index' ? segment : null;
}

/**
 * Reads a tire size the way people type it: "225/65r17", "225 65 17", "P225/65R17", "lt265/70r17".
 * Returns the API's form (225/65R17, LT265/70R17) or null when it is not a size.
 */
export function readTireSize(raw: string): string | null {
  const s = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  const metric = /^(P|LT)?\s?(\d{3})\s?[/ -]?\s?(\d{2})\s?(Z?R|-|\s)?\s?(\d{2})$/.exec(s);
  if (metric) {
    const [, prefix, width, ratio, construction, rim] = metric;
    const z = construction?.startsWith('Z') ? 'Z' : '';
    // P-metric is the passenger default, so the API keeps it implicit; LT matters (load range).
    return `${prefix === 'LT' ? 'LT' : ''}${width}/${ratio}${z}R${rim}`;
  }
  const flotation = /^(\d{2})\s?X\s?(\d{1,2}\.\d{2})\s?R\s?(\d{2})\s?(LT)?$/.exec(s);
  if (flotation) return `${flotation[1]}x${flotation[2]}R${flotation[3]}${flotation[4] ?? ''}`;
  return null;
}

/** A US or international phone number in E.164 (+16175550123), or null. Ten digits are read as US. */
export function readPhone(raw: string): string | null {
  const digits = raw.replace(/[^\d+]/g, '');
  if (/^\+[1-9]\d{6,14}$/.test(digits)) return digits;
  const d = digits.replace(/\+/g, '');
  if (/^[2-9]\d{2}[2-9]\d{6}$/.test(d)) return `+1${d}`;
  if (/^1[2-9]\d{2}[2-9]\d{6}$/.test(d)) return `+${d}`;
  return null;
}

export function readEmail(raw: string): string | null | undefined {
  const s = raw.trim();
  if (!s) return undefined; // optional
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254 ? s : null;
}

export const money = (cents: number, currency: string) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: cents % 100 === 0 ? 0 : 2 }).format(cents / 100);

export interface DayOfWindows {
  /** YYYY-MM-DD in the company's time zone. */
  day: string;
  label: string;
  short: string;
  windows: Array<{ start: string; end: string; label: string }>;
}

const dayKey = (iso: string, timeZone: string) => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone }).format(new Date(iso));
const timeText = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso)).replace(':00', '').replace(' AM', ' am').replace(' PM', ' pm');

/** Windows grouped by day in the company's time zone, in order, labelled "Today", "Tomorrow" or "Fri, Mar 6". */
export function groupWindows(windows: ReadonlyArray<{ start: string; end: string }>, timeZone: string, nowMs: number): DayOfWindows[] {
  const today = dayKey(new Date(nowMs).toISOString(), timeZone);
  const tomorrow = dayKey(new Date(nowMs + 86_400_000).toISOString(), timeZone);
  const days = new Map<string, DayOfWindows>();
  for (const w of [...windows].sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
    const day = dayKey(w.start, timeZone);
    let d = days.get(day);
    if (!d) {
      const date = new Date(w.start);
      const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone }).format(date);
      const monthDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone }).format(date);
      const label = day === today ? 'Today' : day === tomorrow ? 'Tomorrow' : `${weekday}, ${monthDay}`;
      d = { day, label, short: day === today ? 'Today' : day === tomorrow ? 'Tmrw' : weekday, windows: [] };
      days.set(day, d);
    }
    d.windows.push({ ...w, label: `${timeText(w.start, timeZone)} – ${timeText(w.end, timeZone)}` });
  }
  return [...days.values()];
}

export function windowText(w: { start: string; end: string }, timeZone: string, nowMs: number): string {
  const d = groupWindows([w], timeZone, nowMs)[0];
  return d ? `${d.label} · ${d.windows[0]!.label}` : '';
}

/** "4:52" left on a hold, or null once it has run out. */
export function countdown(expiresAt: string, nowMs: number): string | null {
  const s = Math.floor((Date.parse(expiresAt) - nowMs) / 1000);
  if (s <= 0) return null;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Where the customer goes after a refusal, and what to tell them. */
export interface Refusal {
  message: string;
  /** The step to send them back to, or null to stay. */
  backTo: Step | null;
}

export type Step = 'vehicle' | 'tires' | 'address' | 'time' | 'details' | 'card' | 'done';
export const STEPS: ReadonlyArray<{ key: Step; label: string }> = [
  { key: 'vehicle', label: 'Vehicle' },
  { key: 'tires', label: 'Tires' },
  { key: 'address', label: 'Address' },
  { key: 'time', label: 'Time' },
  { key: 'details', label: 'Details' },
  { key: 'card', label: 'Card' },
];

export function refusal(code: string | undefined, fallback: string): Refusal {
  switch (code) {
    case 'booking.price_changed':
      return { message: 'Prices changed since you picked your tires. Here are the current prices.', backTo: 'tires' };
    case 'booking.window_unavailable':
    case 'booking.window_not_offered':
      return { message: 'Someone just took that time. Please pick another.', backTo: 'time' };
    case 'booking.out_of_area':
      return { message: 'That address is outside the area we serve.', backTo: 'address' };
    case 'booking.size_mismatch':
    case 'booking.offer_not_found':
      return { message: 'That tire is no longer available in your size. Please pick another.', backTo: 'tires' };
    case 'booking.too_many':
      return { message: 'Too many tries from this connection. Please wait a minute and try again.', backTo: null };
    case 'booking.not_accepting':
    case 'booking.page_not_found':
      return { message: 'This company is not taking online bookings right now.', backTo: null };
    case 'address.not_found':
      return { message: 'We could not find that address. Check the street and town.', backTo: 'address' };
    case 'maps.unavailable':
      return { message: 'Address lookup is not working right now. Please try again in a few minutes.', backTo: null };
    case 'booking.card_incomplete':
      return { message: 'The card has not been saved yet. Finish the card form, then try again.', backTo: null };
    default:
      return { message: fallback, backTo: null };
  }
}

/** What a failed booking's code means for the customer. */
export function failureText(code: string | null): string {
  switch (code) {
    case 'expired':
    case 'window_in_past':
      return 'The time was held for you for a few minutes and that hold ran out. Your card was not charged.';
    case 'price_changed':
      return 'Prices changed before the booking was finished, so it was not booked. Your card was not charged.';
    case 'card_removed':
    case 'removed':
      return 'The card could not be kept on file, so the booking was not finished. Your card was not charged.';
    default:
      return 'The booking could not be finished. Your card was not charged.';
  }
}
