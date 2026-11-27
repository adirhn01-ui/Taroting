// The Part eraser (0.9.6): rubs out only the part of a pen, pencil or marker
// line the eraser touches, leaving the rest as ordinary ink marks (same kind,
// colour, width and opacity, readable by any Taroting). Shapes, highlights,
// text, pictures, signatures and whiteout are left as they are: cutting a
// rectangle would turn it into ink.
//
// A piece's round caps grow back by the line's half-width, so each line is cut
// by the eraser's radius PLUS its own widest half (`cutReach`): the visible
// gap is the eraser's own diameter.
//
// The gesture follows the Whole eraser's rule (draw.ts startEraser): live
// previews through session.replace (not an edit yet), ONE commitFrom(before)
// on release, the preview undone on cancel, and a project changed by someone
// else makes it step aside. Pieces that a sample did not cut keep their mark
// OBJECT, so the mark layer (which caches nodes by object) re-renders only
// what changed, and their ids are stable from one sample to the next.

import type { PdfAnnot, ProjectFile } from "../../../core/types";
import { PDF_MAX_ANNOTS_PER_PAGE } from "../../../core/types";
import { encodePoints } from "../../../image/strokes";
import { collectPoints } from "../../../image/ink/input";
import { clampInkSize } from "../../../image/ink/sizes";
import { toast } from "../../../ui/toast";
import { annotBounds, newId, pageAnnots, type Box } from "../../model";
import type { Env, Gesture } from "./env";
import { sameEdit } from "./env";
import { PAGE_FULL, capPoints } from "./draw";
import { inkPoints, primeInkPoints } from "./geom";

type InkMark = Extract<PdfAnnot, { t: "ink" }>;

/** Steps of the search for the nearest point of a segment to the sweep. */
const MIN_STEPS = 32;
/** Steps of the search for each edge of the part removed. */
const EDGE_STEPS = 24;
/** A piece shorter than this in total (points) is dropped: nothing a viewer
 *  could see beside the gap. */
const MIN_PIECE_PT = 0.25;

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return Math.sqrt(ex * ex + ey * ey);
}

function polylineLength(pts: readonly number[]): number {
  let len = 0;
  for (let i = 3; i + 2 < pts.length; i += 3) len += Math.hypot(pts[i]! - pts[i - 3]!, pts[i + 1]! - pts[i - 2]!);
  return len;
}

/**
 * The pieces left of a polyline ([x, y, p]*) after a disk of radius R swept
 * A→B removes every centre-line point within R of segment AB. Exact per
 * segment: the distance from a point moving along a segment to segment AB is
 * convex, so the removed part is one interval, found by ternary search for the
 * minimum (32 steps) and bisection to each edge (24 steps); pressure is
 * interpolated at the cut points. Pieces of < 2 points or < 0.25 pt in total
 * are dropped (a one-point mark is kept or dropped whole). Returns [pts] (the
 * same array) when nothing is cut.
 */
