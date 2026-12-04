// The geometry of a Cut out outline (0.9.7), shared by both editors, the cut
// gesture and both exports: turning points into the stored form and back,
// thinning a freehand line, the path every surface draws, and whether a point
// is inside. An outline lives in its cut box's own unit square, so moving,
// resizing, squishing or turning a piece never rewrites it.
//
// No DOM (only atob / btoa), so it runs in node tests. Loaded lazily
// everywhere: only when a shaped cut exists or Cut out is picked. A rectangle
// needs none of it (`shape` absent → the box).
//
// Nothing here runs at rest: every function is called by a gesture, a draw or
// an export. What a drawn outline costs is paid once per shape object (one
// decode, one command list), kept in WeakMaps that go with the shape.

import { CUT_SHAPE_MAX_POINTS, CUT_SHAPE_MIN_POINTS, cleanCutShape } from "./cut-shape";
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

/** Thinning that leaves more than the cap raises its tolerance this much a
 *  round, at most this many rounds, then picks evenly. */
const TOL_GROWTH = 1.5;
const TOL_ROUNDS = 12;
/** κ for a quarter circle as one cubic: radial error 0.027 %. */
const KAPPA = 0.5522847498;
const U16 = 65535;

/* ---- encode / decode ---- */

/** u, v pairs in [0, 1] (n points, n >= 3) → `p`. Values clamped, rounded to
 *  1/65535 (a value that is not a number counts as 0). Throws a RangeError for
 *  fewer than 3 or more than CUT_SHAPE_MAX_POINTS points, or fewer values
 *  than 2n: nothing that makes an outline asks for that. */
export function encodeOutline(uv: ArrayLike<number>, n: number): string {
  if (!(n >= CUT_SHAPE_MIN_POINTS && n <= CUT_SHAPE_MAX_POINTS) || !Number.isInteger(n) || uv.length < 2 * n) {
    throw new RangeError(`an outline needs ${CUT_SHAPE_MIN_POINTS} to ${CUT_SHAPE_MAX_POINTS} whole points, got ${n}`);
  }
  const bytes = new Uint8Array(n * 4);
  for (let i = 0; i < 2 * n; i++) {
    const v = uv[i]!;
    const q = v > 0 ? (v < 1 ? Math.round(v * U16) : U16) : 0;
    bytes[i * 2] = q & 0xff;
    bytes[i * 2 + 1] = q >> 8;
  }
  // At most 4000 bytes: one String.fromCharCode call stays far under any
  // argument limit, but chunk anyway so the cap can grow safely.
  let bin = "";
  for (let i = 0; i < bytes.length; i += 3 * 1024) bin += String.fromCharCode(...bytes.subarray(i, i + 3 * 1024));
  return btoa(bin);
}

/** `p` → u, v pairs in [0, 1] (Float64Array, length 2n), or null when `p`
 *  fails the stored form's checks (exactly the ones `cleanCutShape` makes).
 *  Cached per string is NOT possible; callers use the per-shape caches below. */
export function decodeOutline(p: string): Float64Array | null {
  if (typeof p !== "string" || cleanCutShape({ k: "polygon", p }) === undefined) return null;
  let bin: string;
  try {
    bin = atob(p);
  } catch {
    return null;
  }
  const out = new Float64Array(bin.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = (bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)) / U16;
  return out;
}

/* ---- building (the gesture's) ---- */

/** A rectangle or ellipse from a box already clamped and checked. */
export function outlineFromBox(kind: "rect" | "ellipse", box: CutBox): CutOutline {
  return kind === "rect" ? { box } : { box, shape: { k: "ellipse" } };
}

/** The first n finite points as x, y pairs, with consecutive duplicates and a
 *  closing point equal to the first removed. */
function cleanRing(pts: ArrayLike<number>, n: number): Float64Array {
  const m = Math.max(0, Math.min(Math.floor(n) || 0, Math.floor(pts.length / 2)));
  const out = new Float64Array(m * 2);
  let k = 0;
  for (let i = 0; i < m; i++) {
    const x = pts[i * 2]!;
    const y = pts[i * 2 + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (k > 0 && out[k * 2 - 2] === x && out[k * 2 - 1] === y) continue;
    out[k * 2] = x;
    out[k * 2 + 1] = y;
    k++;
  }
  while (k > 1 && out[k * 2 - 2] === out[0] && out[k * 2 - 1] === out[1]) k--;
  return out.subarray(0, k * 2);
}

/** Distinct points in a ring, counted up to `enough`. */
function distinctAtLeast(r: Float64Array, enough: number): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < r.length; i += 2) {
    seen.add(`${r[i]},${r[i + 1]}`);
    if (seen.size >= enough) return true;
  }
  return false;
}

