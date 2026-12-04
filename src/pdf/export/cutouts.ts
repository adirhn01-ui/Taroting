// Cut-outs (0.9.6) in the exported PDF. A cut-out shows part of a source page
// drawn into its own box; it is written as VECTOR content, so it stays sharp:
//
//   - each source page a cut-out reads becomes ONE form XObject holding that
//     page's content (form space = the page's user space), shared by every
//     piece from it;
//   - each piece is `q <its box> re W n <turn> <scale + shift> cm /Form Do Q`,
//     clipped to its box;
//   - each fill (the spot a cut-out left) is a plain filled rect.
//
// A cut with an outline (0.9.7: ellipse, polygon, lasso) adds one path: the
// piece is clipped to its box AND to the outline, mapped into its upright
// frame after the turn (the outline belongs to the content, so it turns with
// it); the fill is the outline filled instead of the rect. A cut without one
// writes exactly what 0.9.6 wrote.
//
// Fills and pieces are always page content, whatever "Flatten marks" says,
// like page pictures: drawn over the page's content and its flattened fields,
// under every mark, as on screen.
//
// A source page that is also an output page is embedded from the document
// being built (its fonts and pictures are shared). One that is not (deleted
// from the project, outside the exported range) comes from a SECOND pdf.js
// extraction of only those pages ("reference pages"), and only the form is
// copied across, never the page: no annotation, field or outline of it is
// written into the file.
//
// Part of the lazy export chunk.

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFObjectCopier, PDFRef, PDFStream, type PDFPage } from "pdf-lib";
import { CMD_CLOSE, CMD_CURVE, CMD_LINE, CMD_MOVE, CUT_FILL_RULE, outlineCommands } from "../../core/cut-outline";
import type { CutShape, PdfAnnot, PdfCutFill, PdfCutout, PdfMeta, PdfPage } from "../../core/types";
import { PdfExportError, baseName, own } from "./errors";
import { frameOf, hexRgb, num, pageGeom, turnCm, turnOf, type PageGeom } from "./marks";
import type { ExtractPlan } from "./plan";

export interface CutSourceRef {
  src: string;
  page: number;
}

export const cutKey = (src: string, page: number): string => `${src}|${page}`;

function marksOf(pdf: PdfMeta, pageId: string): readonly PdfAnnot[] {
  const list = own(pdf.annots, pageId);
  return Array.isArray(list) ? list : [];
}

/** Every (src, page) the cut-outs on the plan's OUTPUT pages read, first use
 *  first, once each. */
export function cutSourcesUsed(pdf: PdfMeta, plan: ExtractPlan): CutSourceRef[] {
  const seen = new Set<string>();
  const out: CutSourceRef[] = [];
  for (const p of plan.pages) {
    for (const a of marksOf(pdf, p.id)) {
      if (a.t !== "cutout") continue;
      const k = cutKey(a.src, a.page);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ src: a.src, page: a.page });
    }
  }
  return out;
}

/** The output index showing source page (src, page), or -1. */
function outputIndexOf(plan: ExtractPlan, ref: CutSourceRef): number {
  return plan.pages.findIndex((p) => p.src === ref.src && p.page === ref.page);
}

/** Of those, the ones no output page shows (deleted from the project, outside
 *  the range, a page-picture export). */
export function cutReferences(used: readonly CutSourceRef[], plan: ExtractPlan): CutSourceRef[] {
  if (!used.length) return [];
  const shown = new Set<string>();
  for (const p of plan.pages) if (p.src !== null) shown.add(cutKey(p.src, p.page));
  return used.filter((r) => !shown.has(cutKey(r.src, r.page)));
}

/** Synthetic pages ("ref0", "ref1", …; never in a project) that planExtract
 *  turns into an extraction of `refs`, slot k = refs[k]. */
export function referencePages(refs: readonly CutSourceRef[]): PdfPage[] {
  return refs.map((r, k) => ({ id: `ref${k}`, src: r.src, page: r.page, rotate: 0 }));
}

