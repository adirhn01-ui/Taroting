// The Elements shelf in the image editor: every cut keeps a small record of
// the piece (the photo FILE, the cut's box and outline in its own px, and the
// look the piece had), so it can be placed again after the piece is deleted.
// An element holds no pixels; its thumbnail and a placement read the photo
// file, which must still be the one it was cut from (path, size, mtime).
//
// Loaded with the Cut out tool (cut-tool.ts imports it), never at start-up.
// The shelf exists only while Cut out is the tool. At rest it holds one
// session subscription (two reference compares per commit); a photo is read
// and decoded once per file while the shelf is shown, and only when a tile
// is on screen or clicked.

import { ipc } from "../../core/ipc";
import { fileStem } from "../../core/format";
import { CUT_SHAPE_TOTAL_POINTS, cutShapePoints, sameCutShape } from "../../core/cut-shape";
import { CUT_FILL_RULE, traceOutline } from "../../core/cut-outline";
import { elementsOf, keepElement, removeElement, clearElements } from "../../core/elements";
import { uid } from "../../core/project";
import type { ClipAdjust, ClipCrop, ClipTransform, CutBox, CutShape, ElementLook, ElementMedia, PhotoElement, ProjectElement, ProjectFile } from "../../core/types";
import { createShelf, type ShelfTile } from "../../ui/elements-shelf";
import { toast } from "../../ui/toast";
import { isIdentityAdjust } from "../adjust/plan";
import type { ImageEditorCtx } from "../context";
import { IMAGE_SCALE_GUARD } from "../geom";
import { cleanPhotoElements, findLayer, holesOf, isPiece, layersOf } from "../layers";
import { adjustInStrips, decodeStill, fetchPhoto } from "../render/photos";
import { loadCutDraw } from "../render/cut-slot";
import { sameEdit } from "../same-edit";
import { addPieceLayer } from "./cut-model";

/** A tile whose photo cannot be read as it was when cut: its tooltip. */
export const PHOTO_ELEMENT_BLOCKED = "The picture this element comes from is missing or has changed";
/** The refusal when such a tile is clicked or dropped. */
export const PHOTO_ELEMENT_REFUSED = `${PHOTO_ELEMENT_BLOCKED}, so it wasn't placed.`;

/** The shape words, as the Cut out chooser names its shapes. */
const SHAPE_WORD: Readonly<Record<"rect" | CutShape["k"], string>> = {
  rect: "Rectangle",
  ellipse: "Ellipse",
  lasso: "Lasso",
  polygon: "Polygon",
};
export const shapeWord = (s: CutShape | undefined): string => SHAPE_WORD[s?.k ?? "rect"];

/** The long side a photo is decoded at for the shelf: enough for a 160 px
 *  thumbnail of a piece that is a small part of it. */
const DECODE_MAX = 1024;
/** How far each further copy placed from the same tile moves, in CSS px. */
const REPEAT_STEP_CSS = 10;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const boxOf = (b: CutBox): Box => ({ x: b[0], y: b[1], w: b[2], h: b[3] });

