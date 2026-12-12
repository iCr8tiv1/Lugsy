/**
 * Turns what a dispatcher types into the words to look up. Matches how migration 0008 splits a
 * customer into terms: words of the name (letters and digits), the email, and phone digits.
 * A phone-looking search ("(617) 555-0142") becomes one digits word.
 */
export function searchWords(search: string): string[] {
  const s = search.trim();
  if (/^[\d\s()+.-]+$/.test(s)) {
    const digits = s.replace(/\D/g, '');
    return digits.length >= 2 ? [digits] : [];
  }
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w.includes('@') ? w : w.replace(/[^\p{L}\p{N}]+/gu, '')))
    .filter((w) => w.length >= 2)
    .slice(0, 4);
}

/** [lo, hi) bounds so that every term starting with the word sorts inside them (byte order). */
export function prefixRange(word: string): [string, string] {
  const points = [...word];
  const last = points.pop();
  if (last === undefined) throw new Error('empty search word');
  return [word, points.join('') + String.fromCodePoint((last.codePointAt(0) ?? 0) + 1)];
}
