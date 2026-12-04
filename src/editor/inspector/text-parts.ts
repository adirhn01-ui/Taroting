// A part of a video text styled from the inspector (0.9.6). The text field is
// a <textarea>, so a "part" is its selection, in UTF-16 offsets: the unit the
// runs use. The selection is held while focus moves to a control (pressing a
// control rebuilds the section), and the controls then style that part.
//
// PURE: no DOM, no fonts runtime. Every write of `runs` goes through the run
// setters of core/gen-text-runs.ts.

import type { FontFamily, FontId } from "../../core/types";
import type { PdfResolvedStyle, PdfRunPatch } from "../../core/pdf-runs";
import {
  clearGenRunFields,
  genRuns,
  genSummary,
  styleGenRangeChecked,
  styleGenWhole,
  withGenText,
  type TextGen,
} from "../../core/gen-text-runs";
import { runsEqual } from "../../core/pdf-runs";

// The image editor's own strings, copied (the editor chunk may not import
// src/image); a test pins the copies to the originals.
export const TOO_MANY_STYLES = "This text has too many styles to add another";
export const RTL_RANGE_TITLE = "Styling part of right-to-left text is not available yet";

export const WHOLE_TEXT = "Whole text";
export const WHOLE_TEXT_TITLE = "Apply changes to the whole text";

/** The part of a text field the controls style. `text` is the field's value
 *  when it was taken: offsets are only good for that text. */
export interface HeldRange {
  mediaKey: string;
  text: string;
  s: number;
  e: number;
}

/** A whole-text change: the base fields a control sets. */
export interface WholePatch {
  font?: { legacy: FontFamily; fontId?: FontId };
  sizePx?: number;
  color?: string;
  bold?: boolean;
  italic?: boolean;
}

const EXCERPT_MAX = 24;

/** The note under the text field while a part is held. */
export function partNote(excerpt: string): string {
  return `Changes apply to the selected text: “${excerpt}”`;
}

/** Up to 24 code points of text.slice(s, e), with line breaks shown as spaces
 *  and "…" when longer. Never splits a surrogate pair. */
export function excerptOf(text: string, s: number, e: number): string {
  const lo = Math.max(0, Math.min(s, e));
  const hi = Math.min(text.length, Math.max(s, e));
  const points = Array.from(text.slice(lo, hi).replace(/\r\n|\r|\n/g, " "));
  return points.length > EXCERPT_MAX ? `${points.slice(0, EXCERPT_MAX).join("")}…` : points.join("");
}

/** Is `held` a usable part of the text field showing `mediaKey` with `value`?
 *  Its offsets, or null (another media, a text changed since, empty). */
export function heldFor(held: HeldRange | null, mediaKey: string, value: string): { s: number; e: number } | null {
  if (!held || held.mediaKey !== mediaKey || held.text !== value) return null;
  const { s, e } = held;
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e <= s || e > value.length) return null;
  return { s, e };
}

/** `cur` with its text replaced by the field's value, the runs following it.
 *  `cur` itself when the text is unchanged. */
export function textEdited(cur: TextGen, value: string): TextGen {
  return withGenText(cur, value);
}

/** The whole-text style: textEdited, then the patch on the base fields, then
 *  styleGenWhole (a changed field leaves every part). `cur` itself when
 *  nothing changes. The Impact / faces rule is left to measureTextWhenReady. */
export function styleWhole(cur: TextGen, value: string, patch: WholePatch): TextGen {
  const t = textEdited(cur, value);
  let next = t;
  const f = patch.font;
  if (f && (f.legacy !== next.fontFamily || f.fontId !== next.fontId)) {
    // a legacy font carries no fontId at all (as withFont stores it)
    const n: TextGen = { ...next, fontFamily: f.legacy };
    if (f.fontId === undefined) delete n.fontId;
    else n.fontId = f.fontId;
    next = n;
  }
  if (patch.sizePx !== undefined && patch.sizePx !== next.sizePx) next = { ...next, sizePx: patch.sizePx };
  if (patch.color !== undefined && patch.color !== next.color) next = { ...next, color: patch.color };
  if (patch.bold !== undefined && patch.bold !== next.bold) next = { ...next, bold: patch.bold };
  if (patch.italic !== undefined && patch.italic !== next.italic) next = { ...next, italic: patch.italic };
  return next === t ? t : styleGenWhole(next, t);
}

/** A part's style: textEdited, then styleGenRangeChecked. `refused`: the text
 *  would need more styles than it may hold. */
export function stylePart(
  cur: TextGen,
  value: string,
  range: { s: number; e: number },
  patch: PdfRunPatch,
): { gen: TextGen; refused: boolean } {
  return styleGenRangeChecked(textEdited(cur, value), range, patch);
}

/** A whole-text pick of the colour the text already has: textEdited, then
 *  every part's own colour goes, so the whole text shows that colour. `cur`
 *  itself when nothing changes. */
export function clearPartColors(cur: TextGen, value: string): TextGen {
  return clearGenRunFields(textEdited(cur, value), ["c"]);
}

/** Do `a` and `b` describe the same text? By value, whatever the key order:
 *  a pick followed by a pick back makes a new object equal to the old one. */
export function sameTextGen(a: TextGen, b: TextGen): boolean {
  if (a === b) return true;
  // every field but the runs is a plain value
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  const keys = (r: Record<string, unknown>): string[] => Object.keys(r).filter((k) => k !== "runs" && r[k] !== undefined);
  const ka = keys(ra);
  if (ka.length !== keys(rb).length) return false;
  for (const k of ka) if (ra[k] !== rb[k]) return false;
  return runsEqual(genRuns(a), genRuns(b));
}

/** What the controls show for a held part. */
export function partSummary(cur: TextGen, value: string, range: { s: number; e: number }): PdfResolvedStyle {
  return genSummary(textEdited(cur, value), range);
}