export function cutPolyline(pts: Float32Array, ax: number, ay: number, bx: number, by: number, R: number): Float32Array[] {
  const n = Math.floor(pts.length / 3);
  if (n === 0 || !(R > 0)) return [pts];
  const dist = (x: number, y: number): number => distToSeg(x, y, ax, ay, bx, by);
  // the sweep's box grown by R: a point or segment wholly outside it is
  // missed without any distance maths (a long line is mostly far away)
  const lx = Math.min(ax, bx) - R;
  const hx = Math.max(ax, bx) + R;
  const ly = Math.min(ay, by) - R;
  const hy = Math.max(ay, by) + R;
  const inside = (i: number): boolean => {
    const x = pts[i * 3]!;
    const y = pts[i * 3 + 1]!;
    return x >= lx && x <= hx && y >= ly && y <= hy && dist(x, y) <= R;
  };
  /** Segment i (from point i - 1) lies wholly outside the grown box. */
  const away = (i: number): boolean => {
    const x0 = pts[(i - 1) * 3]!;
    const y0 = pts[(i - 1) * 3 + 1]!;
    const x1 = pts[i * 3]!;
    const y1 = pts[i * 3 + 1]!;
    return (x0 < lx && x1 < lx) || (x0 > hx && x1 > hx) || (y0 < ly && y1 < ly) || (y0 > hy && y1 > hy);
  };
  if (n === 1) return inside(0) ? [] : [pts];

  const pieces: number[][] = [];
  let cur: number[] = [];
  let cut = false;
  const close = (): void => {
    if (cur.length > 0) pieces.push(cur);
    cur = [];
  };
  const at = (i: number, t: number): [number, number, number] => {
    const j = (i - 1) * 3;
    const k = i * 3;
    return [pts[j]! + t * (pts[k]! - pts[j]!), pts[j + 1]! + t * (pts[k + 1]! - pts[j + 1]!), pts[j + 2]! + t * (pts[k + 2]! - pts[j + 2]!)];
  };
  const fAt = (i: number, t: number): number => {
    const [x, y] = at(i, t);
    return dist(x, y);
  };

  let prevIn = inside(0);
  if (!prevIn) cur.push(pts[0]!, pts[1]!, pts[2]!);
  else cut = true;
  for (let i = 1; i < n; i++) {
    const nextIn = inside(i);
    // the interval [t0, t1] of segment i removed, if any
    let t0 = -1;
    let t1 = -1;
    if (prevIn && nextIn) {
      // convex: both ends inside means the whole segment is
      t0 = 0;
      t1 = 1;
    } else if (prevIn) {
      t0 = 0;
      t1 = bisect(fAt, i, 1, 0, R);
    } else if (nextIn) {
      t0 = bisect(fAt, i, 0, 1, R);
      t1 = 1;
    } else if (!away(i)) {
      // both ends outside: the segment may still dip into the disk in between
      let lo = 0;
      let hi = 1;
      for (let s = 0; s < MIN_STEPS; s++) {
        const m1 = lo + (hi - lo) / 3;
        const m2 = hi - (hi - lo) / 3;
        if (fAt(i, m1) <= fAt(i, m2)) hi = m2;
        else lo = m1;
      }
      const tm = (lo + hi) / 2;
      if (fAt(i, tm) <= R) {
        t0 = bisect(fAt, i, 0, tm, R);
        t1 = bisect(fAt, i, 1, tm, R);
      }
    }
    if (t0 < 0) {
      // nothing removed on this segment: both ends are outside
      cur.push(pts[i * 3]!, pts[i * 3 + 1]!, pts[i * 3 + 2]!);
    } else {
      cut = true;
      if (t0 > 0) cur.push(...at(i, t0));
      close();
      if (t1 < 1) {
        cur.push(...at(i, t1));
        cur.push(pts[i * 3]!, pts[i * 3 + 1]!, pts[i * 3 + 2]!);
      }
    }
    prevIn = nextIn;
  }
  close();
  if (!cut) return [pts];
  return pieces.filter((p) => p.length >= 6 && polylineLength(p) >= MIN_PIECE_PT).map((p) => Float32Array.from(p));
}

/** The point on segment `i` where the distance crosses R, between an end
 *  that is outside (`out`) and one that is inside (`inn`). */
function bisect(f: (i: number, t: number) => number, i: number, out: number, inn: number, R: number): number {
  let a = out;
  let b = inn;
  for (let s = 0; s < EDGE_STEPS; s++) {
    const m = (a + b) / 2;
    if (f(i, m) <= R) b = m;
    else a = m;
  }
  return b;
}

/** Eraser radius r + the mark's widest half: pen and marker w/2, pencil 0.75·w. */
export function cutReach(a: InkMark, r: number): number {
  return r + (a.kind === "pencil" ? 0.75 * a.w : a.w / 2);
}

/** `list` with mark `id` replaced IN PLACE by `pieces` (z-order kept); a copy
 *  of `list` when there is no such mark. */
export function spliceMark(list: readonly PdfAnnot[], id: string, pieces: readonly PdfAnnot[]): PdfAnnot[] {
  const out: PdfAnnot[] = [];
  for (const a of list) {
    if (a.id === id) out.push(...pieces);
    else out.push(a);
  }
  return out;
}

/** `p` with page `key`'s marks set to `list`, the page keeping its place in
 *  the record (a null-prototype copy, as the model writes it). An empty list
 *  takes the page's key off, as the model and the loader keep it. */