export interface CutForm {
  ref: PDFRef;
  /** the source page's crop box (∩ media box), its user space */
  geom: PageGeom;
}

/** Does the page draw anything at all? pdf-lib refuses to embed a page with
 *  no /Contents, which is not a failure of ours to report. */
function hasContents(page: PDFPage): boolean {
  const c = page.node.Contents();
  if (c instanceof PDFArray) return c.size() > 0;
  return c instanceof PDFStream;
}

/** The page's content as a form in `owner`'s context, form space = its user
 *  space: the media box as BBox and the identity matrix, always given (pdf-lib's
 *  defaults put BBox at 0,0 whatever the media box's origin). embed() at once:
 *  otherwise pdf-lib embeds at save time and the form would also hold what the
 *  export adds to the page afterwards (fills, flattened marks, the pieces). */
async function embedContent(owner: PDFDocument, page: PDFPage): Promise<PDFRef> {
  const m = page.getMediaBox();
  const ep = await owner.embedPage(page, { left: m.x, bottom: m.y, right: m.x + m.width, top: m.y + m.height }, [1, 0, 0, 1, 0, 0]);
  await ep.embed();
  return ep.ref;
}

/** A shallow copy of a resources dictionary with its XObject, ExtGState and
 *  Font lists copied too, so names the export adds to the page later never
 *  reach the form. */
function snapshotResources(doc: PDFDocument, res: PDFDict): PDFDict {
  const ctx = doc.context;
  const copy = res.clone(ctx);
  for (const key of ["XObject", "ExtGState", "Font"]) {
    const sub = copy.lookupMaybe(PDFName.of(key), PDFDict);
    if (sub) copy.set(PDFName.of(key), sub.clone(ctx));
  }
  return copy;
}

/**
 * A form XObject for each used source page: an output page's from the
 * document itself, the others from `refDoc` (what assemble() put together of
 * referencePages(refs), slot k = refs[k]): embedded there, then ONLY the form
 * copied into `doc`. Never `doc.embedPage(refDocPage)`: across documents
 * pdf-lib copies the whole page node, /Annots included, and the reference
 * page's widgets and fields would land in the file as unreferenced objects a
 * recipient could read.
 *
 * An output page's form shares the page's /Resources (pdf-lib hands it the
 * same dictionary, and its Font / XObject / ExtGState lists too); every later
 * `newXObject` of the export (flattened fields, marks, page pictures, the
 * pieces) would land in the form's resources as well, so they are
 * snapshotted right after the embed. Call after the turns and BEFORE
 * flattenForms and any mark. A page with no content gets no form (its pieces
 * draw nothing).
 */
export async function embedCutSources(
  doc: PDFDocument,
  pages: readonly PDFPage[],
  plan: ExtractPlan,
  used: readonly CutSourceRef[],
  refs: readonly CutSourceRef[],
  refDoc: PDFDocument | null,
  pathOf: (srcId: string) => string = (id) => id,
): Promise<Map<string, CutForm>> {
  const forms = new Map<string, CutForm>();
  const refSlot = new Map<string, number>();
  refs.forEach((r, k) => refSlot.set(cutKey(r.src, r.page), k));
  const refPages = refDoc ? refDoc.getPages() : [];
  const copier = refDoc ? PDFObjectCopier.for(refDoc.context, doc.context) : null;
  for (const u of used) {
    const key = cutKey(u.src, u.page);
    try {
      const i = outputIndexOf(plan, u);
      if (i >= 0) {
        const page = pages[i];
        if (!page || !hasContents(page)) continue;
        const ref = await embedContent(doc, page);
        const form = doc.context.lookup(ref, PDFStream);
        const res = form.dict.lookupMaybe(PDFName.of("Resources"), PDFDict);
        if (res) form.dict.set(PDFName.of("Resources"), snapshotResources(doc, res));
        forms.set(key, { ref, geom: pageGeom(page) });
        continue;
      }
      const k = refSlot.get(key);
      const page = k === undefined ? undefined : refPages[k];
      if (!refDoc || !copier || !page || !hasContents(page)) continue;
      const local = await embedContent(refDoc, page);
      const ref = copier.copy(local);
      if (!(ref instanceof PDFRef)) throw new Error("not a reference");
      forms.set(key, { ref, geom: pageGeom(page) });
    } catch (e) {
      if (e instanceof PdfExportError) throw e;
      const path = pathOf(u.src);
      throw new PdfExportError("source-invalid", `A cut-out from page ${u.page + 1} of ${baseName(path)} couldn't be copied into the file.`, path);
    }
  }
  return forms;
}

