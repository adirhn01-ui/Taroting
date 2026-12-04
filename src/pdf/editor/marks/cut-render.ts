// The cut-out renderer (0.9.6). A cut-out shows the cut part of its source
// page SHARP: pdf.js draws that part (content only: no widgets, links or the
// source's own annotations, as in the export) into a canvas sized to what the
// piece shows at the current zoom, and the canvas fills the piece's upright
// frame (marks.css). It also samples a page's own colour around a new cut for
// its fill. A lazy chunk of its own: the mark layer imports it on the first
// cut-out it paints, so a project without one never loads it.
//
// Timing: one render in flight (the strip already keeps two on the shared
// worker). Every frame of a move or resize makes a new mark object and so a
// new node; the piece's canvas is handed to it (a DOM move, no render). A
// resize, squish or zoom only stretches the canvas until CUT_SETTLE_MS after
// the last change, then draws it once at the new size. The layout listener
// exists only while there is a piece (or a placeholder) to look after, the
// settle timer only for that short wait: nothing runs at rest.
//
// (0.9.7) A shaped cut (ellipse, lasso, polygon) still draws its whole box
// here: the piece's node clips it (render.ts). The outline code is read
// through geom.ts's kit, never imported: a project whose pieces are all
// rectangles loads this chunk and must not load the outline code with it.
// It also draws the Elements shelf's thumbnails (thumb), one when asked: the
// shelf asks only for tiles on screen, one at a time.

import type { CutShape, PdfCutout, PdfElement } from "../../../core/types";
import type { Box } from "../../model";
import type { PdfDoc, PdfEditorCtx } from "../../types";
import { CANVAS_MAX_AREA, backingSize } from "../../view/math";
import { loadPdfjs, type PDFDocumentProxy } from "../../view/pdfjs";
import { frameOf, outlineKit } from "./geom";

/** The loaded outline code, as geom.ts holds it. */
type OutlineKit = NonNullable<ReturnType<typeof outlineKit>>;

/** Quiet time after a resize or zoom before a piece is drawn again (the strip's SETTLE_MS). */
export const CUT_SETTLE_MS = 150;
/** Backing pixels of every piece canvas together (~128 MB of RGBA). */
export const PIECE_PIXEL_BUDGET = 32_000_000;
/** The fill sample's longer side, px. */
export const SAMPLE_MAX_PX = 160;

export interface PageLike {
  userUnit?: number;
  getViewport(o: { scale: number; rotation: number }): { width: number; height: number };
  render(o: Record<string, unknown>): { promise: Promise<void>; cancel(): void };
  cleanup(): unknown;
}

/** What the renderer needs from pdf.js and the DOM (tests hand in fakes). */
export interface CutIo {
  page(doc: PdfDoc, index: number): Promise<PageLike>;
  /** pdfjs.AnnotationMode.DISABLE */
  disabled(): Promise<number>;
  dpr(): number;
  canvas(): HTMLCanvasElement;
}

const domIo: CutIo = {
  page: (doc, index) => (doc.doc as PDFDocumentProxy).getPage(index + 1) as unknown as Promise<PageLike>,
  disabled: async () => (await loadPdfjs()).AnnotationMode.DISABLE,
  dpr: () => (typeof window !== "undefined" && window.devicePixelRatio) || 1,
  canvas: () => document.createElement("canvas"),
};
let testIo: CutIo | null = null;
/** Tests hand in their own pdf.js and canvas (node has neither). */
export function setCutIo(io: CutIo | null): void {
  testIo = io;
}
const ioNow = (): CutIo => testIo ?? domIo;

