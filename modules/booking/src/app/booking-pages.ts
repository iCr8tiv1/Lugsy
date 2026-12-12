import type { z } from 'zod';
import { BookingPageSettings, type BookingPage, type SetBookingPageRequest } from '@lugsy/contracts';
import { emit, type Tx } from '@lugsy/core';

/*
 * Each organization's public booking page: its address and how it offers time. The settings are data
 * the organization edits (rule 5); defaults fill anything not yet set.
 */

type Row = { slug: string; enabled: boolean; settings: unknown; updated_at: Date; version: number };
const COLUMNS = 'slug, enabled, settings, updated_at, version';
const toPage = (r: Row): BookingPage => ({
  ...BookingPageSettings.parse(r.settings ?? {}),
  slug: r.slug,
  enabled: r.enabled,
  updatedAt: r.updated_at.toISOString(),
  version: r.version,
});

export async function getBookingPage(tx: Tx): Promise<BookingPage | null> {
  const { rows } = await tx.query<Row>(`select ${COLUMNS} from booking.booking_pages`);
  return rows[0] ? toPage(rows[0]) : null;
}

export type SetPageResult =
  | { ok: true; page: BookingPage }
  | { ok: false; reason: 'slug_taken' | 'version_required' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number };

export async function setBookingPage(tx: Tx, input: z.output<typeof SetBookingPageRequest>): Promise<SetPageResult> {
  const { slug, enabled, version, ...rest } = input;
  const settings = JSON.stringify(BookingPageSettings.parse(rest));
  const existing = await tx.query<{ version: number }>('select version from booking.booking_pages for update');
  const current = existing.rows[0];
  let rows: Row[];
  try {
    if (!current) {
      ({ rows } = await tx.query<Row>(
        `insert into booking.booking_pages (org_id, slug, enabled, settings) values ((select core.current_org_id()), $1, $2, $3::jsonb) returning ${COLUMNS}`,
        [slug, enabled, settings],
      ));
    } else {
      if (version === undefined) return { ok: false, reason: 'version_required' };
      if (version !== current.version) return { ok: false, reason: 'version_conflict', currentVersion: current.version };
      ({ rows } = await tx.query<Row>(`update booking.booking_pages set slug = $1, enabled = $2, settings = $3::jsonb returning ${COLUMNS}`, [slug, enabled, settings]));
    }
  } catch (e) {
    // Another organization already uses the address. The unique index decides, so a race cannot slip past.
    if ((e as { code?: string }).code === '23505') return { ok: false, reason: 'slug_taken' };
    throw e;
  }
  const page = toPage(rows[0] as Row);
  await emit(tx, 'booking.page_updated', { type: 'booking_page', id: await currentOrg(tx) }, { slug: page.slug, enabled: page.enabled });
  return { ok: true, page };
}

async function currentOrg(tx: Tx): Promise<string> {
  const { rows } = await tx.query<{ id: string }>('select core.current_org_id() as id');
  return rows[0]?.id ?? '';
}

/**
 * The organization behind an enabled booking page, or null. Runs with no organization selected; the
 * database function answers only this question.
 */
export async function orgForBookingPage(tx: Tx, slug: string): Promise<string | null> {
  const { rows } = await tx.query<{ org_id: string | null }>('select booking.org_for_page($1) as org_id', [slug]);
  return rows[0]?.org_id ?? null;
}