const finite = (...v: number[]): boolean => v.every((n) => typeof n === "number" && Number.isFinite(n));

/** 6 decimals, no exponent, no "-0", non-finite → "0": a piece's scale. num()'s
 *  3 decimals would shift the content by up to 0.0005 × its distance from the
 *  origin. */
function num6(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 1e6) / 1e6;
  if (r === 0) return "0";
  return r.toFixed(6).replace(/\.?0+$/, "");
}

const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** A mark's outline when it is one this code can draw, else undefined (the
 *  box). The sanitizer already keeps only well-formed outlines; this only
 *  keeps a value that slipped past it from failing the whole export. */
function shapeOf(a: { shape?: unknown }): CutShape | undefined {
  const s = a.shape as { k?: unknown; p?: unknown } | null | undefined;
  if (typeof s !== "object" || s === null) return undefined;
  if (s.k === "ellipse") return s as CutShape;
  return (s.k === "polygon" || s.k === "lasso") && typeof s.p === "string" ? (s as CutShape) : undefined;
}

/** The clip and fill operators of the cut fill rule. */
const CLIP_OP = CUT_FILL_RULE === "evenodd" ? "W* n" : "W n";
const FILL_OP = CUT_FILL_RULE === "evenodd" ? "f*" : "f";

/** An outline as path operators, mapped into the rect (x, y, w, h) of PDF
 *  user space (y up): (u, v) → (x + u·w, y + h − v·h), num() each; m l c h. */
export function outlineOps(s: CutShape, x: number, y: number, w: number, h: number): string {
  const cmds = outlineCommands(s);
  const X = (u: number): string => num(x + u * w);
  const Y = (v: number): string => num(y + h - v * h);
  const out: string[] = [];
  for (let i = 0; i < cmds.length; ) {
    const c = cmds[i]!;
    if (c === CMD_MOVE || c === CMD_LINE) {
      out.push(`${X(cmds[i + 1]!)} ${Y(cmds[i + 2]!)} ${c === CMD_MOVE ? "m" : "l"}`);
      i += 3;
    } else if (c === CMD_CURVE) {
      out.push(`${X(cmds[i + 1]!)} ${Y(cmds[i + 2]!)} ${X(cmds[i + 3]!)} ${Y(cmds[i + 4]!)} ${X(cmds[i + 5]!)} ${Y(cmds[i + 6]!)} c`);
      i += 7;
    } else if (c === CMD_CLOSE) {
      out.push("h");
      i += 1;
    } else {
      // never made by outlineCommands; stop rather than misread what follows
      break;
    }
  }
  return out.join(" ");
}

/** Ops of one fill (user space of its page): `q R G B rg X Y W H re f Q`, or
 *  its outline filled for a shaped cut; "" without `c`. */
