// The Elements shelf in the PDF editor (0.9.7): every cut keeps a small
// record of what was cut (its source, page, cut rectangle and outline), and
// the shelf shows those records while Cut out is the tool, so a piece can be
// placed again after it was deleted. A record holds no pixels: a placed one
// is an ordinary piece, drawn sharp from its source page like any other.
//
// Loaded with the Cut out code (the controller's loadCut), never with the
// editor. Nothing here runs until Cut out is picked; while the shelf is shown
// it holds one session subscription, and the shelf's own nodes.

import type { PdfCutout, PdfElement, PdfRotation, ProjectElement, ProjectFile } from "../../../core/types";
import { CUT_SHAPE_TOTAL_POINTS, cutShapePoints, sameCutShape } from "../../../core/cut-shape";
import { ELEMENTS_FULL_NOTICE, clearElements, elementsOf, keepElement, removeElement } from "../../../core/elements";
import { createShelf, type ShelfTile } from "../../../ui/elements-shelf";
import { toast } from "../../../ui/toast";
import { canAddAnnots, newId, pasteAnnots, turnCutout } from "../../model";
import type { PdfEditorCtx } from "../../types";
import { PASTE_STEP } from "./clipboard";
import { makePiece } from "./cutout";
import { PAGE_FULL } from "./draw";
import { sameEdit } from "./env";
import { screenToPageDelta } from "./geom";
import type { MarkLayer } from "./layer";

export { ELEMENTS_FULL_NOTICE };

/** A tile whose PDF is not open (moved, deleted, or not located yet). */
export const ELEMENT_SOURCE_GONE = "The PDF this element comes from can't be opened";
/** A tile whose page is past the end of its PDF as it is now on disk. */
export const ELEMENT_PAGE_GONE = "The page this element comes from is no longer in its PDF";
/** Said after either reason when a click or a drop is refused. */
export const NOT_PLACED = ", so it wasn't placed.";

/** The Cut out chooser's words for the four shapes. */
const SHAPE_WORDS = { rect: "Rectangle", ellipse: "Ellipse", lasso: "Lasso", polygon: "Polygon" } as const;
const shapeWord = (e: PdfElement): string => SHAPE_WORDS[e.shape?.k ?? "rect"];

/** The element a landed piece becomes: its src, page, cut, shape, and the
 *  display turn `rot` of the page it was cut on. Fields in the order the
 *  loader writes them, so a saved shelf reads back the same. */
export function pdfElementOf(piece: PdfCutout, rot: PdfRotation, id: string): PdfElement {
  const [x, y, w, h] = piece.cut;
  return {
    id,
    t: "pdf",
    src: piece.src,
    page: piece.page,
    cut: [x, y, w, h],
    ...(piece.shape ? { shape: piece.shape } : {}),
    ...(rot ? { rot } : {}),
  };
}

/** Same thing cut again: src, page, cut (exact numbers) and the outline.
 *  The page's turn does not count: it is the same part of the same page. */
export function samePdfElement(a: ProjectElement, b: PdfElement): boolean {
  return (
    a.t === "pdf" &&
    a.src === b.src &&
    a.page === b.page &&
    a.cut[0] === b.cut[0] &&
    a.cut[1] === b.cut[1] &&
    a.cut[2] === b.cut[2] &&
    a.cut[3] === b.cut[3] &&
    sameCutShape(a.shape, b.shape)
  );
}

/** Outline points every cut-out and cut fill of `p` holds. */
function marksPoints(p: ProjectFile): number {
  let n = 0;
  const annots = p.pdf?.annots;
  if (!annots) return 0;
  for (const key of Object.keys(annots)) {
    for (const a of annots[key]!) if (a.t === "cutout" || a.t === "cutfill") n += cutShapePoints(a.shape);
  }
  return n;
}

/** p with the landed piece's element kept (newest). What the pieces and
 *  spots leave of the outline budget is counted only for an element that
 *  holds outline points: a rectangle or an ellipse never spends any. Pure. */
