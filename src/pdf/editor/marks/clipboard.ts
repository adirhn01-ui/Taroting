// Copy / paste / duplicate of marks. The clipboard is in memory and
// module-level: it survives switching projects within one app run (a mark
// copied in one PDF project pastes into another), and is never written
// anywhere. A copied picture carries its MediaRef, so it pastes into a
// project that does not have it yet (model.ts pasteAnnots adds it). A copied
// cut-out (0.9.6) carries its source PDF's record and the turn of the page
// it was copied from: pasted where that PDF is not part of the project, the
// file is opened first (ctx.openSource) and its record added; pasted onto a
// page shown turned another way, the piece turns by the difference so it
// shows the same way up. A cut-out's fill is never copied (it stays on the
// page it was cut from): a pasted piece is a copy.
//
// Paste lands on the CURRENT page (the one under the viewport centre), each
// repeated paste of the same copy offset by another PASTE_STEP on screen;
// duplicate pastes the selection on its own page(s), PASTE_STEP from where it
// is. Either is ONE history step and leaves the new marks selected.

import type { MediaRef, PdfAnnot, PdfRotation, PdfSource } from "../../../core/types";
import { toast } from "../../../ui/toast";
import { canAddAnnots, newId, pasteAnnots, pasteSourcesFor, turnCutout } from "../../model";
import type { PdfEditorCtx } from "../../types";
import { PAGE_FULL } from "./draw";
import { screenToPageDelta } from "./geom";
import type { MarkLayer } from "./layer";
import { selectedMarks } from "./select";

/** How far a paste lands from the last one (and a duplicate from its
 *  original), points, down-right on screen. */
export const PASTE_STEP = 10;

/** A pasted cut-out whose PDF can't be opened (or no longer has its page). */
export const CUT_PASTE_SOURCE = "The PDF this cut-out comes from can't be opened, so it wasn't pasted.";

interface Clip {
  marks: PdfAnnot[];
  media: MediaRef[];
  /** (0.9.6) the sources the copied cut-outs read, so they paste into a
   *  project that lacks them; [] for no cut-out */
  sources: PdfSource[];
  /** (0.9.6) each mark's page display turn when copied (a pasted cut-out is
   *  turned by the difference, so it shows as it did) */
  rots: PdfRotation[];
  /** pastes made from this copy so far */
  pastes: number;
}

let clip: Clip | null = null;

/** Test hook: forget the clipboard. */
export function resetMarkClipboard(): void {
  clip = null;
}

/** Whether there is anything to paste. */
export function hasClip(): boolean {
  return clip !== null && clip.marks.length > 0;
}

/** Copy the selected marks; false when nothing is selected. */
export function copyMarks(ctx: PdfEditorCtx, layer: MarkLayer): boolean {
  const p = ctx.session.project;
  const sel = selectedMarks(p, ctx.selection.get()).filter((m) => m.a.t !== "cutfill");
  if (sel.length === 0) return false;
  const marks = sel.map((m) => m.a);
  const used = new Set(marks.flatMap((a) => (a.t === "image" ? [a.media] : [])));
  const srcs = new Set(marks.flatMap((a) => (a.t === "cutout" ? [a.src] : [])));
  clip = {
    marks,
    media: p.media.filter((m) => used.has(m.id)),
    sources: srcs.size ? (p.pdf?.sources ?? []).filter((s) => srcs.has(s.id)) : [],
    rots: sel.map((m) => layer.info(m.key)?.rot ?? 0),
    pastes: 0,
  };
  return true;
}

/** Put `marks` on `key` moved by a screen step of `k`·PASTE_STEP, one step,
 *  selected. The new ids when they landed, else null (a toast said why). */
function land(
  ctx: PdfEditorCtx,
  layer: MarkLayer,
  key: string,
  marks: readonly PdfAnnot[],
  media: readonly MediaRef[],
  k: number,
  srcMap?: ReadonlyMap<string, PdfSource>,
): string[] | null {
  const d = screenToPageDelta(PASTE_STEP * k, PASTE_STEP * k, layer.info(key)?.rot ?? 0);
  const before = ctx.session.project;
  const out = pasteAnnots(before, key, marks, d.x, d.y, media, newId, srcMap);
  if (out.project === before) {
    // room on the page: then a cut-out's PDF was what refused it
    const n = marks.filter((a) => a.t !== "cutfill").length;
    const cut = marks.some((a) => a.t === "cutout");
    toast.refuse(cut && canAddAnnots(before, key, n) ? CUT_PASTE_SOURCE : PAGE_FULL);
    return null;
  }
  ctx.session.commit(() => out.project);
  return out.ids;
}

