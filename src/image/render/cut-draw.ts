// Drawing Cut out pieces and the spots they leave, on the stage, in the export
// and in the layers panel's thumbnails (one code path, so the file shows what
// the stage shows). A piece is its photo clipped by its outline; a spot is the
// same outline punched out of the layer it was cut from (Transparent) or
// filled with a colour, and a None spot draws nothing.
//
// A lazy chunk reached only through cut-slot.ts: a project with no cut never
// loads it. Paths are built once per piece or spot object and reused, so
// moving, resizing, zooming or panning builds none: only the context's matrix
// changes, and undo hands back the same objects, so the cache still hits.

import { CUT_FILL_RULE, insideOutline, traceOutline } from "../../core/cut-outline";
import type { ClipHole, ClipPiece, ProjectFile } from "../../core/types";
import { visibleBox } from "../geom";
import { holesOf, layersOf, opacityOf, type Layer } from "../layers";
import { clipToCrop, compositeScratchAt, layerBox, layerScratch, type ScaledView } from "./composite";
import type { Ctx2D, RenderResources, ViewXf } from "./index";

type Cut = ClipPiece | ClipHole;

/** One path per piece or spot object, in its layer's own source px. */
const paths = new WeakMap<Cut, Path2D>();

/** The outline of a piece or spot as a path in its layer's own px, traced
 *  into the entry's box (a rectangle when it has no outline). Built once per
 *  object. */
function pathOf(c: Cut): Path2D {
  let p = paths.get(c);
  if (p === undefined) {
    p = new Path2D();
    const [x, y, w, h] = c.box;
    if (c.shape === undefined) p.rect(x, y, w, h);
    else traceOutline(p, c.shape, x, y, w, h);
    paths.set(c, p);
  }
  return p;
}

const HEX = /^#[0-9a-f]{6}$/i;

/** What a spot paints: null = None (nothing, the original shows), "" =
 *  Transparent (its pixels are removed), else its colour. The file's cleaner
 *  stores only these three; anything else reads as Transparent, as it does
 *  there, and never reaches fillStyle (an invalid string would leave the
 *  previous fill in place). */
function fillOf(h: ClipHole): string | null {
  const c = h.c;
  if (c === "none") return null;
  return c !== undefined && HEX.test(c) ? c : "";
}

/** trackId → layer, built once per project's layer list. */
const byTrack = new WeakMap<readonly Layer[], Map<string, Layer>>();

function layerById(doc: ProjectFile, id: string): Layer | undefined {
  const ls = layersOf(doc);
  let m = byTrack.get(ls);
  if (m === undefined) {
    m = new Map();
    for (const l of ls) m.set(l.trackId, l);
    byTrack.set(ls, m);
  }
  return m.get(id);
}

/** Is this spot drawn in this frame? Not a None spot; and on the stage, not a
 *  spot whose piece is shown but cannot draw yet, so the picture never flashes
 *  an empty spot with nothing over it (the cache's repaint draws it once the
 *  piece is ready). The export has no `pieceReady` and draws every spot. */
function shown(h: ClipHole, res: RenderResources, doc: ProjectFile): boolean {
  if (fillOf(h) === null) return false;
  if (res.pieceReady === undefined) return true;
  const piece = layerById(doc, h.of);
  if (piece === undefined || piece.hidden || opacityOf(piece) <= 0) return true;
  return res.pieceReady(piece);
}

/** Paint the spots onto `g`, whose transform is the layer's and whose clip is
 *  already its window (and outline, for a piece). `res`/`doc` null = draw
 *  every spot that is not None (a thumbnail). */
function paintSpots(g: Ctx2D, holes: readonly ClipHole[], res: RenderResources | null, doc: ProjectFile | null): void {
  for (let i = 0; i < holes.length; i++) {
    const h = holes[i]!;
    const f = fillOf(h);
    if (f === null) continue;
    if (res !== null && doc !== null && !shown(h, res, doc)) continue;
    if (f === "") {
      g.globalCompositeOperation = "destination-out";
      g.fillStyle = "#000000";
    } else {
      g.globalCompositeOperation = "source-over";
      g.fillStyle = f;
    }
    g.fill(pathOf(h), CUT_FILL_RULE);
  }
  g.globalCompositeOperation = "source-over";
}

/** The target-px box the layer's window covers under V · L (axis-aligned:
 *  a layer turns by quarter turns only), rounded out and cut to the W×H
 *  target. Written into DEV; false when nothing of it is on the target.
 *  Corners are mapped with the matrix `applyLayerTransform` sets. */
const DEV = { x: 0, y: 0, w: 0, h: 0 };

