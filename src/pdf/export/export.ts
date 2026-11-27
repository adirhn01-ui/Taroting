// PDF export: a PDF project → the bytes of a NEW PDF → the chosen file.
//
//   1. pdf.js fills each source's form values and assembles the output's
//      source pages in order (assemble.ts, plan.ts).
//   2. pdf-lib inserts blank pages, turns pages, optionally flattens the form
//      (flatten.ts), adds the marks as annotations or page content
//      (marks.ts) and the cut-outs as page content (cutouts.ts), and saves —
//      always with updateFieldAppearances:false:
//      pdf-lib's own regeneration is Helvetica/WinAnsi and throws on any
//      non-Latin value; pdf.js already wrote the appearances.
//   3. the backend's chunked save writes the file (write.ts).
//
// A LAZY chunk: imported only when the user exports. pdf-lib, fontkit and
// bidi-js are reachable from nowhere else.

import fontkit from "@pdf-lib/fontkit";
import { PDFDict, PDFDocument, PDFName, degrees } from "pdf-lib";
import { ipc } from "../../core/ipc";
import type { PdfAnnot, PdfCutFill, PdfCutout, PdfExportPreset, ProjectFile } from "../../core/types";
import { assemble, drawFieldAppearances, type Assembled } from "./assemble";
import { checkpoints, throwIfAborted } from "./cancel";
import { cutReferences, cutSourcesUsed, embedCutSources, placeCutLayer, referencePages, type CutForm } from "./cutouts";
import { appDeps, type ExportDeps } from "./deps";
import { PdfExportError, baseName, own } from "./errors";
import { clearNeedAppearances, drawMissingFieldAppearances } from "./fields";
import { fieldsNeedingAppearance, flattenForms, separateDuplicateFields } from "./flatten";
import { buildAppearance, markContext, pageGeom, placeAppearances, placeUnderlay, type Appearance } from "./marks";
import { planExtract } from "./plan";
import type { PdfSaveIpc } from "./write";
import { writePdf } from "./write";

export { PdfExportError } from "./errors";
export type { ExportDeps } from "./deps";

export interface PdfExportOptions extends PdfExportPreset {
  /** export only these OUTPUT pages, 1-based inclusive (extract / split) */
  range?: [number, number];
  /** export only these OUTPUT pages (1-based), always in document order,
   *  repeats dropped; wins over `range` */
  pages?: readonly number[];
  /** by PdfSource.id, for a source that needs one (none in v1: projects with
   *  a password-protected source are refused when it is added) */
  passwords?: Record<string, string>;
  /** cancels the build (checked between pages and marks, with the event loop
   *  given a turn every few ms) — it rejects with a DOMException named
   *  "AbortError". The write is cancelled through the save IPC. */
  signal?: AbortSignal;
}

/** A4 portrait, for a blank page whose size did not survive. */
const DEFAULT_BLANK: [number, number] = [595.28, 841.89];

