// Cut out in the image editor (0.9.7): what a finished outline does to the
// project. Pure: no DOM, no store. The tool (cut-tool.ts) hands it an outline
// in canvas px and commits what comes back in one step.
//
// A cut makes a NEW photo layer (the piece) from the same file, shown through
// a window = the outline's box on the photo, with the outline kept in that
// box's unit square, and leaves a spot (a hole) of the same outline on the
// photo it came from. The piece sits directly above its source with the
// source's own turn, flips, scale and opacity, so every pixel lands where it
// was: the picture looks the same the moment the cut lands.
//
// Loaded with the tool (never at start-up): it imports the outline geometry,
// which only cuts need.

import { CUT_SHAPE_TOTAL_POINTS, cutShapePoints } from "../../core/cut-shape";
import { decodeOutline, encodeOutline, type CutOutline } from "../../core/cut-outline";
import { uid } from "../../core/project";
import type { ClipAdjust, ClipCrop, ClipHole, ClipTransform, CutBox, CutShape, MediaRef, ProjectFile } from "../../core/types";
import { canvasToLayer, layerToCanvas, visibleBox, type Rect } from "../geom";
import { CUT_HOLES_MAX, findLayer, holesOf, insertLayer, isPiece, layersOf, nextPieceName, opacityOf, type Layer } from "../layers";

/** Why a cut made nothing. `nothing`: no photo under the outline. `piece`:
 *  only cut-outs under it (a piece is never cut again). `full`: the photo
 *  holds CUT_HOLES_MAX spots, or the project holds all the outline points it
 *  may. `small`: what the outline covers on the photo is under one of its
 *  pixels (dropped silently, as a too-small outline is). */
export interface CutRefusal {
  refused: "nothing" | "piece" | "full" | "small";
}

export const isRefusal = (r: unknown): r is CutRefusal =>
  typeof r === "object" && r !== null && typeof (r as CutRefusal).refused === "string";

/** The recorded size of a layer's picture, or null when it is not known. */
function picture(l: Layer): { w: number; h: number } | null {
  const w = l.media.width;
  const h = l.media.height;
  return typeof w === "number" && Number.isFinite(w) && w > 0 && typeof h === "number" && Number.isFinite(h) && h > 0 ? { w, h } : null;
}

/** A photo that can be cut: visible, not see-through, not a piece, size known. */
function cuttable(l: Layer): boolean {
  return l.kind === "photo" && !l.hidden && opacityOf(l) > 0 && !isPiece(l) && picture(l) !== null;
}

/** A canvas box in a layer's own px: the box of its four mapped corners
 *  (exact: the layer's map is a quarter turn, flips and axis scales). */
