// The Cut out tool: a part of a page that comes from a PDF is lifted out as a
// piece (a "cutout" mark, drawn sharp from the source page) over a fill of the
// page's own colour (a "cutfill" mark, on the spot it left). The part is cut
// with one of four shapes (0.9.7): a rectangle, an ellipse, a lasso or a
// polygon, all drawn through the gesture both editors share
// (src/image/ink/cut-gesture.ts); this file is the PDF side of it: where a cut
// may start, what it draws while it is made, and how it lands. The two marks
// land as ONE history step and the new piece is selected, with the tool still
// Cut out: a drag on the piece then moves it (the controller's own-kind
// press), a drag elsewhere cuts again (a tool picked while the piece renders
// leaves it unselected). The colour is sampled and the piece drawn BEFORE the
// step lands, so the page never flashes the hole; meanwhile the final outline
// stays up, dashed.
// Small and pdf.js-free: the sampling and drawing are the lazy renderer's
// (cut-render.ts, reached through the mark layer). The gesture and the
// outline code are imported here for their types only: they load when Cut
// out is picked, never with the editor.

import type { CutShape, PdfCutFill, PdfCutout, PdfRotation, ProjectFile } from "../../../core/types";
import type { CutOutline } from "../../../core/cut-outline";
import type { CutPreview, CutTarget } from "../../../image/ink/cut-gesture";
import { toast } from "../../../ui/toast";
import { addCutout, canAddAnnots, newId, type Box } from "../../model";
import { sameEdit, type Env } from "./env";
import { PAGE_FULL } from "./draw";
import { SVG_NS, n2 } from "./render";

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

/** A piece: the part `cut` of page `page` of source `src` (that page's
 *  space), cut to `shape` (absent = the rectangle), drawn into `box` with
 *  content turn `r` (absent or 0 = upright). Pure. The one place a piece is
 *  made, so every piece has the same fields in the same order. */
export function makePiece(id: string, part: { src: string; page: number; cut: Box; shape?: CutShape }, box: Box, r?: PdfRotation): PdfCutout {
  const [x, y, w, h] = box;
  const [cx, cy, cw, ch] = part.cut;
  return {
    id,
    t: "cutout",
    x,
    y,
    w,
    h,
    src: part.src,
    page: part.page,
    cut: [cx, cy, cw, ch],
    ...(r ? { r } : {}),
    ...(part.shape ? { shape: part.shape } : {}),
  };
}

/** The two marks of a cut, in place (pure): the piece over its own region
 *  with no turn, and the fill on the same box with the same outline (one
 *  object, shared). `fill` null → white. */
export function cutMarks(
  region: Box,
  src: string,
  page: number,
  fill: string | null,
  ids: { piece: string; fill: string },
  shape?: CutShape,
): { piece: PdfCutout; fill: PdfCutFill } {
  const [x, y, w, h] = region;
  return {
    piece: makePiece(ids.piece, { src, page, cut: region, ...(shape ? { shape } : {}) }, region),
    fill: { id: ids.fill, t: "cutfill", x, y, w, h, of: ids.piece, c: fill ?? CUT_FALLBACK_FILL, ...(shape ? { shape } : {}) },
  };
}

/** Where a cut starting on page `key` is made (not on a piece: the
 *  controller gave that press to the piece). Null when nothing can be cut
 *  there: a blank or picture page, a source that is not open, a page at its
 *  mark limit (a toast says why), or a page not measured yet (silently).
 *  The target works in that page's unrotated space; its land() samples the
 *  fill, draws the piece and lands both marks. `alive` is the editor's (a
 *  cut that settles after it closed lands nothing); `onEnd` runs once when
 *  the cut ends, landed or dropped; `ring` is the first corner's ring radii
 *  in CSS px [normal, while a release there would close], handed in by the
 *  controller, which has the gesture module loaded. `keep` (0.9.7, the
 *  Elements shelf) adds the landed piece's element to the project in the
 *  same step as the cut, so one Undo takes back the piece, its fill and its
 *  element together; without it a cut lands with nothing else. It is handed
 *  in, not imported, so this file stays free of the shelf's code. */
