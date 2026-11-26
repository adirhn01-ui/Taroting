// Which PDF marks have an opacity and what it is. Ink and highlights always
// carry `o`; text boxes, shapes, pictures and signatures carry it only below
// 1 (absent = opaque); whiteout (a cover) and a page picture (the page
// itself) never do. One rule for the panel, the page view and the export.

import type { PdfAnnot } from "../core/types";

const KINDS: ReadonlySet<PdfAnnot["t"]> = new Set(["ink", "highlight", "text", "line", "arrow", "rect", "ellipse", "image", "signature"]);

/** True when the mark kind takes an opacity (whiteout and page pictures do not). */
export function hasOpacity(a: PdfAnnot): boolean {
  return KINDS.has(a.t) && !(a.t === "image" && a.bg === true);
}

/** The mark's opacity in [0, 1]: absent, unreadable or a kind without one = 1. */
export function markOpacity(a: PdfAnnot): number {
  if (!hasOpacity(a)) return 1;
  const o = (a as { o?: unknown }).o;
  return typeof o === "number" && Number.isFinite(o) ? Math.min(Math.max(o, 0), 1) : 1;
}

/** A NEW optional-`o` mark's field: `{ o }` below 1, `{}` when opaque or unreadable. */
export function opacityField(o: number): { o?: number } {
  return typeof o === "number" && Number.isFinite(o) && o < 1 ? { o: Math.max(o, 0) } : {};
}