export function fillOps(a: PdfCutFill, dest: PageGeom): string {
  if (typeof a.c !== "string" || !finite(a.x, a.y, a.w, a.h) || !(a.w > 0) || !(a.h > 0)) return "";
  const [r, g, b] = hexRgb(a.c);
  const X = dest.x + a.x;
  const Y = dest.y + dest.h - a.y - a.h;
  const shape = shapeOf(a);
  if (shape !== undefined) return `q ${num(r)} ${num(g)} ${num(b)} rg ${outlineOps(shape, X, Y, a.w, a.h)} ${FILL_OP} Q`;
  return `q ${num(r)} ${num(g)} ${num(b)} rg ${num(X)} ${num(Y)} ${num(a.w)} ${num(a.h)} re f Q`;
}

/** Ops of one piece: its box as the clip, then the source page's content
 *  turned by −r about the box centre and mapped from the cut region into the
 *  upright frame (the picture convention). A shaped piece is also clipped to
 *  its outline, written after the turn in the upright frame, so the outline
 *  turns with the content and stretches with a squish. `name` is the form's
 *  resource name (with its slash). "" when a number is not finite. */
export function pieceOps(a: PdfCutout, dest: PageGeom, src: PageGeom, name: string): string {
  const [cx, cy, cw, ch] = a.cut;
  if (!finite(a.x, a.y, a.w, a.h, cx, cy, cw, ch, dest.x, dest.y, dest.h, src.x, src.y, src.h) || !(cw > 0) || !(ch > 0)) return "";
  const X = dest.x + a.x;
  const Y = dest.y + dest.h - a.y - a.h;
  const [fx, fy, fW, fH] = frameOf(a);
  const FX = dest.x + fx;
  const FY = dest.y + dest.h - fy - fH;
  const rx = src.x + cx;
  const ry = src.y + src.h - cy - ch;
  // the scales are rounded FIRST and the shifts computed from them, so the
  // printed numbers place the content exactly
  const sx = r6(fW / cw);
  const sy = r6(fH / ch);
  const tx = FX - sx * rx;
  const ty = FY - sy * ry;
  if (!finite(sx, sy, tx, ty) || !(sx > 0) || !(sy > 0)) return "";
  const turn = turnCm(turnOf(a), X + a.w / 2, Y + a.h / 2);
  const shape = shapeOf(a);
  const outline = shape === undefined ? "" : `${outlineOps(shape, FX, FY, fW, fH)} ${CLIP_OP} `;
  return `q ${num(X)} ${num(Y)} ${num(a.w)} ${num(a.h)} re W n ${turn}${outline}${num6(sx)} 0 0 ${num6(sy)} ${num(tx)} ${num(ty)} cm ${name} Do Q`;
}

/** One content stream on `page`: its fills, then its pieces, in list order
 *  each, appended after what the page draws (that wrapped in q/Q, as flattened
 *  marks are) — over the page's content and flattened fields, under every
 *  mark. Nothing is written when nothing draws. */
export function placeCutLayer(
  doc: PDFDocument,
  page: PDFPage,
  geom: PageGeom,
  fills: readonly PdfCutFill[],
  pieces: readonly PdfCutout[],
  forms: ReadonlyMap<string, CutForm>,
): void {
  const ops: string[] = [];
  for (const f of fills) {
    const s = fillOps(f, geom);
    if (s) ops.push(s);
  }
  const names = new Map<CutForm, string>();
  for (const a of pieces) {
    const form = forms.get(cutKey(a.src, a.page));
    if (!form) continue;
    let name = names.get(form);
    if (name === undefined) {
      name = page.node.newXObject("TrtCut", form.ref).asString();
      names.set(form, name);
    }
    const s = pieceOps(a, geom, form.geom, name);
    if (s) ops.push(s);
  }
  if (!ops.length) return;
  const ctx = doc.context;
  // one /Contents array (a fresh blank page has none: addContentStream makes it)
  page.node.normalizedEntries();
  // a content stream that leaves its graphics state changed (an unbalanced
  // cm) cannot move ours
  page.node.wrapContentStreams(ctx.register(ctx.stream("q\n")), ctx.register(ctx.stream("\nQ\n")));
  page.node.addContentStream(ctx.register(ctx.flateStream(ops.join("\n"))));
}