export function cutTarget(
  env: Env,
  key: string,
  alive: () => boolean,
  onEnd: () => void,
  ring: readonly [number, number],
  keep?: (p: ProjectFile, piece: PdfCutout, rot: PdfRotation) => ProjectFile,
): CutTarget | null {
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
  const info = env.layer.info(key);
  if (!info) return null;
  // the page's display turn at the press: an element placed later on a page
  // turned another way is turned by the difference
  const rot = info.rot;

  // This target's own preview nodes: two cuts (one settling, one being made)
  // never share them.
  let outline: SVGPathElement | null = null;
  let guide: SVGPathElement | null = null;
  let first: SVGCircleElement | null = null;
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    onEnd();
  };

  /** `n` if it still hangs in this frame's live group, else a new one there
   *  (the page was scrolled away and back: its frame is new). */
  function node<T extends SVGElement>(n: T | null, tag: string, live: SVGGElement): T {
    if (n && n.isConnected && n.parentNode === live) return n;
    n?.remove();
    const m = document.createElementNS(SVG_NS, tag) as T;
    live.appendChild(m);
    return m;
  }
  function clear(): void {
    outline?.remove();
    guide?.remove();
    first?.remove();
    outline = guide = first = null;
  }
  function paint(p: CutPreview | null): void {
    if (!p) {
      clear();
      return;
    }
    const f = env.layer.frame(key);
    if (!f) return;
    outline = node(outline, "path", f.live);
    outline.setAttribute("class", "pdfmk-marquee");
    outline.setAttribute("d", p.path);
    if (p.guide) {
      guide = node(guide, "path", f.live);
      guide.setAttribute("class", "pdfmk-cut-guide");
      guide.setAttribute("d", p.guide);
    } else {
      guide?.remove();
      guide = null;
    }
    if (p.first) {
      first = node(first, "circle", f.live);
      first.setAttribute("class", p.first.hot ? "pdfmk-cut-first pdfmk-cut-first--hot" : "pdfmk-cut-first");
      first.setAttribute("cx", n2(p.first.x));
      first.setAttribute("cy", n2(p.first.y));
      first.setAttribute("r", n2((p.first.hot ? ring[1] : ring[0]) / env.zoom()));
    } else {
      first?.remove();
      first = null;
    }
  }

  /** Still the same editor, mode and page as at the press? */
  const stillValid = (): boolean => {
    if (!alive() || ctx.mode.get() !== "annotate") return false;
    const now = ctx.session.project.pdf?.pages.find((x) => x.id === key);
    return !!now && now.src === src && now.page === index;
  };

  /** `mine.released` is the project as the cut was let go (moved on by each
   *  other cut that lands meanwhile): an undo, a redo or any other edit made
   *  while the piece renders drops the cut, so it never lands over that edit
   *  or clears the redo steps. An autosave's restamp does not count
   *  (sameEdit). */
  async function settle(o: CutOutline, mine: Pending): Promise<void> {
    const region: Box = [o.box[0], o.box[1], o.box[2], o.box[3]];
    let fill: string | null = null;
    let r: Awaited<ReturnType<Env["layer"]["cutRenderer"]>> | null = null;
    const ids = { piece: newId(), fill: newId() };
    try {
      r = await env.layer.cutRenderer();
      fill = await r.sampleFill(doc!, index, region, o.shape);
    } catch {
      fill = null; // pdf.js could not sample: the cut gets white
    }
    const m = cutMarks(region, src, index, fill, ids, o.shape);
    try {
      // the sharp canvas is ready before the step lands: no flash of the hole
      await r?.prime(m.piece);
    } catch {
      // the piece renders when its node attaches
    }
    paint(null);
    if (!stillValid() || !sameEdit(ctx.session.project, mine.released)) {
      r?.forget(ids.piece);
      return;
    }
    const before = ctx.session.project;
    // the element only for a cut that landed (a refused one keeps nothing)
    ctx.session.commit((p) => {
      const q = addCutout(p, key, m.piece, m.fill);
      return q === p || !keep ? q : keep(q, m.piece, rot);
    });
    if (ctx.session.project === before) {
      r?.forget(ids.piece);
      toast.refuse(PAGE_FULL);
      return;
    }
    // the other cuts let go on the same project now land on this one; one let
    // go before an undo or another edit stays behind it and is dropped
    for (const q of pendingCuts.get(ctx.session) ?? []) if (q !== mine && sameEdit(q.released, before)) q.released = ctx.session.project;
    // its page scrolled away meanwhile: nothing attaches the canvas until the
    // page shows again (then it is drawn afresh), so it is not held till then
    if (!env.layer.frame(key)) r?.forget(ids.piece);
    if (ctx.tools.get().tool === "cutout") ctx.selection.set([{ key, id: ids.piece }]);
  }

  return {
    toLocal: (x, y) => env.pt(key, { clientX: x, clientY: y }),
    w: info.w,
    h: info.h,
    paint,
    land(o) {
      end();
      // the final outline stays up, where it was let go, until the cut lands
      const mine: Pending = { released: ctx.session.project };
      let set = pendingCuts.get(ctx.session);
      if (!set) pendingCuts.set(ctx.session, (set = new Set()));
      set.add(mine);
      void settle(o, mine).finally(() => set.delete(mine));
    },
    dropped() {
      clear();
      end();
    },
  };
}