function blankSize(w: number | undefined, h: number | undefined): [number, number] {
  const ok = (v: number | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 14400;
  return ok(w) && ok(h) ? [w, h] : DEFAULT_BLANK;
}

/** The new PDF's bytes. */
export async function buildPdf(project: ProjectFile, opts: PdfExportOptions, deps: ExportDeps): Promise<Uint8Array> {
  const pdf = project.pdf;
  if (!pdf) throw new PdfExportError("empty", "This project has no PDF pages.");
  const plan = planExtract(pdf.pages, opts.range, opts.pages);
  // the source pages the output's cut-outs read, and those of them no output
  // page shows (cutouts.ts): both empty for a project without cut-outs
  const used = cutSourcesUsed(pdf, plan);
  const refs = cutReferences(used, plan);

  // Every source the output reads: present, and the same file it was.
  const bytes = new Map<string, Uint8Array>();
  for (const id of new Set([...plan.entries.map((e) => e.src), ...refs.map((r) => r.src)])) {
    const src = pdf.sources.find((s) => s.id === id);
    if (!src) throw new PdfExportError("source-missing", "A page comes from a PDF that is no longer in the project.");
    const st = await deps.fileStat(src.path).catch(() => null);
    if (!st) {
      throw new PdfExportError("source-missing", `${baseName(src.path)} is missing. Put it back or relink it, then export again.`, src.path);
    }
    if (st.size !== src.size || Math.abs(st.mtimeMs - src.mtimeMs) >= 1) {
      throw new PdfExportError(
        "source-changed",
        `${baseName(src.path)} has changed since it was added. Reopen the project so its pages are checked again, then export.`,
        src.path,
      );
    }
    try {
      bytes.set(id, await deps.readBytes(src.path));
    } catch {
      throw new PdfExportError("source-missing", `${baseName(src.path)} could not be read.`, src.path);
    }
  }

  const signal = opts.signal;
  const tick = checkpoints(signal);
  const assembled = await assemble(pdf, plan, async (id) => bytes.get(id)!, deps, opts.passwords, signal);
  // the cut-outs' reference pages: a second extraction of only them, without
  // form values (a piece carries content only), never touching the main one
  const refAssembled = refs.length
    ? await assemble({ ...pdf, forms: Object.create(null) }, planExtract(referencePages(refs)), async (id) => bytes.get(id)!, deps, opts.passwords, signal)
    : null;
  bytes.clear();
  throwIfAborted(signal);

  let doc = assembled ? await loadAssembled(assembled) : await PDFDocument.create({ updateMetadata: false });
  await tick();
  // A value the file holds no appearance for (or whose form asks the viewer
  // to draw them all — /NeedAppearances) would vanish with a flattened form,
  // and shows only in viewers that honour the flag in a kept one: have pdf.js
  // draw those first, on a copy without the flag (pdf.js writes no appearance
  // while it is set). The flag is checked first so a kept form without it
  // costs nothing.
  if (!opts.flattenForms) separateDuplicateFields(doc);
  const acro0 = doc.catalog.lookup(PDFName.of("AcroForm"));
  const flagged = acro0 instanceof PDFDict && acro0.has(PDFName.of("NeedAppearances"));
  if (opts.flattenForms || flagged) {
    const missing = fieldsNeedingAppearance(doc);
    if (missing.size) {
      doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).delete(PDFName.of("NeedAppearances"));
      const plain = await doc.save({ updateFieldAppearances: false, useObjectStreams: false });
      await tick();
      doc = await PDFDocument.load(await drawFieldAppearances(deps, plain, missing), { updateMetadata: false });
      await tick();
    }
  }
  doc.registerFontkit(fontkit);
  // What pdf.js could not draw (a value its font cannot encode: Hebrew,
  // Cyrillic, Greek…) gets an appearance of ours (fields.ts).
  const { left } = await drawMissingFieldAppearances(doc, deps, tick);
  if (!opts.flattenForms && left === 0) clearNeedAppearances(doc);

  plan.pages.forEach((p, i) => {
    if (p.src === null) doc.insertPage(i, blankSize(p.w, p.h));
  });
  const pages = doc.getPages();
  if (pages.length !== plan.pages.length) {
    throw new PdfExportError("source-invalid", "Some pages could not be put together.");
  }

  plan.pages.forEach((p, i) => {
    const turn = p.rotate === 90 || p.rotate === 180 || p.rotate === 270 ? p.rotate : 0;
    if (!turn) return;
    const page = pages[i]!;
    const own = ((page.getRotation().angle % 360) + 360) % 360;
    page.setRotation(degrees((own + turn) % 360));
  });

  // The cut-outs' source pages become forms NOW: after the turns (which the
  // forms ignore) and before anything is added to a page, so a form holds
  // the page's own content only, never a flattened field or mark.
  let cutForms: Map<string, CutForm> | null = null;
  if (used.length) {
    const refDoc = refAssembled ? await loadAssembled(refAssembled) : null;
    const pathOf = (id: string): string => pdf.sources.find((s) => s.id === id)?.path ?? id;
    cutForms = await embedCutSources(doc, pages, plan, used, refs, refDoc, pathOf);
    await tick();
  }

  // Forms first: in a flattened export the marks paint over the fields, as
  // they sit on top of them in the editor.
  if (opts.flattenForms) flattenForms(doc);

  const cx = markContext(doc, project, deps);
  const now = deps.now();
  for (let i = 0; i < plan.pages.length; i++) {
    const marks = own(pdf.annots, plan.pages[i]!.id);
    if (!Array.isArray(marks) || !marks.length) continue;
    const page = pages[i]!;
    const geom = pageGeom(page);
    const items: { id: string; app: Appearance }[] = [];
    // page pictures (bg, model.ts isPagePicture) are the page: always
    // content, first, under all
    const under: { id: string; app: Appearance }[] = [];
    // cut fills and cut-outs are the page too: always content, over the
    // page's own and under every mark
    const fills: PdfCutFill[] = [];
    const pieces: PdfCutout[] = [];
    for (const a of marks as PdfAnnot[]) {
      if (a.t === "cutfill") {
        fills.push(a);
        continue;
      }
      if (a.t === "cutout") {
        pieces.push(a);
        continue;
      }
      await tick();
      const app = await buildAppearance(a, geom, cx);
      if (app && app.ops) (a.t === "image" && a.bg === true ? under : items).push({ id: a.id, app });
    }
    await tick();
    placeUnderlay(doc, page, under);
    // a fill draws even when no exported page holds a cut-out (its piece may
    // sit on a page outside the range): then there are no forms
    if (fills.length || pieces.length) placeCutLayer(doc, page, geom, fills, pieces, cutForms ?? new Map());
    placeAppearances(doc, page, items, opts.flattenMarks, now);
  }

  await tick();
  doc.setModificationDate(now);
  const out = await doc.save({ updateFieldAppearances: false, useObjectStreams: true });
  throwIfAborted(signal);
  return out;
}