/** A polygon or lasso from local points (x, y pairs; n of them; the ring is
 *  closed implicitly). Lasso: thinned with `tol` local units; polygon: `tol`
 *  0, consecutive duplicates and a last point equal to the first removed. The
 *  tight box of the result; points normalised into it. Null when fewer than 3
 *  distinct points remain or the box has a zero side. */
export function outlineFromPoints(kind: "lasso" | "polygon", pts: ArrayLike<number>, n: number, tol: number): CutOutline | null {
  let ring = cleanRing(pts, n);
  const thin = (t: number): Float64Array => {
    const kept = thinClosed(ring, ring.length / 2, t);
    return cleanRing(kept, kept.length / 2);
  };
  if (kind === "lasso") ring = thin(tol);
  else if (ring.length / 2 > CUT_SHAPE_MAX_POINTS) ring = thin(0);
  const count = ring.length / 2;
  if (count < CUT_SHAPE_MIN_POINTS || !distinctAtLeast(ring, CUT_SHAPE_MIN_POINTS)) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i < ring.length; i += 2) {
    const x = ring[i]!, y = ring[i + 1]!;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const w = x1 - x0;
  const h = y1 - y0;
  if (!(w > 0 && h > 0)) return null;
  const uv = new Float64Array(ring.length);
  for (let i = 0; i < ring.length; i += 2) {
    uv[i] = (ring[i]! - x0) / w;
    uv[i + 1] = (ring[i + 1]! - y0) / h;
  }
  return { box: [x0, y0, w, h], shape: { k: kind, p: encodeOutline(uv, count) } };
}

/** Distance from point (px, py) to the segment a → b. */
function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** RDP over a ring already rotated to start at its first anchor; `b` is the
 *  index of the second anchor. Marks kept points in `keep`. */
function rdpRing(r: Float64Array, n: number, b: number, tol: number, keep: Uint8Array): void {
  keep.fill(0);
  keep[0] = 1;
  keep[b] = 1;
  // Spans as [from, to] indices into the ring; `to` may be n (= back at 0).
  const stack: number[] = [0, b, b, n];
  while (stack.length > 0) {
    const to = stack.pop()!;
    const from = stack.pop()!;
    if (to - from < 2) continue;
    const ax = r[from * 2]!, ay = r[from * 2 + 1]!;
    const bi = to % n;
    const bx = r[bi * 2]!, by = r[bi * 2 + 1]!;
    let worst = -1;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = segDist(r[i * 2]!, r[i * 2 + 1]!, ax, ay, bx, by);
      if (d > worst) {
        worst = d;
        at = i;
      }
    }
    if (worst > tol) {
      keep[at] = 1;
      stack.push(from, at, at, to);
    }
  }
  // The anchors are kept by construction, not because the shape needs them:
  // one is dropped when every point from its kept neighbour before to its
  // kept neighbour after (itself included) lies within the tolerance of the
  // chord between those neighbours (a lasso started mid-edge keeps no extra
  // point there). Testing the anchor alone is not enough: the points beside
  // it could then end up nearly twice the tolerance from the outline.
  for (const i of [0, b]) {
    let kept = 0;
    for (let j = 0; j < n; j++) kept += keep[j]!;
    if (kept <= 3) return;
    let p = (i + n - 1) % n;
    while (!keep[p]) p = (p + n - 1) % n;
    let q = (i + 1) % n;
    while (!keep[q]) q = (q + 1) % n;
    const ax = r[p * 2]!, ay = r[p * 2 + 1]!, bx = r[q * 2]!, by = r[q * 2 + 1]!;
    let near = true;
    for (let j = (p + 1) % n; j !== q; j = (j + 1) % n) {
      if (segDist(r[j * 2]!, r[j * 2 + 1]!, ax, ay, bx, by) > tol) {
        near = false;
        break;
      }
    }
    if (near) keep[i] = 0;
  }
}