export interface CutRenderer {
  /** a piece node was built: fill it (adopting the canvas of the same mark id
   *  if one is shown or primed; else render it). Placeholders are tracked
   *  so a source that opens later gets them rebuilt. */
  attach(node: SVGElement, a: PdfCutout, key: string): void;
  /** a node left the page: free its canvas unless a newer node took it */
  detach(node: SVGElement): void;
  /** render `a` now at the current zoom and hold it for its first attach */
  prime(a: PdfCutout): Promise<void>;
  forget(id: string): void;
  /** the page's own colour around `region` of page `index` (hex), or null.
   *  With `shape` (0.9.7) only the outline is left out of the count, so the
   *  box's corners outside an ellipse or a lasso count too. */
  sampleFill(doc: PdfDoc, index: number, region: Box, shape?: CutShape): Promise<string | null>;
  /** (0.9.7) element `e`'s picture fitted in side × side device px: the cut
   *  part of its page, clipped to its outline and turned as its page was
   *  shown. Null when its source is not open, its page is outside the
   *  document, pdf.js fails, or the renderer was disposed meanwhile. */
  thumb(e: PdfElement, side: number): Promise<HTMLCanvasElement | null>;
  /** can `a` be drawn now: its source open, its page inside the document,
   *  and that page not known to fail with this very document (a failure is
   *  not retried until the source is opened again, e.g. after Locate). The
   *  mark layer builds a placeholder for a cut-out that can't. */
  drawable(a: PdfCutout): boolean;
  dispose(): void;
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** The render transform that puts the cut part of the page (page space,
 *  viewport at scale 1) onto a bw × bh canvas, stretched to fill it. */
export function pieceRenderTransform(cut: Box, bw: number, bh: number): [number, number, number, number, number, number] {
  const kx = bw / cut[2];
  const ky = bh / cut[3];
  // `0 -` so a cut at the page's edge gives 0, not -0
  return [kx, 0, 0, ky, 0 - cut[0] * kx, 0 - cut[1] * ky];
}

/** A piece canvas's backing size: the strip's per-canvas caps (8192 side,
 *  16.7 MP) for its frame at this zoom and device ratio, then scaled down
 *  uniformly so it fits what is left of PIECE_PIXEL_BUDGET. Never under 1×1. */
export function pieceBacking(frameW: number, frameH: number, zoom: number, dpr: number, budgetLeft: number): { bw: number; bh: number } {
  const { bw, bh } = backingSize(frameW * zoom, frameH * zoom, dpr);
  const room = budgetLeft >= 1 ? Math.floor(budgetLeft) : 1;
  if (bw * bh <= room) return { bw, bh };
  const k = Math.sqrt(room / (bw * bh));
  return { bw: Math.max(1, Math.floor(bw * k)), bh: Math.max(1, Math.floor(bh * k)) };
}

/** A piece's backing size kept at or under the strip's own sharpness for its
 *  source page: pdf.js draws the WHOLE page through the piece's transform, and
 *  some of what it draws (image masks) gets a scratch canvas the size of its
 *  whole box at that scale, so a magnified piece would allocate far more than
 *  its own canvas. Capped, the page at the piece's scale is at most
 *  `maxArea` pixels, as the strip's page canvases are. Never under 1×1. */
export function capPieceScale(bw: number, bh: number, cut: Box, pageW: number, pageH: number, maxArea: number = CANVAS_MAX_AREA): { bw: number; bh: number } {
  const s = pageW * pageH * (bw / cut[2]) * (bh / cut[3]);
  if (!(Number.isFinite(s) && s > maxArea)) return { bw, bh };
  const k = Math.sqrt(maxArea / s);
  return { bw: Math.max(1, Math.floor(bw * k)), bh: Math.max(1, Math.floor(bh * k)) };
}

/** One piece's share of `room` backing pixels when the pieces together want
 *  `sumFull`: all of `full` when they fit, else every piece scaled by the same
 *  factor, so no piece is starved by the order they are drawn in. */
export function fairShare(full: { bw: number; bh: number }, sumFull: number, room: number): { bw: number; bh: number } {
  if (sumFull <= room) return full;
  const k = room >= 1 ? Math.sqrt(room / sumFull) : 0;
  return { bw: Math.max(1, Math.floor(full.bw * k)), bh: Math.max(1, Math.floor(full.bh * k)) };
}

/** Where a new cut's fill colour is sampled (page space): `rect` = the region
 *  grown by a margin (8 % of its shorter side, 3..12 pt) and clamped to the
 *  page; `inner` = what is left out of the count — the region itself, or,
 *  for a region that is the whole page, the region shrunk by the margin (the
 *  band just inside the page's edge is then what counts). */
export function fillSampleRect(region: Box, pageW: number, pageH: number): { rect: Box; inner: Box } {
  const [x, y, w, h] = region;
  const m = Math.min(Math.max(Math.round(Math.min(w, h) * 0.08), 3), 12);
  const x0 = Math.max(0, x - m);
  const y0 = Math.max(0, y - m);
  const x1 = Math.min(pageW, x + w + m);
  const y1 = Math.min(pageH, y + h + m);
  const rect: Box = [x0, y0, x1 - x0, y1 - y0];
  if (x0 >= x && y0 >= y && x1 <= x + w && y1 <= y + h) {
    const iw = Math.max(0, w - 2 * m);
    const ih = Math.max(0, h - 2 * m);
    return { rect, inner: [x + (w - iw) / 2, y + (h - ih) / 2, iw, ih] };
  }
  return { rect, inner: region };
}

/** The most common colour of RGBA `data` (w × h px) outside `exclude` (a px
 *  rect, grown outward by 1 px so its antialiased edge does not count):
 *  pixels binned by 4 bits per channel, the fullest bin wins (the lowest bin
 *  on a tie), its mean is the answer as lowercase #rrggbb. The MODE, not the
 *  mean: text on paper is paper. null when no pixel counts.
 *  With `mask` (0.9.7; RGBA of the same size, see outlineMask) a pixel is
 *  left out where the mask has any alpha instead, and `exclude` is ignored. */
export function modeColor(data: Uint8ClampedArray, w: number, h: number, exclude: Box, mask?: Uint8ClampedArray): string | null {
  if (mask) return maskedMode(data, w, h, mask);
  const has = exclude[2] > 0 && exclude[3] > 0;
  const ex0 = Math.floor(exclude[0]) - 1;
  const ey0 = Math.floor(exclude[1]) - 1;
  const ex1 = Math.ceil(exclude[0] + exclude[2]) + 1;
  const ey1 = Math.ceil(exclude[1] + exclude[3]) + 1;
  const count = new Uint32Array(4096);
  const sum = new Float64Array(4096 * 3);
  for (let y = 0; y < h; y++) {
    const rowOut = !has || y < ey0 || y >= ey1;
    for (let x = 0; x < w; x++) {
      if (!rowOut && x >= ex0 && x < ex1) continue;
      const i = (y * w + x) * 4;
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      count[bin]!++;
      sum[bin * 3] = sum[bin * 3]! + r;
      sum[bin * 3 + 1] = sum[bin * 3 + 1]! + g;
      sum[bin * 3 + 2] = sum[bin * 3 + 2]! + b;
    }
  }
  return fullestBin(count, sum);
}

/** modeColor's count over the pixels a mask leaves out. */
function maskedMode(data: Uint8ClampedArray, w: number, h: number, mask: Uint8ClampedArray): string | null {
  const count = new Uint32Array(4096);
  const sum = new Float64Array(4096 * 3);
  const n = Math.min(w * h * 4, data.length, mask.length);
  for (let i = 0; i + 3 < n; i += 4) {
    if (mask[i + 3]! > 0) continue;
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const bin = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    count[bin]!++;
    sum[bin * 3] = sum[bin * 3]! + r;
    sum[bin * 3 + 1] = sum[bin * 3 + 1]! + g;
    sum[bin * 3 + 2] = sum[bin * 3 + 2]! + b;
  }
  return fullestBin(count, sum);
}

/** The fullest bin's mean colour (the lowest bin on a tie), or null. */
function fullestBin(count: Uint32Array, sum: Float64Array): string | null {
  let best = -1;
  let most = 0;
  for (let k = 0; k < 4096; k++) {
    if (count[k]! > most) {
      most = count[k]!;
      best = k;
    }
  }
  if (best < 0) return null;
  const hex = (v: number): string => Math.min(255, Math.max(0, Math.round(v / most))).toString(16).padStart(2, "0");
  return `#${hex(sum[best * 3]!)}${hex(sum[best * 3 + 1]!)}${hex(sum[best * 3 + 2]!)}`;
}

/** The outline drawn into a cw × ch canvas as sample pixels (scale `s` from
 *  page space, `rect` = the sample's page rect): filled with the cut's fill
 *  rule and stroked 2 px wide, so it is grown 1 px for its antialiased edge,
 *  as the rectangle is. Its RGBA, or null when there is no Path2D, no 2D
 *  context or the drawing throws (then the rectangle rule applies). The
 *  canvas is freed either way. */
export function outlineMask(k: OutlineKit, canvas: HTMLCanvasElement, cw: number, ch: number, s: number, rect: Box, region: Box, shape: CutShape): Uint8ClampedArray | null {
  try {
    if (typeof Path2D !== "function") return null;
    canvas.width = cw;
    canvas.height = ch;
    const g = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!g) return null;
    g.setTransform(s, 0, 0, s, 0 - rect[0] * s, 0 - rect[1] * s);
    const path = new Path2D();
    k.traceOutline(path, shape, region[0], region[1], region[2], region[3]);
    g.fillStyle = "#000";
    g.fill(path, k.CUT_FILL_RULE);
    g.strokeStyle = "#000";
    g.lineWidth = 2 / s;
    g.stroke(path);
    return g.getImageData(0, 0, cw, ch).data;
  } catch {
    return null;
  } finally {
    freeCanvas(canvas);
  }
}