function meet(a: Box, b: Box): Box | null {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** What an element shows of its photo: `win`, or the box inside the picture. */
function windowOf(e: PhotoElement): Box | null {
  const w = meet(boxOf(e.box), { x: 0, y: 0, w: e.media.width, h: e.media.height });
  return w && e.win ? meet(w, e.win) : w;
}

const fileKey = (m: Pick<ElementMedia, "path" | "size" | "mtimeMs">): string => `${m.path}|${m.size}|${m.mtimeMs}`;

/* ------------------------------------------------------------------ */
/* The record                                                          */
/* ------------------------------------------------------------------ */

/** The element a new piece layer becomes: its file identity, adjustments,
 *  outline box and shape, the window when it is not simply the box inside the
 *  picture (a piece cut from a cropped layer), and its scale, squish, turn
 *  and flips. Null for a layer that is not a piece. Exactly what a load of
 *  the project keeps (it goes through the load's own cleaner), so a project
 *  written by a cut is never rewritten at its next open. */
export function photoElementOf(p: ProjectFile, trackId: string, id: string): PhotoElement | null {
  const l = findLayer(p, trackId);
  if (!l || !isPiece(l)) return null;
  const piece = l.clip.piece!;
  const m = l.media;
  if (typeof m.width !== "number" || typeof m.height !== "number") return null;
  const media: ElementMedia = { path: m.path, size: m.size, mtimeMs: m.mtimeMs, width: m.width, height: m.height };
  if (m.oriented === true) media.oriented = true;
  if (m.noAutorotate === true) media.noAutorotate = true;
  const t = l.transform;
  const look: ElementLook = { scale: t.scale, rotate: t.rotate };
  if (t.sy !== undefined) look.sy = t.sy;
  if (t.flipH) look.flipH = true;
  if (t.flipV) look.flipV = true;
  const raw: PhotoElement = { id, t: "photo", media, box: [piece.box[0], piece.box[1], piece.box[2], piece.box[3]], look };
  if (l.clip.adjust !== undefined) raw.adjust = l.clip.adjust;
  if (piece.shape !== undefined) raw.shape = piece.shape;
  const c = t.crop;
  if (c !== undefined) {
    const d = meet(boxOf(raw.box), { x: 0, y: 0, w: media.width, h: media.height });
    if (d === null || c.x !== d.x || c.y !== d.y || c.w !== d.w || c.h !== d.h) raw.win = { x: c.x, y: c.y, w: c.w, h: c.h };
  }
  return cleanPhotoElements([raw], Infinity)?.[0] ?? null;
}

function sameAdjust(a: ClipAdjust | undefined, b: ClipAdjust | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = Object.keys(a) as (keyof ClipAdjust)[];
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
}

function sameWin(a: ClipCrop | undefined, b: ClipCrop | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

function sameLook(a: ElementLook, b: ElementLook): boolean {
  return a.scale === b.scale && a.sy === b.sy && a.rotate === b.rotate && a.flipH === b.flipH && a.flipV === b.flipV;
}

/** The same thing cut again: the same file, box, outline, window, look and
 *  adjustments. */
export function samePhotoElement(a: ProjectElement, b: PhotoElement): boolean {
  if (a.t !== "photo") return false;
  return (
    a.media.path === b.media.path &&
    a.media.size === b.media.size &&
    a.media.mtimeMs === b.media.mtimeMs &&
    a.box.every((v, i) => v === b.box[i]) &&
    sameCutShape(a.shape, b.shape) &&
    sameWin(a.win, b.win) &&
    sameLook(a.look, b.look) &&
    sameAdjust(a.adjust, b.adjust)
  );
}

/** Outline points the project's layers hold (every piece and every spot). */
function layerPoints(p: ProjectFile): number {
  let n = 0;
  for (const l of layersOf(p)) {
    n += cutShapePoints(l.clip.piece?.shape);
    for (const h of holesOf(l)) n += cutShapePoints(h.shape);
  }
  return n;
}

/** p with the new piece layer `trackId` kept as the newest element (the same
 *  cut again moves its element to the front). The outline budget is what the
 *  layers leave; it is counted only for an element that spends points. p
 *  itself when the layer is not a piece. Pure. */
export function keepPhotoElement(p: ProjectFile, trackId: string): { project: ProjectFile; pushedOut: number } {
  const e = photoElementOf(p, trackId, uid());
  if (e === null) return { project: p, pushedOut: 0 };
  const left = cutShapePoints(e.shape) > 0 ? CUT_SHAPE_TOTAL_POINTS - layerPoints(p) : CUT_SHAPE_TOTAL_POINTS;
  return keepElement(p, e, (o) => samePhotoElement(o, e), left);
}

/** The project with element `e` placed as a new piece layer, its window
 *  centred at canvas point (cx, cy), directly above layer `above` (null =
 *  on top): the size, squish, turn and flips it was cut with, made smaller
 *  only when it would not fit the canvas. No spot is made anywhere (it is a
 *  copy). Null when the piece would show under one source px. Pure. */
export function placePhotoElement(
  p: ProjectFile,
  e: PhotoElement,
  cx: number,
  cy: number,
  above: string | null,
): { project: ProjectFile; trackId: string } | null {
  const win = windowOf(e);
  if (win === null) return null;
  const W = p.timeline.width;
  const H = p.timeline.height;
  const look = e.look;
  const sy = look.sy ?? 1;
  const quarter = look.rotate === 90 || look.rotate === 270;
  const kx = look.scale * win.w;
  const ky = look.scale * sy * win.h;
  const f = Math.min(1, W / (quarter ? ky : kx), H / (quarter ? kx : ky));
  // Never under the scale a load accepts, for the squished axis too.
  const floor = IMAGE_SCALE_GUARD.min / Math.min(1, sy);
  const scale = Math.max(floor, look.scale * (Number.isFinite(f) && f > 0 ? f : 1));
  const transform: Omit<ClipTransform, "crop"> = {
    rotate: look.rotate,
    flipH: look.flipH === true,
    flipV: look.flipV === true,
    scale,
    // the window's centre sits at (W/2 + x, H/2 + y): geom.ts layerToCanvas
    x: cx - W / 2,
    y: cy - H / 2,
    opacity: 1,
  };
  if (look.sy !== undefined) transform.sy = look.sy;
  return addPieceLayer(
    p,
    {
      media: { ...e.media, kind: "image", duration: 0, hasAudio: false },
      ...(e.adjust !== undefined ? { adjust: e.adjust } : {}),
      box: e.box,
      ...(e.shape !== undefined ? { shape: e.shape } : {}),
      ...(e.win !== undefined ? { window: e.win } : {}),
    },
    { above, transform },
  );
}

/* ------------------------------------------------------------------ */
/* The thumbnail                                                       */
/* ------------------------------------------------------------------ */

/** Element `e` drawn as its piece looks (window, adjustments, outline, squish,
 *  turn and flips), fitted in side × side px, from `bmp`, the photo decoded
 *  at any size. */
export function drawPhotoThumb(e: PhotoElement, bmp: ImageBitmap, side: number): HTMLCanvasElement | null {
  const win = windowOf(e);
  if (win === null || !(bmp.width > 0 && bmp.height > 0)) return null;
  const kx = bmp.width / e.media.width;
  const ky = bmp.height / e.media.height;
  const pw = win.w;
  const ph = win.h * (e.look.sy ?? 1);
  const quarter = e.look.rotate === 90 || e.look.rotate === 270;
  const f = side / Math.max(pw, ph);
  const cw = Math.max(1, Math.round(pw * f));
  const ch = Math.max(1, Math.round(ph * f));
  const oc = new OffscreenCanvas(cw, ch);
  try {
    const g = oc.getContext("2d");
    if (!g) return null;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(bmp, win.x * kx, win.y * ky, win.w * kx, win.h * ky, 0, 0, cw, ch);
    if (!isIdentityAdjust(e.adjust)) adjustInStrips(g, cw, ch, e.adjust!);
    if (e.shape !== undefined) {
      // the outline lives in the box; the canvas shows the window
      const sx = cw / win.w;
      const sv = ch / win.h;
      const path = new Path2D();
      traceOutline(path, e.shape, (e.box[0] - win.x) * sx, (e.box[1] - win.y) * sv, e.box[2] * sx, e.box[3] * sv);
      g.globalCompositeOperation = "destination-in";
      g.fill(path, CUT_FILL_RULE);
    }
    const out = document.createElement("canvas");
    out.width = quarter ? ch : cw;
    out.height = quarter ? cw : ch;
    const o = out.getContext("2d");
    if (!o) return null;
    // the layer's own order: flips (and the squish) first, then the turn
    o.translate(out.width / 2, out.height / 2);
    o.rotate((e.look.rotate * Math.PI) / 180);
    o.scale(e.look.flipH ? -1 : 1, e.look.flipV ? -1 : 1);
    o.drawImage(oc, -cw / 2, -ch / 2);
    return out;
  } finally {
    oc.width = 0;
    oc.height = 0;
  }
}

/* ------------------------------------------------------------------ */
/* The shelf                                                           */
/* ------------------------------------------------------------------ */

export interface PhotoShelf {
  /** a tile is being dragged (past its threshold): Escape is the drag's */
  dragging(): boolean;
  dispose(): void;
}

/** One photo file as the shelf found it: decoded, or failed. */
interface FileCheck {
  done: Promise<ImageBitmap | null>;
  /** undefined while it runs */
  bmp?: ImageBitmap | null;
}

const photoElements = (p: ProjectFile): PhotoElement[] => elementsOf(p).filter((e): e is PhotoElement => e.t === "photo");

/** Mount the shelf at the foot of the right-hand panel (`footer` puts it
 *  there and keeps it there). `cancelDraft` drops an open Cut out draft
 *  before a placement. */
export function mountPhotoShelf(ctx: ImageEditorCtx, deps: { footer(node: HTMLElement | null): void; cancelDraft(): void }): PhotoShelf {
  let disposed = false;
  /** the panel the section sits in, once it is there */
  let host: HTMLElement | null = null;
  const files = new Map<string, FileCheck>();
  /** the last placement, so a repeated click offsets its copy */
  let last: { id: string; after: ProjectFile; n: number } | null = null;
  /** the stage's box, measured once per drag */
  let stageRect: DOMRect | null = null;

  const find = (id: string): PhotoElement | undefined => photoElements(ctx.session.project).find((e) => e.id === id);

  /** Read and decode a photo file once: from the layer that already holds it,
   *  else from disk after checking it is still the same file. */
  const check = (m: ElementMedia): Promise<ImageBitmap | null> => {
    const key = fileKey(m);
    const had = files.get(key);
    if (had) return had.done;
    const entry: FileCheck = { done: Promise.resolve(null) };
    entry.done = (async (): Promise<ImageBitmap | null> => {
      let bmp: ImageBitmap | null = null;
      try {
        let blob = ctx.res.blobFor({ ...m, id: "", kind: "image", duration: 0, hasAudio: false });
        if (blob === null) {
          const st = await ipc.fileStat(m.path);
          if (st !== null && st.size === m.size && Math.abs(st.mtimeMs - m.mtimeMs) < 1) blob = await fetchPhoto(m.path);
        }
        if (blob !== null) {
          const long = Math.max(m.width, m.height);
          const k = long > DECODE_MAX ? DECODE_MAX / long : 1;
          bmp = await decodeStill(blob, k < 1 ? { w: m.width * k, h: m.height * k } : undefined);
        }
      } catch {
        bmp = null;
      }
      if (disposed || files.get(key) !== entry) {
        bmp?.close();
        return null;
      }
      entry.bmp = bmp;
      return bmp;
    })();
    files.set(key, entry);
    return entry.done;
  };

  /** Let go of the photos no element names any more. */
  const prune = (): void => {
    const want = new Set(photoElements(ctx.session.project).map((e) => fileKey(e.media)));
    for (const [key, f] of files) {
      if (want.has(key)) continue;
      files.delete(key);
      f.bmp?.close();
    }
  };

  const layerName = (e: PhotoElement): string => {
    const m = e.media;
    for (const l of layersOf(ctx.session.project)) {
      if (l.kind === "photo" && l.media.path === m.path && l.media.size === m.size && l.media.mtimeMs === m.mtimeMs) return l.name;
    }
    return fileStem(m.path);
  };

  const tiles = (): readonly ShelfTile[] => {
    // Nothing until the section is in the panel: the thumbnails' observer
    // watches the panel, which is known only then.
    if (host === null) return [];
    const out: ShelfTile[] = [];
    const list = photoElements(ctx.session.project);
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i]!;
      const word = shapeWord(e.shape);
      out.push({
        id: e.id,
        shape: word,
        describe: `${word}, from ${layerName(e)}`,
        blocked: files.get(fileKey(e.media))?.bmp === null ? PHOTO_ELEMENT_BLOCKED : null,
      });
    }
    return out;
  };

  const thumb = async (id: string, side: number): Promise<HTMLCanvasElement | null> => {
    const e = find(id);
    if (!e) return null;
    const bmp = await check(e.media);
    if (disposed || bmp === null) return null;
    return drawPhotoThumb(e, bmp, side);
  };

  const place = async (id: string, at: { clientX: number; clientY: number } | null): Promise<boolean> => {
    if (disposed || !find(id)) return false;
    let e = find(id)!;
    // A failed file is looked at again on a click: it may be back.
    const key = fileKey(e.media);
    if (files.get(key)?.bmp === null) {
      files.delete(key);
      shelf.refresh();
    }
    const bmp = await check(e.media);
    // Removed meanwhile (its photo was let go of too): nothing to say.
    if (disposed || !find(id)) return false;
    if (bmp === null) {
      shelf.refresh();
      toast.refuse(PHOTO_ELEMENT_REFUSED);
      return false;
    }
    shelf.refresh();
    await loadCutDraw();
    // The project may have moved on meanwhile: place into what it is now.
    const now = disposed ? undefined : find(id);
    if (!now) return false;
    e = now;
    deps.cancelDraft();
    let pt: { clientX: number; clientY: number };
    if (at) pt = at;
    else {
      const r = ctx.stage.getBoundingClientRect();
      pt = { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    }
    const c = ctx.view.clientToCanvas(pt.clientX, pt.clientY);
    const project = ctx.session.project;
    const n = last !== null && last.id === id && sameEdit(project, last.after) ? last.n + 1 : 0;
    const v = ctx.view.store.get();
    const step = n === 0 ? 0 : (REPEAT_STEP_CSS * n * (v.dpr || 1)) / (v.zoom > 0 ? v.zoom : 1);
    const out = placePhotoElement(project, e, c.x + step, c.y + step, ctx.selection.get());
    if (out === null) return false;
    ctx.session.commit(() => out.project);
    ctx.selection.set(out.trackId);
    last = { id, after: ctx.session.project, n };
    return true;
  };

  const shelf = createShelf({
    get scroller(): HTMLElement {
      return host ?? ctx.stage;
    },
    tiles,
    thumb,
    place,
    canDrop: (x, y) => {
      const r = (stageRect ??= ctx.stage.getBoundingClientRect());
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    },
    remove: (id) => ctx.session.commit((p) => removeElement(p, id)),
    clearAll: () => ctx.session.commit((p) => clearElements(p)),
  });
  // a press on the shelf may start a drag: the stage is measured afresh
  const onPress = (): void => {
    stageRect = null;
  };
  shelf.el.addEventListener("pointerdown", onPress, true);
  deps.footer(shelf.el);
  host = (shelf.el.parentNode as HTMLElement | null) ?? ctx.stage;
  shelf.refresh();

  let seenElements = ctx.session.project.elements;
  let seenMedia = ctx.session.project.media;
  const unsub = ctx.session.store.subscribe((p) => {
    if (disposed || (p.elements === seenElements && p.media === seenMedia)) return;
    if (p.elements !== seenElements) prune();
    seenElements = p.elements;
    seenMedia = p.media;
    shelf.refresh();
  });

  return {
    // the shelf's drag ghost is the only one an image editor ever shows
    dragging: () => !disposed && document.querySelector(".media-drag-ghost") !== null,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsub();
      shelf.el.removeEventListener("pointerdown", onPress, true);
      shelf.dispose();
      deps.footer(null);
      for (const f of files.values()) f.bmp?.close();
      files.clear();
    },
  };
}