function boxInLayer(p: ProjectFile, l: Layer, box: CutBox): Rect | null {
  const pic = picture(l);
  if (!pic) return null;
  const W = p.timeline.width;
  const H = p.timeline.height;
  const [x, y, w, h] = box;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [cx, cy] of [
    [x, y],
    [x + w, y],
    [x, y + h],
    [x + w, y + h],
  ] as const) {
    const q = canvasToLayer(l.transform, pic.w, pic.h, W, H, cx, cy);
    x0 = Math.min(x0, q.x);
    y0 = Math.min(y0, q.y);
    x1 = Math.max(x1, q.x);
    y1 = Math.max(y1, q.y);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** a ∩ b, or null when they share no area */
function meet(a: Rect, b: Rect): Rect | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** Does the outline's canvas box overlap what the layer shows? */
function overlaps(p: ProjectFile, l: Layer, box: CutBox): boolean {
  const pic = picture(l);
  const local = boxInLayer(p, l, box);
  return pic !== null && local !== null && meet(local, visibleBox(l.transform, pic.w, pic.h)) !== null;
}

/** The photo a cut with this outline (canvas px) takes from: the selected
 *  layer when it is a cuttable photo the box overlaps, else the topmost such
 *  photo. Text, drawing and colour layers never take a cut and never block
 *  one. A refusal when none: `piece` if a cut-out is all there is under it. */
export function pickCutTarget(p: ProjectFile, selected: string | null, outline: CutOutline): string | { refused: "nothing" | "piece" } {
  const box = outline.box;
  if (selected !== null) {
    const l = findLayer(p, selected);
    if (l && cuttable(l) && overlaps(p, l, box)) return l.trackId;
  }
  let piece = false;
  for (const l of layersOf(p)) {
    if (cuttable(l)) {
      if (overlaps(p, l, box)) return l.trackId;
    } else if (!piece && isPiece(l) && !l.hidden && opacityOf(l) > 0 && overlaps(p, l, box)) piece = true;
  }
  return { refused: piece ? "piece" : "nothing" };
}

/** How a box's unit square maps onto another's under a quarter turn and
 *  flips: u' = ou + a·u + b·v, v' = ov + c·u + d·v, each entry an integer
 *  (a, b, c, d in −1..1 with one non-zero per row; ou, ov in 0..1). */
export interface UnitMap {
  a: number;
  b: number;
  c: number;
  d: number;
  ou: number;
  ov: number;
}

const U16 = 65535;

const isIdentity = (m: UnitMap): boolean => m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1 && m.ou === 0 && m.ov === 0;

/** An outline carried through `m`, exactly: on the stored 0..65535 grid every
 *  one of the eight symmetries maps the grid onto itself, so nothing is
 *  rounded. An ellipse (symmetric), no shape (the box) and the identity come
 *  back as they are. */
export function mapShapeToLayer(shape: CutShape | undefined, m: UnitMap): CutShape | undefined {
  if (shape === undefined || shape.k === "ellipse" || isIdentity(m)) return shape;
  const uv = decodeOutline(shape.p);
  if (uv === null) return shape;
  const n = uv.length / 2;
  const out = new Float64Array(uv.length);
  for (let i = 0; i < n; i++) {
    const U = Math.round(uv[i * 2]! * U16);
    const V = Math.round(uv[i * 2 + 1]! * U16);
    out[i * 2] = (m.ou * U16 + m.a * U + m.b * V) / U16;
    out[i * 2 + 1] = (m.ov * U16 + m.c * U + m.d * V) / U16;
  }
  return { k: shape.k, p: encodeOutline(out, n) };
}

/** The unit map from a canvas box to its box in the layer's px, read off three
 *  mapped corners of the unit square. */
function unitMapOf(p: ProjectFile, l: Layer, box: CutBox, local: Rect): UnitMap {
  const pic = picture(l)!;
  const W = p.timeline.width;
  const H = p.timeline.height;
  const [x, y, w, h] = box;
  const at = (u: number, v: number): { x: number; y: number } => {
    const q = canvasToLayer(l.transform, pic.w, pic.h, W, H, x + u * w, y + v * h);
    return { x: (q.x - local.x) / local.w, y: (q.y - local.y) / local.h };
  };
  const o = at(0, 0);
  const pu = at(1, 0);
  const pv = at(0, 1);
  // Exact in theory; floating maths leaves dust, and every entry is an integer.
  const r = (v: number): number => Math.round(v) + 0;
  return { a: r(pu.x - o.x), b: r(pv.x - o.x), c: r(pu.y - o.y), d: r(pv.y - o.y), ou: r(o.x), ov: r(o.y) };
}

/** Outline points the project's layers hold (every piece and every spot). */
function projectShapePoints(p: ProjectFile): number {
  let n = 0;
  for (const l of layersOf(p)) {
    n += cutShapePoints(l.clip.piece?.shape);
    for (const h of holesOf(l)) n += cutShapePoints(h.shape);
  }
  return n;
}

const boxRect = (b: CutBox): Rect => ({ x: b[0], y: b[1], w: b[2], h: b[3] });

/** THE way a piece layer is made: by a cut (cutLayer calls it) and by the
 *  Elements shelf when an element is placed. "These pixels plus an outline":
 *  a photo file, its look, and an outline in its own px. The window is
 *  `from.window` (default: the box) inside the box and the picture; null when
 *  that leaves under one source px either way. The media gets a new id; the
 *  layer is named "Cut-out N" and goes directly above `at.above` (the top when
 *  null). Needs the cut drawer only to be drawn: a caller places a piece after
 *  `await loadCutDraw()`. */
export function addPieceLayer(
  p: ProjectFile,
  from: {
    media: Omit<MediaRef, "id">;
    adjust?: ClipAdjust;
    box: CutBox;
    shape?: CutShape;
    window?: ClipCrop;
    holes?: ClipHole[];
  },
  at: { above: string | null; transform: Omit<ClipTransform, "crop"> },
): { project: ProjectFile; trackId: string } | null {
  const w = from.media.width;
  const h = from.media.height;
  if (!(typeof w === "number" && w > 0 && typeof h === "number" && h > 0)) return null;
  const box = boxRect(from.box);
  let win = meet(box, { x: 0, y: 0, w, h });
  if (win && from.window) win = meet(win, from.window);
  if (!win || win.w < 1 || win.h < 1) return null;
  const media: MediaRef = { ...from.media, id: uid() };
  const transform: ClipTransform = { ...at.transform, crop: { x: win.x, y: win.y, w: win.w, h: win.h } };
  const piece = from.shape === undefined ? { box: from.box } : { box: from.box, shape: from.shape };
  return insertLayer(p, nextPieceName(p), media, transform, at.above, {
    ...(from.adjust !== undefined ? { adjust: from.adjust } : {}),
    piece,
    ...(from.holes !== undefined && from.holes.length > 0 ? { holes: from.holes } : {}),
  });
}

/** Cut the outline (canvas px) out of the photo layer `sourceId`: a piece
 *  layer above it and a Transparent spot on it, in one project. The caller
 *  picks `sourceId` with pickCutTarget and commits the result once. */
export function cutLayer(p: ProjectFile, sourceId: string, outline: CutOutline): { project: ProjectFile; trackId: string } | CutRefusal {
  const src = findLayer(p, sourceId);
  if (!src || src.kind !== "photo" || isPiece(src)) return { refused: src && isPiece(src) ? "piece" : "nothing" };
  const pic = picture(src);
  const local = boxInLayer(p, src, outline.box);
  if (!pic || !local || !(local.w > 0 && local.h > 0)) return { refused: "nothing" };
  const shown = visibleBox(src.transform, pic.w, pic.h);
  const win = meet(local, shown);
  if (!win) return { refused: "nothing" };
  const holes = holesOf(src);
  if (holes.length >= CUT_HOLES_MAX) return { refused: "full" };

  const shape = mapShapeToLayer(outline.shape, unitMapOf(p, src, outline.box, local));
  const box: CutBox = [local.x, local.y, local.w, local.h];
  // The piece and the spot each hold the outline, plus the earlier spots the
  // piece carries: past the project's point budget, a reload would turn them
  // into boxes.
  const carried = holes.filter((h) => meet(boxRect(h.box), win) !== null);
  let cost = 2 * cutShapePoints(shape);
  for (const h of carried) cost += cutShapePoints(h.shape);
  if (cost > 0 && projectShapePoints(p) + cost > CUT_SHAPE_TOTAL_POINTS) return { refused: "full" };

  // The piece's window centre lands where the source draws it.
  const W = p.timeline.width;
  const H = p.timeline.height;
  const [a, b, c, d, e, f] = layerToCanvas(src.transform, pic.w, pic.h, W, H);
  const cx = win.x + win.w / 2;
  const cy = win.y + win.h / 2;
  const t = src.transform;
  const transform: Omit<ClipTransform, "crop"> = {
    rotate: t.rotate,
    flipH: t.flipH,
    flipV: t.flipV,
    scale: t.scale,
    x: a * cx + c * cy + e - W / 2,
    y: b * cx + d * cy + f - H / 2,
    opacity: t.opacity,
  };
  if (t.sy !== undefined) transform.sy = t.sy;

  const { id: _id, ...media } = src.media;
  const made = addPieceLayer(
    p,
    {
      media,
      ...(src.clip.adjust !== undefined ? { adjust: src.clip.adjust } : {}),
      box,
      ...(shape !== undefined ? { shape } : {}),
      window: win,
      holes: carried,
    },
    { above: src.trackId, transform },
  );
  if (!made) return { refused: "small" };

  // The spot: Transparent (no `c`), the same outline in the same box.
  const hole: ClipHole = shape === undefined ? { of: made.trackId, box } : { of: made.trackId, box, shape };
  const tracks = made.project.timeline.tracks.map((tr) => {
    if (tr.id !== src.trackId) return tr;
    const clip = tr.clips[0]!;
    return { ...tr, clips: [{ ...clip, holes: [...(clip.holes ?? []), hole] }] };
  });
  return { project: { ...made.project, timeline: { ...made.project.timeline, tracks } }, trackId: made.trackId };
}