export function keepPdfElement(p: ProjectFile, piece: PdfCutout, rot: PdfRotation): { project: ProjectFile; pushedOut: number } {
  const e = pdfElementOf(piece, rot, newId());
  const left = cutShapePoints(e.shape) > 0 ? CUT_SHAPE_TOTAL_POINTS - marksPoints(p) : CUT_SHAPE_TOTAL_POINTS;
  return keepElement(p, e, (o) => samePdfElement(o, e), left);
}

/** The `keep` the controller hands to every cut. `notice` is called the
 *  first time (only) a cut pushes an old element out. The session runs a
 *  commit's updater once, synchronously, so a cut that did not land never
 *  shows it. */
export function makeKeep(notice: () => void): (p: ProjectFile, piece: PdfCutout, rot: PdfRotation) => ProjectFile {
  let shown = false;
  return (p, piece, rot) => {
    const k = keepPdfElement(p, piece, rot);
    if (k.pushedOut > 0 && !shown) {
      shown = true;
      notice();
    }
    return k.project;
  };
}

/** The piece to land for element `e` on a page of unrotated size w × h and
 *  display turn `dest`, centred at page point (cx, cy): the size it was cut
 *  at, turned by the difference between `dest` and the turn it was cut on
 *  (so it shows the same way up), shrunk to fit the page keeping its
 *  proportions, then moved the least that puts it wholly on the page. Pure.
 *  (Its id is the element's; pasting gives it a fresh one.) */
export function pieceForElement(e: PdfElement, w: number, h: number, dest: PdfRotation, cx: number, cy: number): PdfCutout {
  const w0 = e.cut[2];
  const h0 = e.cut[3];
  const made = makePiece(e.id, { src: e.src, page: e.page, cut: e.cut, ...(e.shape ? { shape: e.shape } : {}) }, [cx - w0 / 2, cy - h0 / 2, w0, h0]);
  const a = turnCutout(made, dest - (e.rot ?? 0));
  const k = Math.min(1, w / a.w, h / a.h);
  const bw = a.w * k;
  const bh = a.h * k;
  let x = a.x + a.w / 2 - bw / 2;
  let y = a.y + a.h / 2 - bh / 2;
  x = Math.max(0, Math.min(x, w - bw));
  y = Math.max(0, Math.min(y, h - bh));
  return { ...a, x, y, w: bw, h: bh };
}

/** Mount the shelf as the last section of `panel` (the right-hand panel).
 *  The controller mounts it when Cut out becomes the tool and disposes it
 *  when it stops being. `cancelDraft` drops an open Cut out draft (a polygon
 *  being clicked) before a placement, so a half-made outline never outlives
 *  one. */