function withPageMarks(p: ProjectFile, key: string, list: PdfAnnot[]): ProjectFile {
  const pdf = p.pdf!;
  const out = Object.create(null) as Record<string, PdfAnnot[]>;
  let placed = false;
  for (const k of Object.keys(pdf.annots)) {
    if (k === key) {
      placed = true;
      if (list.length > 0) out[k] = list;
    } else {
      out[k] = pdf.annots[k]!;
    }
  }
  if (!placed && list.length > 0) out[key] = list;
  return { ...p, pdf: { ...pdf, annots: out } };
}

/** The bounds of a mark, cached per (immutable) mark object: the sweep's
 *  bbox reject runs per mark on every sample. */
const bounds = new WeakMap<object, Box>();
function boundsOf(a: PdfAnnot): Box {
  let b = bounds.get(a);
  if (!b) {
    b = annotBounds(a);
    bounds.set(a, b);
  }
  return b;
}

interface Piece {
  pts: Float32Array;
  annot: InkMark;
}

export function startPartEraser(env: Env, e: PointerEvent, key: string): Gesture | null {
  const { ctx } = env;
  const at = env.pt(key, e);
  if (!at) return null;
  const session = ctx.session;
  const before = session.project;
  const list = pageAnnots(before, key);
  let expected = before;
  const r = clampInkSize(ctx.tools.get().sizes.eraser) / 2;
  /** the current pieces of each mark touched so far (none left = erased) */
  const cur = new Map<string, Piece[]>();
  /** how many marks the page holds with the pieces so far */
  let count = list.length;
  let last = at;
  let stale = false;
  let refused = false;

  const along = (x: number, y: number): void => {
    if (stale) return;
    if (!sameEdit(session.project, expected)) {
      // someone else changed the project: theirs wins, this gesture steps aside
      stale = true;
      return;
    }
    const x0 = Math.min(last.x, x);
    const x1 = Math.max(last.x, x);
    const y0 = Math.min(last.y, y);
    const y1 = Math.max(last.y, y);
    let changed = false;
    for (const a of list) {
      if (a.t !== "ink") continue;
      const was = cur.get(a.id);
      if (was && was.length === 0) continue;
      const R = cutReach(a, r);
      // bbox reject: the mark's bounds (already holding half its width) grown
      // by the reach cannot meet the sweep's
      const b = boundsOf(a);
      if (x1 + R < b[0] || x0 - R > b[0] + b[2] || y1 + R < b[1] || y0 - R > b[1] + b[3]) continue;
      const pieces = was ?? [{ pts: inkPoints(a), annot: a }];
      let cutAny = false;
      const next: Piece[] = [];
      for (const pc of pieces) {
        const parts = cutPolyline(pc.pts, last.x, last.y, x, y, R);
        if (parts.length === 1 && parts[0] === pc.pts) {
          next.push(pc);
          continue;
        }
        cutAny = true;
        parts.forEach((part, k) => {
          // the first part keeps the piece's id (a selection follows it)
          const id = k === 0 ? pc.annot.id : newId();
          const pts = capPoints(part);
          const annot: InkMark = { ...a, id, p: encodePoints(pts) };
          primeInkPoints(annot, pts);
          next.push({ pts, annot });
        });
      }
      if (!cutAny) continue;
      const grown = count - pieces.length + next.length;
      if (grown > PDF_MAX_ANNOTS_PER_PAGE) {
        // the page cannot hold the pieces: the line stays as it is
        if (!refused) {
          refused = true;
          toast.refuse(PAGE_FULL);
        }
        continue;
      }
      count = grown;
      cur.set(a.id, next);
      changed = true;
    }
    last = { x, y };
    if (!changed) return;
    const out: PdfAnnot[] = [];
    for (const a of list) {
      const pcs = cur.get(a.id);
      if (!pcs) out.push(a);
      else for (const pc of pcs) out.push(pc.annot);
    }
    const next = withPageMarks(before, key, out);
    expected = next;
    // a preview, not yet the user's edit (the release commits it)
    session.replace(next, { edit: false });
  };
  along(at.x, at.y);
  return {
    move(ev) {
      for (const smp of collectPoints(ev)) {
        const q = env.pt(key, smp);
        if (q) along(q.x, q.y);
      }
    },
    up(ev) {
      const q = env.pt(key, ev);
      if (q) along(q.x, q.y);
      if (!stale && expected !== before && sameEdit(session.project, expected)) session.commitFrom(before);
    },
    cancel() {
      if (!stale && expected !== before && sameEdit(session.project, expected)) session.replace(before, { edit: false });
    },
  };
}