/** Closed RDP over the first n points; returns kept x, y pairs.
 *  The two anchors are found from the points, not from where the ring was
 *  started: the leftmost point (the topmost of equals) and the point farthest
 *  from it. So the same drawn loop thins to the same points wherever the
 *  pointer first went down, and the result runs from the leftmost point in the
 *  ring's own direction. `tol` <= 0 keeps every point. More than `maxPoints`
 *  kept (default CUT_SHAPE_MAX_POINTS, at least 3) raises the tolerance by
 *  half again, up to 12 times, then picks `maxPoints` evenly. */
export function thinClosed(pts: ArrayLike<number>, n: number, tol: number, maxPoints: number = CUT_SHAPE_MAX_POINTS): Float64Array {
  const m = Math.max(0, Math.min(Math.floor(n) || 0, Math.floor(pts.length / 2)));
  const cap = Math.max(CUT_SHAPE_MIN_POINTS, Math.floor(maxPoints) || CUT_SHAPE_MIN_POINTS);
  if (m === 0) return new Float64Array(0);
  // Rotate so the leftmost point comes first.
  let a = 0;
  for (let i = 1; i < m; i++) {
    const x = pts[i * 2]!, y = pts[i * 2 + 1]!;
    const ax = pts[a * 2]!, ay = pts[a * 2 + 1]!;
    if (x < ax || (x === ax && y < ay)) a = i;
  }
  const r = new Float64Array(m * 2);
  for (let i = 0; i < m; i++) {
    const j = (a + i) % m;
    r[i * 2] = pts[j * 2]!;
    r[i * 2 + 1] = pts[j * 2 + 1]!;
  }
  if (m <= 2) return r;

  let b = 1;
  let far = -1;
  for (let i = 1; i < m; i++) {
    const d = Math.hypot(r[i * 2]! - r[0]!, r[i * 2 + 1]! - r[1]!);
    if (d > far) {
      far = d;
      b = i;
    }
  }

  const keep = new Uint8Array(m);
  let kept = m;
  if (tol > 0) {
    let t = tol;
    for (let round = 0; ; round++) {
      rdpRing(r, m, b, t, keep);
      kept = 0;
      for (let i = 0; i < m; i++) kept += keep[i]!;
      if (kept <= cap || round >= TOL_ROUNDS) break;
      t *= TOL_GROWTH;
    }
  } else {
    keep.fill(1);
  }

  const out = new Float64Array(kept * 2);
  let k = 0;
  for (let i = 0; i < m; i++) {
    if (!keep[i]) continue;
    out[k * 2] = r[i * 2]!;
    out[k * 2 + 1] = r[i * 2 + 1]!;
    k++;
  }
  if (kept <= cap) return out;
  const picked = new Float64Array(cap * 2);
  for (let i = 0; i < cap; i++) {
    const j = Math.floor((i * kept) / cap);
    picked[i * 2] = out[j * 2]!;
    picked[i * 2 + 1] = out[j * 2 + 1]!;
  }
  return picked;
}

/** Is it enough to cut? Both box sides >= minSide and, for a polygon or
 *  lasso, thickness (extent across the principal axis) >= minSide. Local units.
 *  The thickness is what refuses a line drawn back and forth: a big box with
 *  no inside. */
export function enclosesEnough(o: CutOutline, minSide: number): boolean {
  const [, , w, h] = o.box;
  if (!(w >= minSide && h >= minSide)) return false;
  const s = o.shape;
  if (s === undefined || s.k === "ellipse") return true;
  const uv = cacheOf(s).pts;
  if (uv === null) return true; // drawn as its box
  const n = uv.length / 2;
  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) {
    mx += uv[i * 2]! * w;
    my += uv[i * 2 + 1]! * h;
  }
  mx /= n;
  my /= n;
  let sxx = 0, sxy = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = uv[i * 2]! * w - mx;
    const dy = uv[i * 2 + 1]! * h - my;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  // The principal axis of the 2 × 2 covariance; thickness is measured along
  // its normal.
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const nx = -Math.sin(th);
  const ny = Math.cos(th);
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const d = uv[i * 2]! * w * nx + uv[i * 2 + 1]! * h * ny;
    if (d < lo) lo = d;
    if (d > hi) hi = d;
  }
  return hi - lo >= minSide;
}

/* ---- drawing ---- */

/** The command codes of `outlineCommands`. */
export const CMD_MOVE = 0, CMD_LINE = 1, CMD_CURVE = 2, CMD_CLOSE = 3;

/** The unit square, shared: never mutate it. */
const RECT_COMMANDS = new Float64Array([CMD_MOVE, 0, 0, CMD_LINE, 1, 0, CMD_LINE, 1, 1, CMD_LINE, 0, 1, CMD_CLOSE]);