export function mountPdfShelf(ctx: PdfEditorCtx, layer: MarkLayer, panel: HTMLElement, cancelDraft: () => void): { dispose(): void } {
  // Thumbnails are drawn as tiles come on screen; a web view without the
  // observer (none the app runs in) gets no shelf rather than a broken one.
  if (typeof IntersectionObserver !== "function") return { dispose() {} };
  const { session } = ctx;
  let disposed = false;
  /** the last click placement: the next click on the same tile, with no
   *  other edit in between, lands one paste step further on */
  let last: { id: string; after: ProjectFile; n: number } | null = null;

  const pdfElements = (p: ProjectFile): PdfElement[] => elementsOf(p).filter((e): e is PdfElement => e.t === "pdf");
  const find = (id: string): PdfElement | undefined => pdfElements(session.project).find((e) => e.id === id);

  /** Why element `e` can't be placed now, or null. */
  const blockedOf = (e: PdfElement): string | null => {
    const doc = ctx.docs.get(e.src);
    if (!doc) return ELEMENT_SOURCE_GONE;
    if (!(e.page < doc.numPages)) return ELEMENT_PAGE_GONE;
    return null;
  };

  const tiles = (): ShelfTile[] => {
    const p = session.project;
    const pages = p.pdf?.pages ?? [];
    const out: ShelfTile[] = [];
    const list = pdfElements(p);
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i]!;
      const word = shapeWord(e);
      const at = pages.findIndex((pg) => pg.src === e.src && pg.page === e.page);
      out.push({
        id: e.id,
        shape: word,
        describe: at >= 0 ? `${word}, page ${at + 1}` : `${word}, from a removed page`,
        blocked: blockedOf(e),
      });
    }
    return out;
  };

  /** The page under a drop point, only where the page strip shows it. The
   *  strip maps any client point to its content, so a point over the panel
   *  or the toolbar would otherwise find a page scrolled out of sight there
   *  and land a piece nobody can see. */
  function pageUnder(x: number, y: number): { key: string; x: number; y: number } | null {
    const r = ctx.view.el.getBoundingClientRect();
    if (!(x >= r.left && x < r.right && y >= r.top && y < r.bottom)) return null;
    return ctx.view.clientToPage(x, y);
  }

  /** The page under the middle of what is in view, or the current page's
   *  middle when that point is between pages or off them. */
  function viewCentre(): { key: string; x: number; y: number } | null {
    const r = ctx.view.el.getBoundingClientRect();
    const hit = ctx.view.clientToPage(r.left + r.width / 2, r.top + r.height / 2);
    if (hit) return hit;
    const pages = session.project.pdf?.pages ?? [];
    if (pages.length === 0) return null;
    const i = Math.min(Math.max(ctx.view.state.get().current, 0), pages.length - 1);
    const key = pages[i]!.id;
    const info = layer.info(key);
    return info ? { key, x: info.w / 2, y: info.h / 2 } : null;
  }

  function place(id: string, at: { clientX: number; clientY: number } | null): boolean {
    if (disposed) return false;
    const e = find(id);
    // removed meanwhile (an Undo, a Remove during a drag): nothing to say
    if (!e) return false;
    const why = blockedOf(e);
    if (why) {
      toast.refuse(why + NOT_PLACED);
      return false;
    }
    cancelDraft();
    const target = at ? pageUnder(at.clientX, at.clientY) : viewCentre();
    if (!target) return false;
    const { key } = target;
    // a page not measured yet: refused silently, as a cut there is
    const info = layer.info(key);
    if (!info) return false;
    const project = session.project;
    if (!canAddAnnots(project, key, 1)) {
      toast.refuse(PAGE_FULL);
      return false;
    }
    const n = !at && last && last.id === id && sameEdit(project, last.after) ? last.n + 1 : 0;
    const piece = pieceForElement(e, info.w, info.h, info.rot, target.x, target.y);
    const d = screenToPageDelta(PASTE_STEP * n, PASTE_STEP * n, info.rot);
    const out = pasteAnnots(project, key, [piece], d.x, d.y, [], newId);
    // only a hand-made project gets here: loading guarantees the source and its page
    if (out.project === project || out.ids.length === 0) return false;
    session.commit(() => out.project);
    ctx.selection.set([{ key, id: out.ids[0]! }]);
    last = at ? null : { id, after: session.project, n };
    return true;
  }

  const shelf = createShelf({
    scroller: panel,
    tiles,
    async thumb(id, side) {
      const e = find(id);
      if (!e || disposed) return null;
      const r = await layer.cutRenderer();
      return disposed ? null : r.thumb(e, side);
    },
    place,
    canDrop: (x, y) => pageUnder(x, y) !== null,
    remove(id) {
      if (!disposed) session.commit((p) => removeElement(p, id));
    },
    clearAll() {
      if (!disposed) session.commit(clearElements);
    },
  });
  panel.appendChild(shelf.el);

  // The shelf follows the list, the pages (a tile's "page N") and the
  // sources (one located since can now be placed): one compare each per
  // commit otherwise.
  let seen = session.project;
  const off = session.store.subscribe((p) => {
    if (disposed) return;
    const was = seen;
    seen = p;
    if (p.elements === was.elements && p.pdf?.pages === was.pdf?.pages && p.pdf?.sources === was.pdf?.sources) return;
    shelf.refresh();
  });

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      shelf.dispose();
    },
  };
}
