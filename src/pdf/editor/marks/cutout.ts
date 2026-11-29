// The Cut out tool's gesture (0.9.6): drag a box over a page that comes from
// a PDF and that part of the page is lifted out as a piece (a "cutout" mark,
// drawn sharp from the source page) over a fill of the page's own colour (a
// "cutfill" mark, on the spot it left). The two land as ONE history step and
// the new piece is selected, with the tool still Cut out: a drag on the piece
// then moves it (the controller's own-kind press), a drag elsewhere cuts
// again (a tool picked while the piece renders leaves it unselected). The
// colour is sampled and the piece drawn BEFORE the step lands, so the page
// never flashes the hole; meanwhile the dashed box stays up.
// Small and pdf.js-free: the sampling and drawing are the lazy renderer's
// (cut-render.ts, reached through the mark layer).

import type { PdfCutFill, PdfCutout, ProjectFile } from "../../../core/types";
import { toast } from "../../../ui/toast";
import { addCutout, canAddAnnots, newId, type Box } from "../../model";
import { sameEdit, type Env, type Gesture } from "./env";
import { PAGE_FULL } from "./draw";
import { boxFrom } from "./geom";
import { SVG_NS, n2 } from "./render";

/** A drag smaller than this on either side (screen px) cuts nothing. */
export const CUT_MIN_CSS = 4;
export const CUT_NOT_A_PDF_PAGE = "Cut out works on pages that come from a PDF.";
export const CUT_SOURCE_GONE = "This page's PDF can't be opened, so nothing can be cut from it.";
/** The fill a cut gets when its page's colour could not be sampled. */
export const CUT_FALLBACK_FILL = "#ffffff";

/** A cut let go and not landed yet: `released` is the project it lands on. */
interface Pending {
  released: ProjectFile;
}
/** The cuts of each editor still rendering, so that one landing is not taken
 *  for someone else's edit by the others (two quick cuts both land). */
const pendingCuts = new WeakMap<object, Set<Pending>>();

/** The region a drag from (x0, y0) to (x1, y1) cuts on a pageW × pageH page
 *  (page space): the box clamped onto the page; null when a side is under
 *  `min` points. Pure. */
export function cutRegion(x0: number, y0: number, x1: number, y1: number, pageW: number, pageH: number, min: number): Box | null {
  const clamp = (v: number, hi: number): number => Math.min(Math.max(v, 0), hi);
  const ax = clamp(Math.min(x0, x1), pageW);
  const bx = clamp(Math.max(x0, x1), pageW);
  const ay = clamp(Math.min(y0, y1), pageH);
  const by = clamp(Math.max(y0, y1), pageH);
  const w = bx - ax;
  const h = by - ay;
  if (!(w >= min) || !(h >= min) || !(w > 0) || !(h > 0)) return null;
  return [ax, ay, w, h];
}

/** The two marks of a cut, in place (pure): the piece over its own region
 *  with no turn, and the fill on the same box. `fill` null → white. */
export function cutMarks(
  region: Box,
  src: string,
  page: number,
  fill: string | null,
  ids: { piece: string; fill: string },
): { piece: PdfCutout; fill: PdfCutFill } {
  const [x, y, w, h] = region;
  return {
    piece: { id: ids.piece, t: "cutout", x, y, w, h, src, page, cut: [x, y, w, h] },
    fill: { id: ids.fill, t: "cutfill", x, y, w, h, of: ids.piece, c: fill ?? CUT_FALLBACK_FILL },
  };
}

/** Pointer-down with Cut out on page `key` (not on a piece: the controller
 *  gave that press to the piece). Null when nothing can be cut there (a
 *  toast says why). `alive` is the editor's: a cut that settles after it
 *  closed lands nothing. */