/** The inscribed ellipse as four quarter arcs, shared: never mutate it. */
const ELLIPSE_COMMANDS = (() => {
  const k = 0.5 * KAPPA;
  // prettier-ignore
  return new Float64Array([
    CMD_MOVE, 1, 0.5,
    CMD_CURVE, 1, 0.5 + k, 0.5 + k, 1, 0.5, 1,
    CMD_CURVE, 0.5 - k, 1, 0, 0.5 + k, 0, 0.5,
    CMD_CURVE, 0, 0.5 - k, 0.5 - k, 0, 0.5, 0,
    CMD_CURVE, 0.5 + k, 0, 1, 0.5 - k, 1, 0.5,
    CMD_CLOSE,
  ]);
})();

interface ShapeCache {
  /** the decoded points, or null for a `p` that fails the checks */
  pts: Float64Array | null;
  cmds: Float64Array;
  bounds?: [number, number, number, number];
  /** unit-square SVG path data by decimals */
  svg?: string[];
}

const caches = new WeakMap<object, ShapeCache>();
const RECT_SVG: string[] = [];
const ELLIPSE_SVG: string[] = [];

function cacheOf(s: CutShape & { p: string }): ShapeCache {
  let c = caches.get(s);
  if (c === undefined) {
    const pts = decodeOutline(s.p);
    c = { pts, cmds: pts === null ? RECT_COMMANDS : s.k === "polygon" ? polygonCommands(pts) : lassoCommands(pts) };
    caches.set(s, c);
  }
  return c;
}

function polygonCommands(uv: Float64Array): Float64Array {
  const n = uv.length / 2;
  const out = new Float64Array(3 * n + 1);
  for (let i = 0; i < n; i++) {
    out[i * 3] = i === 0 ? CMD_MOVE : CMD_LINE;
    out[i * 3 + 1] = uv[i * 2]!;
    out[i * 3 + 2] = uv[i * 2 + 1]!;
  }
  out[3 * n] = CMD_CLOSE;
  return out;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** A smooth closed curve through every point: a cubic per segment with
 *  tangents scaled by the chords on both sides, so a short segment next to a
 *  long one gets short handles and cannot loop; no tangent at a turn sharper
 *  than CORNER_TURN; every handle clamped into the unit square, so the curve
 *  never leaves the box. Built from the points, their differences and their
 *  distances only (no axis is measured alone), so a flip or a quarter turn of
 *  the points gives the same flip or turn of the curve. */
function lassoCommands(uv: Float64Array): Float64Array {
  const n = uv.length / 2;
  const tx = new Float64Array(n);
  const ty = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = (i + n - 1) % n;
    const q = (i + 1) % n;
    const ax = uv[i * 2]! - uv[p * 2]!, ay = uv[i * 2 + 1]! - uv[p * 2 + 1]!;
    const bx = uv[q * 2]! - uv[i * 2]!, by = uv[q * 2 + 1]! - uv[i * 2 + 1]!;
    const d0 = Math.hypot(ax, ay);
    const d1 = Math.hypot(bx, by);
    if (d0 + d1 === 0) continue;
    if (d0 > 0 && d1 > 0 && Math.atan2(Math.abs(ax * by - ay * bx), ax * bx + ay * by) > CORNER_TURN) continue;
    tx[i] = (ax + bx) / (d0 + d1);
    ty[i] = (ay + by) / (d0 + d1);
  }
  const out = new Float64Array(3 + 7 * n + 1);
  out[0] = CMD_MOVE;
  out[1] = uv[0]!;
  out[2] = uv[1]!;
  let o = 3;
  for (let i = 0; i < n; i++) {
    const q = (i + 1) % n;
    const x0 = uv[i * 2]!, y0 = uv[i * 2 + 1]!;
    const x1 = uv[q * 2]!, y1 = uv[q * 2 + 1]!;
    const l3 = Math.hypot(x1 - x0, y1 - y0) / 3;
    out[o++] = CMD_CURVE;
    out[o++] = clamp01(x0 + tx[i]! * l3);
    out[o++] = clamp01(y0 + ty[i]! * l3);
    out[o++] = clamp01(x1 - tx[q]! * l3);
    out[o++] = clamp01(y1 - ty[q]! * l3);
    out[o++] = x1;
    out[o++] = y1;
  }
  out[o] = CMD_CLOSE;
  return out;
}