/** The clip's marks as they land on page `key`: a cut-out turned by the
 *  difference between the turn of the page it was copied from and this one. */
function turnedFor(layer: MarkLayer, key: string, c: Clip): PdfAnnot[] {
  const dest = layer.info(key)?.rot ?? 0;
  return c.marks.map((a, i) => (a.t === "cutout" ? turnCutout(a, dest - (c.rots[i] ?? 0)) : a));
}

/** Paste the clipboard onto page `key`. False when there was nothing to
 *  paste or it did not land. A cut-out whose PDF the project lacks waits for
 *  that file to open (a Promise then); `alive` is the editor's: after it
 *  closed, or once page `key` is gone, nothing lands and nothing is said. */
export function pasteMarks(
  ctx: PdfEditorCtx,
  layer: MarkLayer,
  key: string | null,
  alive: () => boolean = () => true,
): boolean | Promise<boolean> {
  if (!clip || clip.marks.length === 0 || !key) return false;
  const c = clip;
  const project = ctx.session.project;
  const map = c.sources.length ? pasteSourcesFor(project, c.sources) : undefined;
  // Sources to open first: those the project does not hold (by the id the
  // paste gives them) and nothing has opened. A source the project already
  // holds is never opened here, even with its document missing: the piece
  // lands as the placeholder, as Duplicate does.
  const held = new Set((project.pdf?.sources ?? []).map((s) => s.id));
  const opens: { src: PdfSource; need: number }[] = [];
  if (map) {
    for (const [clipId, s] of map) {
      if (held.has(s.id) || ctx.docs.has(s.id)) continue;
      let need = 0;
      for (const a of c.marks) if (a.t === "cutout" && a.src === clipId) need = Math.max(need, a.page + 1);
      opens.push({ src: s, need });
    }
  }
  const finish = (): boolean => {
    const ids = land(ctx, layer, key, turnedFor(layer, key, c), c.media, c.pastes + 1, map);
    if (!ids) return false;
    c.pastes++;
    ctx.selection.set(ids.map((id) => ({ key, id })));
    return true;
  };
  if (opens.length === 0) return finish();
  const open = ctx.openSource;
  return Promise.all(opens.map((o) => (open ? open(o.src, o.need).catch(() => null) : Promise.resolve(null)))).then((docs) => {
    // the editor closed, or the page went, while the file opened: nothing lands, nothing said
    if (!alive() || !ctx.session.project.pdf?.pages.some((pg) => pg.id === key)) return false;
    if (docs.some((d) => d === null)) {
      toast.refuse(CUT_PASTE_SOURCE);
      return false;
    }
    return finish();
  });
}

/** Duplicate the selection beside itself, on its own page(s): ONE step. A
 *  duplicated cut-out is a copy: its fill is not duplicated. */
export function duplicateMarks(ctx: PdfEditorCtx, layer: MarkLayer): boolean {
  const p = ctx.session.project;
  const marks = selectedMarks(p, ctx.selection.get()).filter((m) => m.a.t !== "cutfill");
  if (marks.length === 0) return false;
  const byPage = new Map<string, PdfAnnot[]>();
  for (const m of marks) {
    const l = byPage.get(m.key) ?? [];
    l.push(m.a);
    byPage.set(m.key, l);
  }
  let next = p;
  const sel: { key: string; id: string }[] = [];
  for (const [key, list] of byPage) {
    const d = screenToPageDelta(PASTE_STEP, PASTE_STEP, layer.info(key)?.rot ?? 0);
    const out = pasteAnnots(next, key, list, d.x, d.y, p.media);
    if (out.project === next) {
      toast.refuse(PAGE_FULL);
      return false;
    }
    next = out.project;
    for (const id of out.ids) sel.push({ key, id });
  }
  ctx.session.commit(() => next);
  ctx.selection.set(sel);
  return true;
}
