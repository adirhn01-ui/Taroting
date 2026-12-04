// The geometry of a Cut out outline (0.9.7), shared by both editors, the cut
// gesture and both exports: turning points into the stored form and back,
// thinning a freehand line, the path every surface draws, and whether a point
// is inside. An outline lives in its cut box's own unit square, so moving,
// resizing, squishing or turning a piece never rewrites it.
//
// No DOM (only atob / btoa), so it runs in node tests. Loaded lazily
// everywhere: only when a shaped cut exists or Cut out is picked. A rectangle
// needs none of it (`shape` absent → the box).

import type { CutBox, CutShape } from "./types";

export type { CutBox } from "./types";

/** A finished outline as a gesture makes it. `box` is its tight box in the
 *  target's space, inside the target; `shape` absent = the box (rectangle). */
export interface CutOutline {
  box: CutBox;
  shape?: CutShape;
}

/** The fill rule of every cut, on screen and in exports. */
export const CUT_FILL_RULE: "nonzero" | "evenodd" = "nonzero";
export const CUT_MIN_CSS = 4;
export const LASSO_TOLERANCE_CSS = 0.75;
export const CORNER_TURN = 1.75;

/* ---- encode / decode ---- */

/** u, v pairs in [0, 1] (n points, n >= 3) → `p`. Values clamped, rounded to 1/65535. */
export function encodeOutline(_uv: ArrayLike<number>, _n: number): string {
  return "";
}

/** `p` → u, v pairs in [0, 1] (Float64Array, length 2n), or null when `p`
 *  fails the stored form's checks. Cached per string is NOT possible; callers
 *  use the per-shape caches below. */
export function decodeOutline(_p: string): Float64Array | null {
  return null;
}

/* ---- building (the gesture's) ---- */

/** A rectangle or ellipse from a box already clamped and checked. */
export function outlineFromBox(kind: "rect" | "ellipse", box: CutBox): CutOutline {
  return kind === "rect" ? { box } : { box, shape: { k: "ellipse" } };
}

/** A polygon or lasso from local points (x, y pairs; n of them; the ring is
 *  closed implicitly). Lasso: thinned with `tol` local units; polygon: `tol`
 *  0, consecutive duplicates and a last point equal to the first removed. The
 *  tight box of the result; points normalised into it. Null when fewer than 3
 *  distinct points remain or the box has a zero side. */
export function outlineFromPoints(_kind: "lasso" | "polygon", _pts: ArrayLike<number>, _n: number, _tol: number): CutOutline | null {
  return null;
}

/** Closed RDP over the first n points; returns kept x, y pairs. */
export function thinClosed(_pts: ArrayLike<number>, _n: number, _tol: number, _maxPoints?: number): Float64Array {
  return new Float64Array(0);
}

/** Is it enough to cut? Both box sides >= minSide and, for a polygon or
 *  lasso, thickness (extent across the principal axis) >= minSide. Local units. */
export function enclosesEnough(_o: CutOutline, _minSide: number): boolean {
  return false;
}

/* ---- drawing ---- */

/** The command codes of `outlineCommands`. */
export const CMD_MOVE = 0, CMD_LINE = 1, CMD_CURVE = 2, CMD_CLOSE = 3;

/** The unit square, shared: never mutate it. */
const RECT_COMMANDS = new Float64Array([CMD_MOVE, 0, 0, CMD_LINE, 1, 0, CMD_LINE, 1, 1, CMD_LINE, 0, 1, CMD_CLOSE]);

/** Path commands in the unit square, flat:
 *  CMD_MOVE x y | CMD_LINE x y | CMD_CURVE x1 y1 x2 y2 x y | CMD_CLOSE.
 *  Rectangle for undefined. Cached per shape object (a WeakMap keyed by the
 *  CutShape: a mark spread on every move frame keeps the same object), and
 *  the rectangle and ellipse lists are shared constants: drawing a moved
 *  piece decodes nothing. Never empty; a bad `p` gives the rectangle.
 *  A lasso's curve is built from affine combinations of its points only, so
 *  it maps with them under the unit square's eight symmetries (a flip or a
 *  quarter turn of the points gives the same flip or turn of the curve): a
 *  piece cut on a turned or flipped photo keeps its exact edge. */
export function outlineCommands(_s: CutShape | undefined): Float64Array {
  return RECT_COMMANDS;
}

/** SVG path data of the outline mapped into box (x, y, w, h), numbers with
 *  `digits` decimals ("-0" never written). For a clipPath with
 *  clipPathUnits="objectBoundingBox" call with (0, 0, 1, 1, 5): it then
 *  follows any resize with no recompute. For a page-space fill, (a.x, a.y,
 *  a.w, a.h, 2) = render.ts's n2 precision. Only the unit-square result is
 *  cached; any other box is built fresh (callers cache). */
export function outlineSvgD(_s: CutShape | undefined, x: number, y: number, w: number, h: number, digits: number): string {
  const d = Math.min(Math.max(Math.trunc(digits) || 0, 0), 20);
  // `+ 0` turns a -0 left by the rounding into 0.
  const n = (v: number): string => String(Number(v.toFixed(d)) + 0);
  return `M${n(x)} ${n(y)}L${n(x + w)} ${n(y)}L${n(x + w)} ${n(y + h)}L${n(x)} ${n(y + h)}Z`;
}

/** What traceOutline draws on: a CanvasRenderingContext2D and a Path2D both fit. */
export interface OutlineSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void;
  closePath(): void;
}

/** Add the outline, mapped into (x, y, w, h), to `sink` (no beginPath, no fill). */
export function traceOutline(sink: OutlineSink, _s: CutShape | undefined, x: number, y: number, w: number, h: number): void {
  sink.moveTo(x, y);
  sink.lineTo(x + w, y);
  sink.lineTo(x + w, y + h);
  sink.lineTo(x, y + h);
  sink.closePath();
}

/* ---- queries ---- */

/** Is (u, v) of the unit square inside the outline (CUT_FILL_RULE)? Ellipse
 *  exact; polygon exact; lasso against its points' polygon (within the
 *  thinning tolerance of the drawn curve). O(n). The points come from the
 *  same per-shape-object decode cache as `outlineCommands`: one decode per
 *  shape object, never per call. */
export function insideOutline(_s: CutShape | undefined, u: number, v: number): boolean {
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}

/** The outline's own tight box in the unit square: [0, 0, 1, 1] for anything
 *  Taroting made (the curve is clamped into it); smaller for a hand-edited
 *  `p` that does not span its box. */
export function outlineBounds(_s: CutShape | undefined): [number, number, number, number] {
  return [0, 0, 1, 1];
}