/** Path commands in the unit square, flat:
 *  CMD_MOVE x y | CMD_LINE x y | CMD_CURVE x1 y1 x2 y2 x y | CMD_CLOSE.
 *  Rectangle for undefined. Cached per shape object (a WeakMap keyed by the
 *  CutShape: a mark spread on every move frame keeps the same object), and
 *  the rectangle and ellipse lists are shared constants: drawing a moved
 *  piece decodes nothing. Never empty; a bad `p` gives the rectangle.
 *  A lasso's curve is built from affine combinations of its points only, so
 *  it maps with them under the unit square's eight symmetries (a flip or a
 *  quarter turn of the points gives the same flip or turn of the curve): a
 *  piece cut on a turned or flipped photo keeps its exact edge.
 *  The returned arrays are shared: never mutate one. */
export function outlineCommands(s: CutShape | undefined): Float64Array {
  if (s === undefined) return RECT_COMMANDS;
  if (s.k === "ellipse") return ELLIPSE_COMMANDS;
  return cacheOf(s).cmds;
}

/** A number for path data: `digits` decimals, no trailing zeros, never "-0". */
function fmt(v: number, d: number): string {
  return String(Number(v.toFixed(d)) + 0);
}

function buildSvgD(cmds: Float64Array, x: number, y: number, w: number, h: number, d: number): string {
  const X = (u: number): string => fmt(x + u * w, d);
  const Y = (v: number): string => fmt(y + v * h, d);
  let out = "";
  for (let i = 0; i < cmds.length; ) {
    const c = cmds[i]!;
    if (c === CMD_MOVE || c === CMD_LINE) {
      out += `${c === CMD_MOVE ? "M" : "L"}${X(cmds[i + 1]!)} ${Y(cmds[i + 2]!)}`;
      i += 3;
    } else if (c === CMD_CURVE) {
      out += `C${X(cmds[i + 1]!)} ${Y(cmds[i + 2]!)} ${X(cmds[i + 3]!)} ${Y(cmds[i + 4]!)} ${X(cmds[i + 5]!)} ${Y(cmds[i + 6]!)}`;
      i += 7;
    } else {
      out += "Z";
      i += 1;
    }
  }
  return out;
}

/** SVG path data of the outline mapped into box (x, y, w, h), numbers with
 *  `digits` decimals ("-0" never written). For a clipPath with
 *  clipPathUnits="objectBoundingBox" call with (0, 0, 1, 1, 5): it then
 *  follows any resize with no recompute. For a page-space fill, (a.x, a.y,
 *  a.w, a.h, 2) = render.ts's n2 precision. Only the unit-square result is
 *  cached; any other box is built fresh (callers cache). */
export function outlineSvgD(s: CutShape | undefined, x: number, y: number, w: number, h: number, digits: number): string {
  const d = Math.min(Math.max(Math.trunc(digits) || 0, 0), 20);
  const cmds = outlineCommands(s);
  if (!(x === 0 && y === 0 && w === 1 && h === 1)) return buildSvgD(cmds, x, y, w, h, d);
  const store = s === undefined ? RECT_SVG : s.k === "ellipse" ? ELLIPSE_SVG : (cacheOf(s).svg ??= []);
  return (store[d] ??= buildSvgD(cmds, 0, 0, 1, 1, d));
}

/** What traceOutline draws on: a CanvasRenderingContext2D and a Path2D both fit. */
export interface OutlineSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void;
  closePath(): void;
}

/** Add the outline, mapped into (x, y, w, h), to `sink` (no beginPath, no fill). */
export function traceOutline(sink: OutlineSink, s: CutShape | undefined, x: number, y: number, w: number, h: number): void {
  const cmds = outlineCommands(s);
  for (let i = 0; i < cmds.length; ) {
    const c = cmds[i]!;
    if (c === CMD_MOVE) {
      sink.moveTo(x + cmds[i + 1]! * w, y + cmds[i + 2]! * h);
      i += 3;
    } else if (c === CMD_LINE) {
      sink.lineTo(x + cmds[i + 1]! * w, y + cmds[i + 2]! * h);
      i += 3;
    } else if (c === CMD_CURVE) {
      sink.bezierCurveTo(
        x + cmds[i + 1]! * w,
        y + cmds[i + 2]! * h,
        x + cmds[i + 3]! * w,
        y + cmds[i + 4]! * h,
        x + cmds[i + 5]! * w,
        y + cmds[i + 6]! * h,
      );
      i += 7;
    } else {
      sink.closePath();
      i += 1;
    }
  }
}