/* ------------------------------------------------------------------ */
/* The renderer                                                        */
/* ------------------------------------------------------------------ */

interface Entry {
  a: PdfCutout;
  key: string;
  node: SVGElement;
  canvas: HTMLCanvasElement | null;
  /** the canvas's backing size */
  bw: number;
  bh: number;
  /** bumped by every new render and by detach: a late result is dropped */
  gen: number;
  task: { cancel(): void } | null;
  queued: boolean;
}

function freeCanvas(c: HTMLCanvasElement | null): void {
  if (!c) return;
  c.width = 0;
  c.height = 0;
  c.remove();
}

const boxIn = (node: SVGElement): Element | null => node.querySelector(".pdfmk-cutout__box");

export function createCutRenderer(ctx: PdfEditorCtx, refresh: (key: string, a: PdfCutout) => void): CutRenderer {
  let disposed = false;
  /** shown pieces, by mark id */
  const entries = new Map<string, Entry>();
  /** placeholder nodes waiting for their source */
  const holds = new Map<SVGElement, { a: PdfCutout; key: string }>();
  /** canvases rendered ahead of their first attach (a new cut), by mark id */
  const primed = new Map<string, { a: PdfCutout; canvas: HTMLCanvasElement; bw: number; bh: number }>();
  /** pages that failed to draw, per opened document */
  const failed = new WeakMap<PdfDoc, Set<number>>();
  /** the page proxies pieces drew from, by "src|page" (cleaned when the last goes) */
  const pages = new Map<string, PageLike>();
  const queue: Entry[] = [];
  let busy = false;
  let settle: ReturnType<typeof setTimeout> | null = null;
  let unLayout: (() => void) | null = null;

  const zoom = (): number => ctx.view.state.get().zoom;

  function drawable(a: PdfCutout): boolean {
    const doc = ctx.docs.get(a.src);
    return !!doc && Number.isInteger(a.page) && a.page >= 0 && a.page < doc.numPages && !failed.get(doc)?.has(a.page);
  }

  const fulls = new WeakMap<PdfCutout, { z: number; d: number; paged: boolean; bw: number; bh: number }>();

  /** The size a piece would have with the budget to itself: the strip's caps
   *  for its frame at this zoom, kept to its page's own sharpness once that
   *  page is known (`page`, or the proxy it last drew from). */
  function fullOf(a: PdfCutout, page?: PageLike): { bw: number; bh: number } {
    const z = zoom();
    const d = ioNow().dpr();
    // Every piece's size is asked again whenever one of them changes, on each
    // frame of a drag too: a mark object is never changed in place, so its
    // answer for this zoom and pixel ratio is kept (until its page is known).
    const m = fulls.get(a);
    if (m && m.z === z && m.d === d && m.paged) return m;
    const pg = page ?? pages.get(`${a.src}|${a.page}`);
    if (m && m.z === z && m.d === d && !pg) return m;
    const { W, H } = frameOf(a);
    let b = pieceBacking(W, H, z, d, Infinity);
    if (pg) {
      const vp = pg.getViewport({ scale: 1 / (pg.userUnit || 1), rotation: 0 });
      b = capPieceScale(b.bw, b.bh, a.cut, vp.width, vp.height);
    }
    const kept = { z, d, paged: !!pg, bw: b.bw, bh: b.bh };
    fulls.set(a, kept);
    return kept;
  }

  /** What `a` is drawn at: its full size, or, when the shown pieces (with `a`,
   *  which may be a new cut not shown yet) want more than the budget leaves
   *  after the primed canvases, the same fraction of it as every other piece.
   *  It depends on the pieces, never on which was drawn first. */
  function wanted(a: PdfCutout, page?: PageLike): { bw: number; bh: number } {
    const full = fullOf(a, page);
    let sum = full.bw * full.bh;
    for (const x of entries.values()) {
      if (x.a.id === a.id) continue;
      const f = fullOf(x.a);
      sum += f.bw * f.bh;
    }
    let held = 0;
    for (const p of primed.values()) if (p.a.id !== a.id) held += p.bw * p.bh;
    return fairShare(full, sum, PIECE_PIXEL_BUDGET - held);
  }

  function sizeChanged(e: Entry): boolean {
    const w = wanted(e.a);
    return w.bw !== e.bw || w.bh !== e.bh;
  }

  /** A drawn piece no longer has the size it should (the pieces' shares moved). */
  function anyStale(): boolean {
    for (const x of entries.values()) if (x.canvas && !x.task && !x.queued && sizeChanged(x)) return true;
    return false;
  }

  function listen(): void {
    if (!unLayout && !disposed && (entries.size > 0 || holds.size > 0)) unLayout = ctx.view.on("layout", onLayout);
  }

  function maybeQuiet(): void {
    if (entries.size > 0 || holds.size > 0) return;
    unLayout?.();
    unLayout = null;
    if (settle !== null) clearTimeout(settle);
    settle = null;
  }

  function arm(): void {
    if (disposed) return;
    if (settle !== null) clearTimeout(settle);
    settle = setTimeout(onSettle, CUT_SETTLE_MS);
  }

  function onSettle(): void {
    settle = null;
    if (disposed) return;
    for (const e of entries.values()) {
      if (e.task || e.queued) continue;
      if (!e.canvas || sizeChanged(e)) enqueue(e);
    }
  }

  function onLayout(): void {
    if (disposed) return;
    // a source opened since (Locate): its placeholders become pieces
    for (const [, h] of [...holds]) if (drawable(h.a)) refresh(h.key, h.a);
    if (entries.size > 0) arm();
  }

  function enqueue(e: Entry): void {
    if (!e.queued) {
      e.queued = true;
      queue.push(e);
    }
    void pump();
  }

  async function pump(): Promise<void> {
    if (busy || disposed) return;
    const e = queue.shift();
    if (!e) return;
    e.queued = false;
    if (entries.get(e.a.id) === e) {
      busy = true;
      try {
        await draw(e);
      } finally {
        busy = false;
      }
    }
    void pump();
  }

  /** Is page `index` of `src` still read by a piece (shown or primed)? */
  function inUse(src: string, index: number): boolean {
    for (const e of entries.values()) if (e.a.src === src && e.a.page === index) return true;
    for (const p of primed.values()) if (p.a.src === src && p.a.page === index) return true;
    return false;
  }

  /** Drop a page proxy's operator lists unless the strip shows that page itself. */
  function cleanPage(page: PageLike, src: string, index: number): void {
    const shown = ctx.session.project.pdf?.pages.some((pg) => pg.src === src && pg.page === index && ctx.view.overlay(pg.id) !== null);
    if (shown) return;
    try {
      page.cleanup();
    } catch {
      // a document destroyed meanwhile (Locate): nothing left to free
    }
  }

  /** The entry's page as `src|page`: drop its proxy's operator lists when no
   *  piece uses it any more and the strip does not show that page itself. */
  function release(a: PdfCutout): void {
    const k = `${a.src}|${a.page}`;
    const page = pages.get(k);
    if (!page) return;
    if (inUse(a.src, a.page)) return;
    pages.delete(k);
    cleanPage(page, a.src, a.page);
  }

  function removeEntry(e: Entry): void {
    if (entries.get(e.a.id) !== e) return;
    entries.delete(e.a.id);
    e.gen++;
    e.task?.cancel();
    e.task = null;
    freeCanvas(e.canvas);
    e.canvas = null;
    release(e.a);
    // its pixels are free: the others may grow into them after the settle
    if (entries.size > 0) arm();
  }

  /** The piece can't be drawn after all: the layer draws its placeholder. */
  function toPlaceholder(e: Entry): void {
    removeEntry(e);
    refresh(e.key, e.a);
    maybeQuiet();
  }

  async function renderInto(page: PageLike, cut: Box, bw: number, bh: number, mode: number, onTask: (t: { cancel(): void }) => void): Promise<HTMLCanvasElement> {
    const canvas = ioNow().canvas();
    canvas.className = "pdfmk-cutout__canvas";
    canvas.width = bw;
    canvas.height = bh;
    // pdf.js makes its own context OPAQUE (alpha: false) when the canvas has
    // none yet, and an opaque canvas starts black: the transparent background
    // would then leave the piece black wherever its page has no ink. Made
    // here first, the context keeps its alpha and pdf.js reuses it.
    canvas.getContext("2d", { alpha: true });
    try {
      const task = page.render({
        canvas,
        viewport: page.getViewport({ scale: 1 / (page.userUnit || 1), rotation: 0 }),
        transform: pieceRenderTransform(cut, bw, bh),
        annotationMode: mode,
        background: "rgba(0,0,0,0)",
      });
      onTask(task);
      await task.promise;
      return canvas;
    } catch (err) {
      freeCanvas(canvas);
      throw err;
    }
  }

  async function draw(e: Entry): Promise<void> {
    const a = e.a;
    const doc = ctx.docs.get(a.src);
    if (!doc || !drawable(a)) {
      toPlaceholder(e);
      return;
    }
    const gen = ++e.gen;
    const stale = (): boolean => disposed || e.gen !== gen || entries.get(a.id) !== e;
    const io = ioNow();
    try {
      const page = await io.page(doc, a.page);
      pages.set(`${a.src}|${a.page}`, page);
      const mode = await io.disabled();
      if (stale()) return;
      // the newest mark object: it may have been resized while pdf.js answered
      const { bw, bh } = wanted(e.a);
      const canvas = await renderInto(page, e.a.cut, bw, bh, mode, (t) => (e.task = t));
      e.task = null;
      if (stale()) {
        freeCanvas(canvas);
        return;
      }
      freeCanvas(e.canvas);
      e.canvas = canvas;
      e.bw = bw;
      e.bh = bh;
      boxIn(e.node)?.appendChild(canvas);
      // resized again while it drew, or its page's size (now known) moved the
      // other pieces' shares: once more after the settle
      if (anyStale()) arm();
    } catch {
      if (e.gen === gen) e.task = null;
      if (stale()) return;
      // a page pdf.js can't give or draw: placeholder, never retried with this document
      let set = failed.get(doc);
      if (!set) failed.set(doc, (set = new Set()));
      set.add(a.page);
      toPlaceholder(e);
    }
  }

  return {
    drawable,

    attach(node, a, key) {
      if (disposed) return;
      if (node.classList.contains("pdfmk-missing")) {
        holds.set(node, { a, key });
        listen();
        return;
      }
      const box = boxIn(node);
      if (!box) return;
      const have = entries.get(a.id);
      if (have) {
        have.node = node;
        have.a = a;
        have.key = key;
        if (have.canvas) {
          box.appendChild(have.canvas);
          // resized, it may also move the other pieces' shares
          if (anyStale()) arm();
        } else if (!have.task && !have.queued) enqueue(have);
        return;
      }
      const e: Entry = { a, key, node, canvas: null, bw: 0, bh: 0, gen: 0, task: null, queued: false };
      entries.set(a.id, e);
      listen();
      const p = primed.get(a.id);
      if (p) {
        primed.delete(a.id);
        e.canvas = p.canvas;
        e.bw = p.bw;
        e.bh = p.bh;
        box.appendChild(p.canvas);
        // a new piece: the ones already drawn may now hold more than their share
        if (anyStale()) arm();
        return;
      }
      enqueue(e);
    },

    detach(node) {
      if (holds.delete(node)) {
        maybeQuiet();
        return;
      }
      const id = node.getAttribute("data-id");
      const e = id === null ? undefined : entries.get(id);
      if (!e || e.node !== node) return;
      removeEntry(e);
      maybeQuiet();
    },

    async prime(a) {
      if (disposed || !drawable(a)) return;
      const doc = ctx.docs.get(a.src)!;
      try {
        const io = ioNow();
        const page = await io.page(doc, a.page);
        const mode = await io.disabled();
        if (disposed) return;
        const { bw, bh } = wanted(a, page);
        const canvas = await renderInto(page, a.cut, bw, bh, mode, () => {});
        if (disposed || entries.has(a.id)) {
          freeCanvas(canvas);
          return;
        }
        pages.set(`${a.src}|${a.page}`, page);
        freeCanvas(primed.get(a.id)?.canvas ?? null);
        primed.set(a.id, { a, canvas, bw, bh });
      } catch {
        // the piece renders when its node attaches
      }
    },

    forget(id) {
      const p = primed.get(id);
      if (!p) return;
      primed.delete(id);
      freeCanvas(p.canvas);
    },

    async sampleFill(doc, index, region, shape) {
      if (disposed || !(Number.isInteger(index) && index >= 0 && index < doc.numPages)) return null;
      let canvas: HTMLCanvasElement | null = null;
      try {
        const io = ioNow();
        const page = await io.page(doc, index);
        const mode = await io.disabled();
        if (disposed) return null;
        const vp = page.getViewport({ scale: 1 / (page.userUnit || 1), rotation: 0 });
        const { rect, inner } = fillSampleRect(region, vp.width, vp.height);
        if (!(rect[2] > 0 && rect[3] > 0)) return null;
        const s = Math.min(2, SAMPLE_MAX_PX / Math.max(rect[2], rect[3]));
        const cw = Math.max(1, Math.round(rect[2] * s));
        const ch = Math.max(1, Math.round(rect[3] * s));
        canvas = io.canvas();
        canvas.width = cw;
        canvas.height = ch;
        await page.render({ canvas, viewport: vp, transform: [s, 0, 0, s, 0 - rect[0] * s, 0 - rect[1] * s], annotationMode: mode, background: "#ffffff" }).promise;
        if (disposed) return null;
        const g = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
        if (!g) return null;
        const data = g.getImageData(0, 0, cw, ch).data;
        const ex: Box = [(inner[0] - rect[0]) * s, (inner[1] - rect[1]) * s, inner[2] * s, inner[3] * s];
        const k = shape ? outlineKit() : null;
        const mask = k && shape ? outlineMask(k, io.canvas(), cw, ch, s, rect, region, shape) : null;
        // an outline covering every sampled pixel leaves nothing: the band rule then
        return mask ? (modeColor(data, cw, ch, ex, mask) ?? modeColor(data, cw, ch, ex)) : modeColor(data, cw, ch, ex);
      } catch {
        return null;
      } finally {
        freeCanvas(canvas);
      }
    },

    async thumb(e, side) {
      const doc = ctx.docs.get(e.src);
      if (disposed || !doc || !(Number.isInteger(e.page) && e.page >= 0 && e.page < doc.numPages)) return null;
      if (!(side >= 1)) return null;
      const io = ioNow();
      let page: PageLike | null = null;
      let drawn: HTMLCanvasElement | null = null;
      let turned: HTMLCanvasElement | null = null;
      try {
        page = await io.page(doc, e.page);
        const mode = await io.disabled();
        if (disposed) return null;
        // the longer side fills the tile, whichever way the page was turned
        const quarter = e.rot === 90 || e.rot === 270;
        const k = side / Math.max(e.cut[2], e.cut[3]);
        const vp = page.getViewport({ scale: 1 / (page.userUnit || 1), rotation: 0 });
        // a tiny cut of a big page must not ask pdf.js for a huge page raster
        const { bw, bh } = capPieceScale(Math.max(1, Math.round(e.cut[2] * k)), Math.max(1, Math.round(e.cut[3] * k)), e.cut, vp.width, vp.height);
        drawn = await renderInto(page, e.cut, bw, bh, mode, () => {});
        drawn.className = "";
        if (disposed) return null;
        const kit = e.shape ? outlineKit() : null;
        if (kit && e.shape && typeof Path2D === "function") {
          // keep only what lies inside the outline, as the piece's clip does
          const g = drawn.getContext("2d") as CanvasRenderingContext2D | null;
          if (g) {
            g.save();
            g.setTransform(1, 0, 0, 1, 0, 0);
            g.globalCompositeOperation = "destination-in";
            const path = new Path2D();
            kit.traceOutline(path, e.shape, 0, 0, bw, bh);
            g.fill(path, kit.CUT_FILL_RULE);
            g.restore();
          }
        }
        if (!e.rot) {
          const out = drawn;
          drawn = null;
          return out;
        }
        turned = io.canvas();
        turned.width = quarter ? bh : bw;
        turned.height = quarter ? bw : bh;
        const g2 = turned.getContext("2d") as CanvasRenderingContext2D | null;
        if (!g2) return null;
        g2.translate(turned.width / 2, turned.height / 2);
        g2.rotate((e.rot * Math.PI) / 180);
        g2.drawImage(drawn, -bw / 2, -bh / 2);
        const out = turned;
        turned = null;
        return out;
      } catch {
        return null;
      } finally {
        freeCanvas(drawn);
        freeCanvas(turned);
        // the proxy is not kept for a thumbnail: its lists go unless a piece
        // or the strip still reads that page
        if (page && !pages.has(`${e.src}|${e.page}`) && !inUse(e.src, e.page)) cleanPage(page, e.src, e.page);
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      if (settle !== null) clearTimeout(settle);
      settle = null;
      unLayout?.();
      unLayout = null;
      for (const e of entries.values()) {
        e.gen++;
        e.task?.cancel();
        e.task = null;
        freeCanvas(e.canvas);
        e.canvas = null;
      }
      entries.clear();
      queue.length = 0;
      holds.clear();
      for (const p of primed.values()) freeCanvas(p.canvas);
      primed.clear();
      pages.clear();
    },
  };
}