/** pdf-lib's document of what pdf.js assembled: the sentinel page removed and
 *  the information it cost put back (see assemble.ts). */
async function loadAssembled(a: Assembled): Promise<PDFDocument> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(a.bytes, { updateMetadata: false });
  } catch (e) {
    // pdf.js writes a plain file (the sentinel sees to that); anything else is
    // a defect of ours, said plainly rather than in pdf-lib's words
    const encrypted = e instanceof Error && /encrypted/i.test(e.message);
    throw new PdfExportError(
      "source-invalid",
      encrypted ? "The pages could not be put together: the PDF is encrypted." : "The pages could not be put together.",
    );
  }
  if (a.sentinel) {
    // through the catalog: pdf-lib's removePage leaves its page cache stale
    // (getPages() would still list the removed page)
    doc.catalog.removeLeafNode(doc.catalog.Pages().Count().asNumber() - 1);
  }
  const info = a.info;
  if (info) {
    if (info.Title) doc.setTitle(info.Title);
    if (info.Author) doc.setAuthor(info.Author);
    if (info.Subject) doc.setSubject(info.Subject);
    if (info.Keywords) doc.setKeywords([info.Keywords]);
  }
  return doc;
}

/** Every file the project reads — the backend refuses to write over one. */
export function projectSources(project: ProjectFile): string[] {
  const out = new Set<string>();
  for (const s of project.pdf?.sources ?? []) out.add(s.path);
  for (const m of project.media) if (!m.generator && m.path) out.add(m.path);
  return [...out];
}

/** Build the PDF and write it to `target` (a path the user chose). */
export async function exportPdf(
  project: ProjectFile,
  opts: PdfExportOptions,
  target: string,
  deps?: ExportDeps,
  io?: PdfSaveIpc,
  onProgress?: (r: number) => void,
): Promise<{ path: string; pages: number; bytes: number }> {
  const d = deps ?? (await appDeps());
  const out = await buildPdf(project, opts, d);
  const path = await writePdf(io ?? ipc, target, projectSources(project), out, onProgress);
  const pages = planExtract(project.pdf!.pages, opts.range, opts.pages).pages.length;
  return { path, pages, bytes: out.length };
}
