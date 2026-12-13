/**
 * Keyset paging for every list that grows (ADR 0032): a cursor is the last row's sort time and id,
 * opaque to clients. "After this row" is then one index range, however deep the page, unlike an
 * offset, which reads and throws away every earlier row.
 */
export const encodeCursor = (at: string, id: string): string => Buffer.from(JSON.stringify([at, id])).toString('base64url');

/** The cursor's time and id, or null for a missing or malformed cursor. */
export function decodeCursor(cursor: string | undefined): [string, string] | null {
  if (!cursor) return null;
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' && !Number.isNaN(Date.parse(v[0])) && /^[0-9a-f-]{36}$/i.test(v[1])) return [v[0], v[1]];
  } catch {
    /* fall through */
  }
  return null;
}