export function startCut(env: Env, e: PointerEvent, key: string, alive: () => boolean = () => true): Gesture | null {
  const { ctx } = env;
  const project = ctx.session.project;
  const pg = project.pdf?.pages.find((x) => x.id === key);
  if (!pg) return null;
  if (pg.src === null) {
    toast.refuse(CUT_NOT_A_PDF_PAGE);
    return null;
  }
  const src = pg.src;
  const index = pg.page;
  const doc = ctx.docs.get(src);
  if (!doc || !(index >= 0 && index < doc.numPages)) {
    toast.refuse(CUT_SOURCE_GONE);
    return null;
  }
  if (!canAddAnnots(project, key, 2)) {
    toast.refuse(PAGE_FULL);
    return null;
  }
  const at = env.pt(key, e);
  if (!at) return null;
  const zoom = env.zoom();
  let to = at;
  let box = boxFrom(at.x, at.y, at.x, at.y);
  let node: SVGRectElement | null = null;
  let queued = false;
  let ended = false; // a frame queued by the last move must not redraw it

  const draw = (): void => {
    const f = env.layer.frame(key);
    if (!f) return;
    if (!node || !node.isConnected) {
      node = document.createElementNS(SVG_NS, "rect");
      node.setAttribute("class", "pdfmk-marquee");
      f.live.appendChild(node);
    }
    node.setAttribute("x", n2(box[0]));
    node.setAttribute("y", n2(box[1]));
    node.setAttribute("width", n2(box[2]));
    node.setAttribute("height", n2(box[3]));
  };
  const paint = (): void => {
    queued = false;
    if (!ended) draw();
  };
  const drop = (): void => {
    node?.remove();
    node = null;
  };
  const track = (ev: PointerEvent): void => {
    const q = env.pt(key, ev);
    if (!q) return;
    to = q;
    box = boxFrom(at.x, at.y, q.x, q.y);
    if (!queued) {
      queued = true;
      env.frame(paint);
    }
  };

  /** Still the same editor, mode and page as at the press? */
  const stillValid = (): boolean => {
    if (!alive() || ctx.mode.get() !== "annotate") return false;
    const now = ctx.session.project.pdf?.pages.find((x) => x.id === key);
    return !!now && now.src === src && now.page === index;
  };

  /** `mine.released` is the project as the drag was let go (moved on by each
   *  other cut that lands meanwhile): an undo, a redo or any other edit made
   *  while the piece renders drops the cut, so it never lands over that edit
   *  or clears the redo steps. An autosave's restamp does not count
   *  (sameEdit). */
  async function settle(region: Box, mine: Pending): Promise<void> {
    let fill: string | null = null;
    let r: Awaited<ReturnType<Env["layer"]["cutRenderer"]>> | null = null;
    const ids = { piece: newId(), fill: newId() };
    try {
      r = await env.layer.cutRenderer();
      fill = await r.sampleFill(doc!, index, region);
    } catch {
      fill = null; // pdf.js could not sample: the cut gets white
    }
    const m = cutMarks(region, src, index, fill, ids);
    try {
      // the sharp canvas is ready before the step lands: no flash of the hole
      await r?.prime(m.piece);
    } catch {
      // the piece renders when its node attaches
    }
    drop();
    if (!stillValid() || !sameEdit(ctx.session.project, mine.released)) {
      r?.forget(ids.piece);
      return;
    }
    const before = ctx.session.project;
    ctx.session.commit((p) => addCutout(p, key, m.piece, m.fill));
    if (ctx.session.project === before) {
      r?.forget(ids.piece);
      toast.refuse(PAGE_FULL);
      return;
    }
    // the other cuts let go on the same project now land on this one; one let
    // go before an undo or another edit stays behind it and is dropped
    for (const o of pendingCuts.get(ctx.session) ?? []) if (o !== mine && sameEdit(o.released, before)) o.released = ctx.session.project;
    // its page scrolled away meanwhile: nothing attaches the canvas until the
    // page shows again (then it is drawn afresh), so it is not held till then
    if (!env.layer.frame(key)) r?.forget(ids.piece);
    if (ctx.tools.get().tool === "cutout") ctx.selection.set([{ key, id: ids.piece }]);
  }

  return {
    move: track,
    up(ev) {
      track(ev);
      ended = true;
      const info = env.layer.info(key);
      const region = info ? cutRegion(at.x, at.y, to.x, to.y, info.w, info.h, CUT_MIN_CSS / zoom) : null;
      if (!region) {
        drop();
        return;
      }
      // the box stays up, where it was let go, until the cut lands
      box = region;
      draw();
      const mine: Pending = { released: ctx.session.project };
      let set = pendingCuts.get(ctx.session);
      if (!set) pendingCuts.set(ctx.session, (set = new Set()));
      set.add(mine);
      void settle(region, mine).finally(() => set.delete(mine));
    },
    cancel() {
      ended = true;
      drop();
    },
  };
}
