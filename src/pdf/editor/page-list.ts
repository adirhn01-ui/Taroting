// A typed page list ("1, 3, 5-8") <-> page numbers. Pure, no DOM. The export
// dialog's one page field on both tabs reads it; the result is always in
// document order with no repeats (the rail is where pages are reordered).

export type PageListCheck = { ok: true; pages: number[] } | { ok: false; error: string };

export const NO_PAGES = "There are no pages to export.";
export const PAGES_EMPTY = "Enter the pages to export, such as 1, 3, 5-8.";

/** Shown text is the user's part, cut to 16 characters. */
export function pagesBadPart(part: string): string {
  const shown = part.length > 16 ? `${part.slice(0, 16)}…` : part;
  return `"${shown}" isn't a page number or a range like 5-8.`;
}
export function rangeOutside(count: number): string {
  return count === 1 ? "This document has only 1 page." : `Pages go from 1 to ${count}.`;
}
export function pageOutside(n: number, count: number): string {
  return `There's no page ${n}. ${rangeOutside(count)}`;
}

/** Any dash or minus sign reads as a hyphen: U+2010..U+2015 (hyphen, en and
 *  em dashes…) and U+2212 (minus). Escaped so no look-alike dash hides here. */
const DASHES = /[\u2010-\u2015\u2212]/g;

/** "1, 3, 5-8" → [1, 3, 5, 6, 7, 8] (1-based, ascending, distinct). The first
 *  bad part, in typed order, is the error. The field has no length limit, so
 *  the work stays linear in the text and the page count whatever is pasted:
 *  whitespace runs are folded to one space before the dash rule (a bare
 *  `\s*-\s*` backtracks over a long run of spaces), and each range costs two
 *  writes into a difference array rather than one write per page. */
export function parsePageList(raw: string, count: number): PageListCheck {
  if (!(count >= 1)) return { ok: false, error: NO_PAGES };
  const s = raw.replace(DASHES, "-").replace(/\s+/g, " ").replace(/ ?- ?/g, "-");
  const parts = s.split(/[\s,;]+/).filter(Boolean);
  if (parts.length === 0) return { ok: false, error: PAGES_EMPTY };
  // bounded by the document: "1-999999" is refused before anything is marked
  const diff = new Int32Array(count + 2);
  for (const part of parts) {
    const m = /^(\d{1,6})(?:-(\d{1,6}))?$/.exec(part);
    if (!m) return { ok: false, error: pagesBadPart(part) };
    const a = Number(m[1]);
    const b = m[2] === undefined ? a : Number(m[2]);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    if (lo < 1) return { ok: false, error: pageOutside(lo, count) };
    if (hi > count) return { ok: false, error: pageOutside(hi, count) };
    diff[lo]!++;
    diff[hi + 1]!--;
  }
  const pages: number[] = [];
  let run = 0;
  for (let n = 1; n <= count; n++) {
    run += diff[n]!;
    if (run > 0) pages.push(n);
  }
  return { ok: true, pages };
}

/** [1, 3, 5, 6, 7, 8] → "1, 3, 5-8" (sorted and de-duped first; a run of two
 *  or more is "a-b"; [] → ""). */
export function formatPageList(pages: readonly number[]): string {
  const list = [...new Set(pages)].filter((n) => Number.isInteger(n)).sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < list.length; ) {
    let j = i;
    while (j + 1 < list.length && list[j + 1] === list[j]! + 1) j++;
    out.push(j > i ? `${list[i]}-${list[j]}` : String(list[i]));
    i = j + 1;
  }
  return out.join(", ");
}