/* ---- queries ---- */

/** Winding number of the closed polygon `uv` around (u, v). */
function winding(uv: Float64Array, u: number, v: number): number {
  const n = uv.length / 2;
  let w = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ax = uv[i * 2]!, ay = uv[i * 2 + 1]!;
    const bx = uv[j * 2]!, by = uv[j * 2 + 1]!;
    const side = (bx - ax) * (v - ay) - (u - ax) * (by - ay);
    if (ay <= v) {
      if (by > v && side > 0) w++;
    } else if (by <= v && side < 0) {
      w--;
    }
  }
  return w;
}

/** Is (u, v) of the unit square inside the outline (CUT_FILL_RULE)? Ellipse
 *  exact; polygon exact; lasso against its points' polygon (within the
 *  thinning tolerance of the drawn curve). O(n). The points come from the
 *  same per-shape-object decode cache as `outlineCommands`: one decode per
 *  shape object, never per call. */
export function insideOutline(s: CutShape | undefined, u: number, v: number): boolean {
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return false;
  if (s === undefined) return true;
  if (s.k === "ellipse") {
    const du = u - 0.5;
    const dv = v - 0.5;
    return du * du + dv * dv <= 0.25;
  }
  const uv = cacheOf(s).pts;
  if (uv === null) return true; // drawn as its box
  const w = winding(uv, u, v);
  return CUT_FILL_RULE === "nonzero" ? w !== 0 : (w & 1) === 1;
}

/** Extremes of one cubic coordinate on [0, 1], folded into lo / hi. */
function cubicRange(p0: number, p1: number, p2: number, p3: number, acc: [number, number]): void {
  const at = (t: number): number => {
    const s = 1 - t;
    return s * s * s * p0 + 3 * s * s * t * p1 + 3 * s * t * t * p2 + t * t * t * p3;
  };
  const fold = (v: number): void => {
    if (v < acc[0]) acc[0] = v;
    if (v > acc[1]) acc[1] = v;
  };
  fold(p0);
  fold(p3);
  // Derivative / 3: a t² + b t + c.
  const a = -p0 + 3 * p1 - 3 * p2 + p3;
  const b = 2 * (p0 - 2 * p1 + p2);
  const c = p1 - p0;
  if (Math.abs(a) < 1e-12) {
    if (b !== 0) {
      const t = -c / b;
      if (t > 0 && t < 1) fold(at(t));
    }
    return;
  }
  const disc = b * b - 4 * a * c;
  if (disc < 0) return;
  const r = Math.sqrt(disc);
  for (const t of [(-b + r) / (2 * a), (-b - r) / (2 * a)]) if (t > 0 && t < 1) fold(at(t));
}

/** The outline's own tight box in the unit square, as [x, y, w, h] like a
 *  CutBox: [0, 0, 1, 1] for anything Taroting made (the curve is clamped into
 *  it); smaller for a hand-edited `p` that does not span its box. */
export function outlineBounds(s: CutShape | undefined): [number, number, number, number] {
  if (s === undefined || s.k === "ellipse") return [0, 0, 1, 1];
  const c = cacheOf(s);
  if (c.bounds === undefined) {
    if (c.pts === null) {
      c.bounds = [0, 0, 1, 1];
    } else {
      const xr: [number, number] = [Infinity, -Infinity];
      const yr: [number, number] = [Infinity, -Infinity];
      const cmds = c.cmds;
      let px = 0, py = 0;
      for (let i = 0; i < cmds.length; ) {
        const k = cmds[i]!;
        if (k === CMD_MOVE || k === CMD_LINE) {
          px = cmds[i + 1]!;
          py = cmds[i + 2]!;
          cubicRange(px, px, px, px, xr);
          cubicRange(py, py, py, py, yr);
          i += 3;
        } else if (k === CMD_CURVE) {
          cubicRange(px, cmds[i + 1]!, cmds[i + 3]!, cmds[i + 5]!, xr);
          cubicRange(py, cmds[i + 2]!, cmds[i + 4]!, cmds[i + 6]!, yr);
          px = cmds[i + 5]!;
          py = cmds[i + 6]!;
          i += 7;
        } else {
          i += 1;
        }
      }
      c.bounds = [xr[0], yr[0], xr[1] - xr[0], yr[1] - yr[0]];
    }
  }
  return [...c.bounds] as [number, number, number, number];
}