function deviceBox(view: ViewXf, m: Affine, l: Layer, box: { readonly w: number; readonly h: number }, W: number, H: number): boolean {
  const win = visibleBox(l.transform, box.w, box.h);
  const zx = view.zoom;
  const zy = (view as ScaledView).zoomY ?? view.zoom;
  const a = zx * m[0];
  const b = zy * m[1];
  const c = zx * m[2];
  const d = zy * m[3];
  const e = zx * m[4] + view.panX;
  const f = zy * m[5] + view.panY;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let k = 0; k < 4; k++) {
    const u = k & 1 ? win.x + win.w : win.x;
    const v = k & 2 ? win.y + win.h : win.y;
    const x = a * u + c * v + e;
    const y = b * u + d * v + f;
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const bx = Math.max(0, Math.floor(x0));
  const by = Math.max(0, Math.floor(y0));
  const ex = Math.min(W, Math.ceil(x1));
  const ey = Math.min(H, Math.ceil(y1));
  // NaN (a degenerate matrix) fails these too.
  if (!(ex > bx) || !(ey > by)) return false;
  DEV.x = bx;
  DEV.y = by;
  DEV.w = ex - bx;
  DEV.h = ey - by;
  return true;
}

type Affine = readonly [number, number, number, number, number, number];

/** g.setTransform(V · L), with the target's origin moved to (ox, oy) in
 *  target px: the compositor's own layer transform when both are 0. */
function setLayerXf(g: Ctx2D, view: ViewXf, m: Affine, ox: number, oy: number): void {
  const zx = view.zoom;
  const zy = (view as ScaledView).zoomY ?? view.zoom;
  g.setTransform(zx * m[0], zy * m[1], zx * m[2], zy * m[3], zx * m[4] + view.panX - ox, zy * m[5] + view.panY - oy);
}

/** Draw a photo layer that is a piece or carries spots. Called by the
 *  compositor's photo branch once `src`, `box` and the layer matrix `m` are
 *  known, with the transform not yet applied; it saves and restores the
 *  context itself.
 *
 *  A layer with no spot to draw (the usual piece, or spots that are all None)
 *  draws straight onto the target, clipped by its window and outline. One
 *  with a Transparent or colour spot is composed on a scratch that covers
 *  only its on-screen box (the spots must cut THIS layer, not what is under
 *  it), then put back at the layer's opacity in one blit. */
export function drawCutPhoto(
  ctx: Ctx2D,
  view: ViewXf,
  l: Layer,
  src: CanvasImageSource,
  box: { readonly w: number; readonly h: number },
  m: readonly [number, number, number, number, number, number],
  alpha: number,
  res: RenderResources,
  doc: ProjectFile,
): void {
  const piece = l.clip.piece;
  const holes = holesOf(l);
  let spots = false;
  for (let i = 0; i < holes.length && !spots; i++) spots = shown(holes[i]!, res, doc);

  if (!spots) {
    ctx.save();
    setLayerXf(ctx, view, m, 0, 0);
    clipToCrop(ctx, l.transform, box);
    if (piece !== undefined) ctx.clip(pathOf(piece), CUT_FILL_RULE);
    ctx.globalAlpha = alpha;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, box.w, box.h);
    ctx.restore();
    return;
  }

  if (!deviceBox(view, m, l, box, ctx.canvas.width, ctx.canvas.height)) return;
  const { x, y, w, h } = DEV;
  // The export's own scratch when it brings one (never the preview's: it
  // awaits between layers); else the preview's shared one.
  const s = res.cutScratch !== undefined ? res.cutScratch(w, h) : layerScratch(w, h);
  if (!s) return;
  s.save();
  // V · L with the scratch's origin at the box's (whole-pixel) corner, so
  // every pixel lands on the grid it would on the target.
  setLayerXf(s, view, m, x, y);
  clipToCrop(s, l.transform, box);
  if (piece !== undefined) s.clip(pathOf(piece), CUT_FILL_RULE);
  s.globalAlpha = 1;
  s.imageSmoothingEnabled = true;
  s.imageSmoothingQuality = "high";
  s.drawImage(src, 0, 0, box.w, box.h);
  paintSpots(s, holes, res, doc);
  s.restore();
  compositeScratchAt(ctx, s, x, y, w, h, alpha);
}

/** Is the layer point (lx, ly), in the layer's own source px, inside the
 *  piece's outline? The caller has already tested its box. */
export function insidePiece(l: Layer, lx: number, ly: number): boolean {
  const piece = l.clip.piece;
  if (piece === undefined) return true;
  const b = layerBox(l);
  const win = visibleBox(l.transform, b.w, b.h);
  if (!(lx >= win.x && lx <= win.x + win.w && ly >= win.y && ly <= win.y + win.h)) return false;
  const [x, y, w, h] = piece.box;
  if (!(w > 0 && h > 0)) return true;
  return insideOutline(piece.shape, (lx - x) / w, (ly - y) / h);
}

/** Draw a piece or a layer with spots into its layers-panel thumbnail. `g`
 *  already carries the thumbnail's transform into the layer's own px, and
 *  (sw, sh) is the layer box. True when it drew; false = the caller draws the
 *  photo the plain way. The row's canvas holds only this layer, so the spots
 *  are punched into it directly. */
export function pieceThumb(g: CanvasRenderingContext2D, l: Layer, src: CanvasImageSource, sw: number, sh: number): boolean {
  const piece = l.clip.piece;
  const holes = holesOf(l);
  if (piece === undefined && holes.length === 0) return false;
  g.save();
  clipToCrop(g, l.transform, { w: sw, h: sh });
  if (piece !== undefined) g.clip(pathOf(piece), CUT_FILL_RULE);
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, sw, sh);
  paintSpots(g, holes, null, null);
  g.restore();
  return true;
}
