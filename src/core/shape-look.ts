// The 0.9.6 shape options (fill, dash, rounded corners, opacity) shared by the
// image editor, the PDF editor, the PDF export and both sanitizers. Pure.

import type { ShapeKind, ShapeLook } from "./types";

/** Dash pattern in stroke widths. Drawn with ROUND caps, a 2w dash reads as
 *  3w and a 3w gap as 2w. */
export const DASH_WIDTHS: readonly [number, number] = [2, 3];
/** The corner fraction the "Rounded corners" switch writes. */
export const ROUND_FRACTION = 0.15;
export const ROUND_MAX = 0.5;
const HEX = /^#[0-9a-f]{6}$/i;

export function dashPattern(w: number): [number, number] {
  return [DASH_WIDTHS[0] * w, DASH_WIDTHS[1] * w];
}
export function fillable(t: string): boolean {
  return t === "rect" || t === "ellipse";
}
/** An optional mark opacity (0.9.6: shapes, text boxes, pictures,
 *  signatures): a finite number below 1, clamped at 0; anything else is
 *  undefined (the key is left out, the mark kept, opaque). */
export function optOpacity(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return v >= 1 ? undefined : Math.max(v, 0);
}
/** The look fields of an untrusted shape `raw` of kind `t`, cleaned:
 *  o finite and < 1 → max(o, 0), else dropped (optOpacity);
 *  f a #rrggbb → lowercased, rect/ellipse only;
 *  d only when exactly `true`;
 *  r finite and > 0 → min(r, ROUND_MAX), rect only.
 *  Never throws; `{}` when nothing survives. */
export function cleanShapeLook(raw: Record<string, unknown>, t: string): ShapeLook {
  const out: ShapeLook = {};
  const o = optOpacity(raw.o);
  if (o !== undefined) out.o = o;
  const f = raw.f;
  if (fillable(t) && typeof f === "string" && HEX.test(f)) out.f = f.toLowerCase();
  if (raw.d === true) out.d = true;
  const r = raw.r;
  if (t === "rect" && typeof r === "number" && Number.isFinite(r) && r > 0) out.r = Math.min(r, ROUND_MAX);
  return out;
}
/** The fields a NEW shape gets from the tool state (defaults omitted). */
export function newShapeLook(t: ShapeKind, st: { opacity: number; fill: string | null; dashed: boolean; rounded: boolean }): ShapeLook {
  return cleanShapeLook({ o: st.opacity, f: st.fill ?? undefined, d: st.dashed || undefined, r: st.rounded ? ROUND_FRACTION : undefined }, t);
}
/** Corner radius in the shape's own units: r · min(|bx−ax|, |by−ay|); 0 when not a rounded rect. */
export function cornerRadius(s: { t: string; a: [number, number]; b: [number, number]; r?: number }): number {
  if (s.t !== "rect" || !(typeof s.r === "number" && s.r > 0)) return 0;
  return Math.min(s.r, ROUND_MAX) * Math.min(Math.abs(s.b[0] - s.a[0]), Math.abs(s.b[1] - s.a[1]));
}
/** Is (x, y) inside a FILLED rect/ellipse? (A rounded rect is tested as its box:
 *  a hit a hair outside a corner is harmless.) False for anything unfilled. */
export function insideFilled(s: { t: string; a: [number, number]; b: [number, number]; f?: string }, x: number, y: number): boolean {
  if (!s.f || !fillable(s.t)) return false;
  const x0 = Math.min(s.a[0], s.b[0]), x1 = Math.max(s.a[0], s.b[0]);
  const y0 = Math.min(s.a[1], s.b[1]), y1 = Math.max(s.a[1], s.b[1]);
  if (s.t === "rect") return x >= x0 && x <= x1 && y >= y0 && y <= y1;
  const rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
  if (!(rx > 0) || !(ry > 0)) return false;
  const dx = (x - (x0 + rx)) / rx, dy = (y - (y0 + ry)) / ry;
  return dx * dx + dy * dy <= 1;
}
