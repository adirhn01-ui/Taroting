// Cut-outs (0.9.6) through the whole export, with real pdf.js and pdf-lib: the
// piece is vector content of its source page, clipped to its box and drawn
// over its fill; a reference page (one the output does not show) travels as
// a form only, never as a page with its annotations or fields. A piece with
// an outline (0.9.7) is clipped to it, its fill is the outline filled: both
// vector paths in the same cut stream.

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectCopier, PDFRawStream, PDFRef, PDFStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeOutline } from "../../core/cut-outline";
import type { CutShape, PdfAnnot, PdfCutFill, PdfCutout, PdfElement, PdfSource, ProjectFile } from "../../core/types";
import { PdfExportError, buildPdf, type PdfExportOptions } from "./export";
import type { ExportDeps, PdfjsLike } from "./deps";
import { encodePts, hasFixture, nodeDeps, pg, project, source, uid } from "./testkit";

const HAVE = hasFixture("plain_3p.pdf", "rotated.pdf", "owner_only.pdf", "form_acro.pdf");

const PLAIN: PdfExportOptions = { flattenMarks: false, flattenForms: false };

/** The header "Page N of 3" of the fixtures: baseline at user y 770, 24 pt. */
const HEADER: [number, number, number, number] = [50, 40, 220, 40];

function cut(src: PdfSource, page: number, over: Partial<PdfCutout> = {}): PdfCutout {
  return { id: uid("cut"), t: "cutout", x: 50, y: 400, w: 330, h: 40, src: src.id, page, cut: [...HEADER], ...over };
}
function fillOf(piece: PdfCutout, c?: string, box: [number, number, number, number] = HEADER): PdfCutFill {
  return { id: uid("fill"), t: "cutfill", x: box[0], y: box[1], w: box[2], h: box[3], of: piece.id, ...(c ? { c } : {}) };
}

function streamText(s: PDFStream): string {
  const raw = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as unknown as { getContents(): Uint8Array }).getContents();
  return new TextDecoder().decode(raw);
}

/** One page's /Contents streams, decoded, in order, and its XObject list. */
async function contents(bytes: Uint8Array, i: number) {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const page = doc.getPage(i);
  const c = page.node.get(PDFName.of("Contents"));
  const refs: PDFRef[] = [];
  const arr = c instanceof PDFRef ? doc.context.lookup(c) : c;
  if (arr instanceof PDFArray) for (let k = 0; k < arr.size(); k++) refs.push(arr.get(k) as PDFRef);
  else if (c instanceof PDFRef) refs.push(c);
  const streams = refs.map((r) => streamText(doc.context.lookup(r) as PDFStream));
  const xo = page.node.Resources()?.lookup(PDFName.of("XObject"));
  return { doc, page, streams, xobjects: xo instanceof PDFDict ? xo : null };
}

/** The page's cut-out forms, by resource name. */
function cutForms(doc: PDFDocument, xobjects: PDFDict | null): Map<string, PDFStream> {
  const out = new Map<string, PDFStream>();
  if (!xobjects) return out;
  for (const [k, v] of xobjects.entries()) {
    const name = k.decodeText();
    if (!name.startsWith("TrtCut")) continue;
    const s = v instanceof PDFRef ? doc.context.lookup(v) : v;
    if (s instanceof PDFStream) out.set(name, s);
  }
  return out;
}

function numsOf(d: PDFDict, key: string): number[] {
  const a = d.lookup(PDFName.of(key));
  if (!(a instanceof PDFArray)) return [];
  const out: number[] = [];
  for (let i = 0; i < a.size(); i++) {
    const v = a.lookup(i);
    if (v instanceof PDFNumber) out.push(v.asNumber());
  }
  return out;
}

/** The XObject names inside a form's own /Resources. */
function formXObjectNames(form: PDFStream): string[] {
  const res = form.dict.lookup(PDFName.of("Resources"));
  const xo = res instanceof PDFDict ? res.lookup(PDFName.of("XObject")) : null;
  return xo instanceof PDFDict ? xo.keys().map((k) => k.decodeText()) : [];
}

/** pdf.js text items of every page: [str, a, d, e, f] rounded to 0.1. */
async function textItems(bytes: Uint8Array): Promise<{ numPages: number; pages: [string, number, number, number, number][][]; annots: number[] }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0 });
  const doc = await task.promise;
  try {
    const pages: [string, number, number, number, number][][] = [];
    const annots: number[] = [];
    const r = (v: number): number => Math.round(v * 10) / 10;
    for (let i = 1; i <= doc.numPages; i++) {
      const p = await doc.getPage(i);
      const tc = await p.getTextContent();
      pages.push(
        tc.items
          .filter((x): x is typeof x & { str: string; transform: number[] } => "str" in x && x.str !== "")
          .map((x) => [x.str, r(x.transform[0]!), r(x.transform[3]!), r(x.transform[4]!), r(x.transform[5]!)]),
      );
      annots.push((await p.getAnnotations()).length);
    }
    return { numPages: doc.numPages, pages, annots };
  } finally {
    await task.destroy();
  }
}

/** Serve some sources from memory (path → bytes), the rest from disk. */
function memDeps(files: Record<string, Uint8Array>, over: Partial<ExportDeps> = {}) {
  const base = nodeDeps();
  return nodeDeps({
    fileStat: async (path) => (path in files ? { size: files[path]!.length, mtimeMs: 1000 } : base.fileStat(path)),
    readBytes: async (path) => (path in files ? files[path]!.slice() : base.readBytes(path)),
    ...over,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.skipIf(!HAVE)("a cut-out in the exported PDF", () => {
  it("is the source page's content, moved and squished 1.5×1, over a white fill, as page content", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const piece = cut(s, 0);
    const p = project([s], pages, { [pages[0]!.id]: [fillOf(piece, "#ffffff"), piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());

    const { doc, streams, xobjects } = await contents(out, 0);
    const forms = cutForms(doc, xobjects);
    expect(forms.size).toBe(1);
    const [name, form] = [...forms][0]!;
    expect(form.dict.get(PDFName.of("Subtype"))?.toString()).toBe("/Form");
    expect(numsOf(form.dict, "Matrix")).toEqual([1, 0, 0, 1, 0, 0]);
    // the fill, then the clipped piece, last on the page
    const last = streams[streams.length - 1]!;
    const fillAt = last.indexOf("1 1 1 rg 50 761.89 220 40 re f");
    const pieceAt = last.indexOf(`re W n 1.5 0 0 1 `);
    expect(fillAt).toBeGreaterThanOrEqual(0);
    expect(pieceAt).toBeGreaterThan(fillAt);
    expect(last).toContain(`/${name} Do Q`);

    const t = await textItems(out);
    expect(t.numPages).toBe(3);
    // the original header (now under the fill) and the piece's, 36×24 at x 65, y 410
    expect(t.pages[0]!.filter((x) => x[0] === "Page 1 of 3")).toEqual([
      ["Page 1 of 3", 24, 24, 60, 770],
      ["Page 1 of 3", 36, 24, 65, 410],
    ]);
    // never an annotation, though marks are written as annotations
    expect(t.annots[0]).toBe(0);
  });

  it("holds the page as it was: the fill drawn on the same page is not inside its form", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const piece = cut(s, 0);
    const p = project([s], pages, { [pages[0]!.id]: [fillOf(piece, "#123456"), piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const { doc, streams, xobjects } = await contents(out, 0);
    const form = [...cutForms(doc, xobjects).values()][0]!;
    expect(streams.join("\n")).toContain("0.071 0.204 0.337 rg");
    expect(streamText(form)).not.toContain("0.071 0.204 0.337 rg");
    expect(streamText(form)).not.toContain("TrtCut");
  });

  it("leaves its fill covering the spot on an exported page that has no cut-out (the piece moved to a page not exported)", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const piece = cut(s, 0);
    // the fill stays on page 1, the piece sits on page 2; only page 1 is exported
    const p = project([s], pages, { [pages[0]!.id]: [fillOf(piece, "#123456")], [pages[1]!.id]: [piece] });
    const out = await buildPdf(p, { ...PLAIN, range: [1, 1] }, nodeDeps());
    const { streams } = await contents(out, 0);
    expect(streams.join("\n")).toContain("0.071 0.204 0.337 rg 50 761.89 220 40 re f");
  });

  it("keeps its form's resources apart from what the export adds to the page (marks drawn in)", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const piece = cut(s, 0);
    const ink: PdfAnnot = { id: uid("ink"), t: "ink", kind: "pen", c: "#ff0000", w: 3, o: 1, p: encodePts([100, 100, 1, 200, 150, 1]) };
    const p = project([s], pages, { [pages[0]!.id]: [fillOf(piece, "#ffffff"), piece, ink] });
    const out = await buildPdf(p, { flattenMarks: true, flattenForms: false }, nodeDeps());
    const { doc, xobjects } = await contents(out, 0);
    // the page itself names the mark and the piece
    const pageNames = xobjects!.keys().map((k) => k.decodeText());
    expect(pageNames.some((n) => n.startsWith("TrtMark"))).toBe(true);
    const form = [...cutForms(doc, xobjects).values()][0]!;
    expect(formXObjectNames(form).filter((n) => /^Trt(Cut|Mark|Page)/.test(n))).toEqual([]);
  });

  it("keeps flattened form fields out of its form (forms flattened)", async () => {
    const s = source("form_acro.pdf");
    const pages = [pg(s, 0)];
    // the field area cut in place
    const piece = cut(s, 0, { x: 40, y: 40, w: 300, h: 250, cut: [40, 40, 300, 250] });
    const p = project([s], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, { flattenMarks: false, flattenForms: true }, nodeDeps());
    const { doc, xobjects } = await contents(out, 0);
    expect(xobjects!.keys().some((k) => k.decodeText().startsWith("TrtField"))).toBe(true);
    const form = [...cutForms(doc, xobjects).values()][0]!;
    expect(formXObjectNames(form).filter((n) => n.startsWith("TrtField"))).toEqual([]);
  });

  it("is embedded with the media box as its BBox when the box does not start at 0,0", async () => {
    const made = await PDFDocument.create();
    const font = await made.embedFont(StandardFonts.Helvetica);
    const page = made.addPage([700, 900]);
    page.setMediaBox(50, 60, 600, 800);
    page.drawText("EDGE", { x: 605, y: 400, size: 12, font });
    const path = "mem:/edge.pdf";
    const bytes = await made.save();
    const s: PdfSource = { id: uid("s"), path, size: bytes.length, mtimeMs: 1000, pages: 1 };
    const pages = [pg(s, 0)];
    // page space: x 555..590, baseline y 460; cut there, shown 2× at 100,100
    const piece = cut(s, 0, { x: 100, y: 100, w: 120, h: 100, cut: [540, 430, 60, 50] });
    const p = project([s], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, PLAIN, memDeps({ [path]: bytes }));
    const { doc, xobjects } = await contents(out, 0);
    const form = [...cutForms(doc, xobjects).values()][0]!;
    expect(numsOf(form.dict, "BBox")).toEqual([50, 60, 650, 860]);
    expect(numsOf(form.dict, "Matrix")).toEqual([1, 0, 0, 1, 0, 0]);
    const t = await textItems(out);
    // the original and the piece's (24 pt)
    expect(t.pages[0]!.filter((x) => x[0] === "EDGE").map((x) => x[1])).toEqual([12, 24]);
  });

  it("from a page deleted from the project travels as a form only: no page, field, outline or annotation", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1)];
    const piece = cut(s, 2);
    const p = project([s], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const t = await textItems(out);
    expect(t.numPages).toBe(2);
    expect(t.pages[0]!.filter((x) => x[0] === "Page 3 of 3")).toEqual([["Page 3 of 3", 36, 24, 65, 410]]);
    expect(t.annots).toEqual([0, 0]);
    const { doc, xobjects } = await contents(out, 0);
    expect(cutForms(doc, xobjects).size).toBe(1);
    expect(doc.catalog.has(PDFName.of("AcroForm"))).toBe(false);
    expect(doc.catalog.has(PDFName.of("Outlines"))).toBe(false);
  });

  it("from a page with fields leaves no widget, field or page of it in the file", async () => {
    const plain = source("plain_3p.pdf");
    const form = source("form_acro.pdf");
    const pages = [pg(plain, 0), pg(plain, 1)];
    const piece = cut(form, 0, { cut: [40, 40, 300, 250], w: 300, h: 250, y: 300 });
    const p = project([plain, form], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const doc = await PDFDocument.load(out, { updateMetadata: false });
    let widgets = 0;
    let fields = 0;
    let pageNodes = 0;
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      const d = obj instanceof PDFDict ? obj : obj instanceof PDFStream ? obj.dict : null;
      if (!d) continue;
      if (d.get(PDFName.of("Subtype"))?.toString() === "/Widget") widgets++;
      if (d.has(PDFName.of("FT"))) fields++;
      if (d.get(PDFName.of("Type"))?.toString() === "/Page") pageNodes++;
    }
    expect([widgets, fields, pageNodes]).toEqual([0, 0, 2]);
    // and the piece is there
    const { xobjects } = await contents(out, 0);
    expect(cutForms(doc, xobjects).size).toBe(1);
    expect((await textItems(out)).pages[0]!.some((x) => x[0] === "Name")).toBe(true);
  });

  it("from an owner-password PDF used only for the piece exports, the form present", async () => {
    const plain = source("plain_3p.pdf");
    const locked = source("owner_only.pdf");
    const pages = [pg(plain, 0)];
    const piece = cut(locked, 1);
    const p = project([plain, locked], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const t = await textItems(out);
    expect(t.numPages).toBe(1);
    expect(t.pages[0]!.filter((x) => x[0] === "Page 2 of 3")).toEqual([["Page 2 of 3", 36, 24, 65, 410]]);
  });

  it("of an owner-password PDF's deleted page, in a project of that PDF alone, exports (both extractions single-file)", async () => {
    const locked = source("owner_only.pdf");
    const pages = [pg(locked, 0)];
    const piece = cut(locked, 2);
    const p = project([locked], pages, { [pages[0]!.id]: [piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const t = await textItems(out);
    expect(t.numPages).toBe(1);
    expect(t.pages[0]!.filter((x) => x[0] === "Page 3 of 3")).toEqual([["Page 3 of 3", 36, 24, 65, 410]]);
  });

  it("in place on a /Rotate 90 page shows its text where the page has it", async () => {
    const s = source("rotated.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const piece = cut(s, 1, { x: HEADER[0], y: HEADER[1], w: HEADER[2], h: HEADER[3] });
    const p = project([s], pages, { [pages[1]!.id]: [fillOf(piece, "#ffffff"), piece] });
    const out = await buildPdf(p, PLAIN, nodeDeps());
    const t = await textItems(out);
    expect(t.pages[1]!.filter((x) => x[0] === "Page 2 of 3")).toEqual([
      ["Page 2 of 3", 24, 24, 60, 770],
      ["Page 2 of 3", 24, 24, 60, 770],
    ]);
  });

  it("whose reference source is missing or changed is refused with the usual messages", async () => {
    const plain = source("plain_3p.pdf");
    const gone: PdfSource = { id: uid("s"), path: "C:/nowhere/gone.pdf", size: 10, mtimeMs: 1000, pages: 3 };
    const pages = [pg(plain, 0)];
    const p = project([plain, gone], pages, { [pages[0]!.id]: [cut(gone, 0)] });
    const e1 = await buildPdf(p, PLAIN, nodeDeps()).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(PdfExportError);
    expect((e1 as PdfExportError).code).toBe("source-missing");
    expect((e1 as PdfExportError).message).toBe("gone.pdf is missing. Put it back or relink it, then export again.");

    const other = { ...source("rotated.pdf"), size: 1 };
    const p2 = project([plain, other], pages, { [pages[0]!.id]: [cut(other, 0)] });
    const e2 = await buildPdf(p2, PLAIN, nodeDeps()).catch((e: unknown) => e);
    expect((e2 as PdfExportError).code).toBe("source-changed");
  });

  it("is skipped entirely by a project without one: one extraction, one load, no copy", async () => {
    const counts = { getDocument: 0, extract: 0 };
    const spyDeps = (): ExportDeps => {
      const base = nodeDeps();
      return nodeDeps({
        pdfjs: async () => {
          const lib = await base.pdfjs();
          return {
            getDocument: (src) => {
              counts.getDocument++;
              const task = lib.getDocument(src);
              return {
                destroy: () => task.destroy(),
                promise: task.promise.then((d) => {
                  // an own property on the real proxy (its methods use private fields)
                  const extractPages = d.extractPages.bind(d);
                  d.extractPages = (e) => {
                    counts.extract++;
                    return extractPages(e);
                  };
                  return d;
                }),
              };
            },
          } as PdfjsLike;
        },
      });
    };
    const load = vi.spyOn(PDFDocument, "load");
    const copier = vi.spyOn(PDFObjectCopier, "for");
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1)];
    const w: PdfAnnot = { id: uid("w"), t: "whiteout", x: 10, y: 10, w: 50, h: 20, c: "#ffffff" };
    await buildPdf(project([s], pages, { [pages[0]!.id]: [w] }), PLAIN, spyDeps());
    expect([counts.extract, load.mock.calls.length, copier.mock.calls.length]).toEqual([1, 1, 0]);

    // the counters do see the reference route
    counts.extract = 0;
    load.mockClear();
    await buildPdf(project([s], pages, { [pages[0]!.id]: [cut(s, 2)] }), PLAIN, spyDeps());
    expect([counts.extract, load.mock.calls.length, copier.mock.calls.length]).toEqual([2, 2, 1]);
  });
});

/* ---------------- outlines (0.9.7) ---------------- */

/** pdf.js's path drawing codes inside constructPath (DrawOPS). */
const DRAW = { moveTo: 0, lineTo: 1, curveTo: 2, quadraticCurveTo: 3, closePath: 4 } as const;
const DRAW_ARGS: Record<number, number> = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 };

interface PathOp {
  /** what ends the path: "fill", "endPath" (a clip), … */
  paint: string;
  /** drawing codes in order */
  codes: number[];
  /** [minX, minY, maxX, maxY] in the space the path was drawn in */
  box: number[];
}

/** What pdf.js makes of page `i`: the paths each form XObject is drawn
 *  inside (the clips since its `save`), and every filled path. */
async function opsOf(bytes: Uint8Array, i: number): Promise<{ pieces: { clips: PathOp[] }[]; fills: PathOp[] }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument({ data: bytes.slice(), verbosity: 0, standardFontDataUrl: "node_modules/pdfjs-dist/standard_fonts/" });
  const doc = await task.promise;
  try {
    const list = await (await doc.getPage(i + 1)).getOperatorList();
    const names: Record<number, string> = {};
    for (const [k, v] of Object.entries(pdfjs.OPS)) names[v as number] = k;
    const pathAt = (k: number): PathOp => {
      const [paint, data, box] = list.argsArray[k] as [number, ArrayLike<number>[], ArrayLike<number>];
      const d = data[0]!;
      const codes: number[] = [];
      for (let j = 0; j < d.length; ) {
        const c = d[j]!;
        codes.push(c);
        j += 1 + (DRAW_ARGS[c] ?? 0);
      }
      return { paint: names[paint] ?? String(paint), codes, box: Array.from(box) };
    };
    const pieces: { clips: PathOp[] }[] = [];
    const fills: PathOp[] = [];
    let since: PathOp[] = [];
    list.fnArray.forEach((fn, k) => {
      const name = names[fn];
      if (name === "save") since = [];
      else if (name === "constructPath") {
        const op = pathAt(k);
        if (op.paint === "fill" || op.paint === "eoFill") fills.push(op);
        if (op.paint === "endPath" && /^(clip|eoClip)$/.test(names[list.fnArray[k - 1]!] ?? "")) since.push(op);
      } else if (name === "paintFormXObjectBegin") pieces.push({ clips: since });
    });
    return { pieces, fills };
  } finally {
    await task.destroy();
  }
}

/** Every /Subtype /Image object in the file. */
function imageCount(doc: PDFDocument): number {
  let n = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFStream && obj.dict.get(PDFName.of("Subtype"))?.toString() === "/Image") n++;
  }
  return n;
}

const near = (got: number[], want: number[]): void => {
  expect(got).toHaveLength(want.length);
  got.forEach((v, k) => expect(v).toBeCloseTo(want[k]!, 2));
};

describe.skipIf(!HAVE)("a cut-out with an outline in the exported PDF", () => {
  const ELLIPSE: CutShape = { k: "ellipse" };

  it("a project of rectangle cuts writes the cut stream 0.9.6 wrote, byte for byte", async () => {
    // captured from the 0.9.6 code before outlines existed (form names are
    // random per export: normalised)
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    const a: PdfCutout = { id: uid("cut"), t: "cutout", x: 60.5, y: 300.25, w: 330, h: 60, src: s.id, page: 0, cut: [...HEADER] };
    const b: PdfCutout = { id: uid("cut"), t: "cutout", x: 300, y: 500, w: 40, h: 220, r: 90, src: s.id, page: 1, cut: [...HEADER] };
    const p = project([s], pages, { [pages[0]!.id]: [fillOf(a, "#fafafa"), a, b] });
    const { streams } = await contents(await buildPdf(p, PLAIN, nodeDeps()), 0);
    expect(streams[streams.length - 1]!.replace(/TrtCut-\d+/g, "TrtCut-N")).toBe(
      [
        "q 0.98 0.98 0.98 rg 50 761.89 220 40 re f Q",
        "q 60.5 481.64 330 60 re W n 1.5 0 0 1.5 -14.5 -661.195 cm /TrtCut-N Do Q",
        "q 300 121.89 40 220 re W n 0 1 -1 0 551.89 -88.11 cm 1 0 0 1 160 -550 cm /TrtCut-N Do Q",
      ].join("\n"),
    );
  });

  it("an ellipse piece over its fill exports as vector paths in the page's cut stream", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    // the header moved down and squished 1.5×1.5 over a magenta spot
    const piece = cut(s, 0, { x: 60.5, y: 300.25, w: 330, h: 60, shape: ELLIPSE });
    const fill: PdfCutFill = { ...fillOf(piece, "#ff00ff"), shape: ELLIPSE };
    const shaped = await buildPdf(project([s], pages, { [pages[0]!.id]: [fill, piece] }), PLAIN, nodeDeps());
    const { shape: _s, ...plainPiece } = piece;
    const { shape: _f, ...plainFill } = fill;
    const boxed = await buildPdf(project([s], pages, { [pages[0]!.id]: [plainFill, plainPiece] }), PLAIN, nodeDeps());

    // the stream: the fill is the outline filled, the piece clipped by its box
    // and then its outline, in that order, before the form is drawn
    const { doc, streams, xobjects } = await contents(shaped, 0);
    const last = streams[streams.length - 1]!;
    expect(last).toMatch(/^q 1 0 1 rg 270 781\.89 m (\S+ ){6}c (\S+ ){6}c (\S+ ){6}c (\S+ ){6}c h f Q\n/);
    expect(last).toMatch(/\nq 60\.5 481\.64 330 60 re W n 390\.5 511\.64 m (\S+ ){6}c (\S+ ){6}c (\S+ ){6}c (\S+ ){6}c h W n 1\.5 0 0 1\.5 -14\.5 -661\.195 cm \/TrtCut-\d+ Do Q$/);
    expect(last).not.toContain(" re f");

    // nothing else changed: same streams, same forms, no picture added
    const other = await contents(boxed, 0);
    expect(streams.length).toBe(other.streams.length);
    expect(streams.slice(0, -1)).toEqual(other.streams.slice(0, -1));
    expect(cutForms(doc, xobjects).size).toBe(1);
    expect(xobjects!.keys().length).toBe(other.xobjects!.keys().length);
    expect(imageCount(doc)).toBe(imageCount(other.doc));
    expect(imageCount(doc)).toBe(0);

    // read back by pdf.js: the form is drawn inside two clips (the box, then
    // a curved closed path spanning the box), the fill is a curved path over
    // its own box
    const ops = await opsOf(shaped, 0);
    expect(ops.pieces).toHaveLength(1);
    const [box, outline] = ops.pieces[0]!.clips;
    expect(ops.pieces[0]!.clips).toHaveLength(2);
    near(box!.box, [60.5, 481.64, 390.5, 541.64]);
    expect(outline!.codes).toEqual([DRAW.moveTo, DRAW.curveTo, DRAW.curveTo, DRAW.curveTo, DRAW.curveTo, DRAW.closePath]);
    near(outline!.box, [60.5, 481.64, 390.5, 541.64]);
    const curved = ops.fills.filter((f) => f.codes.includes(DRAW.curveTo));
    expect(curved).toHaveLength(1);
    near(curved[0]!.box, [50, 761.89, 270, 801.89]);
    // the rectangle export: one clip, no curved fill
    const was = await opsOf(boxed, 0);
    expect(was.pieces[0]!.clips).toHaveLength(1);
    expect(was.fills.filter((f) => f.codes.includes(DRAW.curveTo))).toEqual([]);

    // the content is still the page's own text, mapped as a rectangle maps it
    const t = await textItems(shaped);
    expect(t.pages[0]!.filter((x) => x[0] === "Page 1 of 3")).toEqual([
      ["Page 1 of 3", 24, 24, 60, 770],
      ["Page 1 of 3", 36, 36, 75.5, 493.8],
    ]);
  });

  it("a turned, squished polygon piece on a /Rotate 90 page is clipped in its upright frame", async () => {
    const s = source("rotated.pdf");
    const pages = [pg(s, 0), pg(s, 1), pg(s, 2)];
    // a triangle whose corners touch all four sides of the frame
    const tri: CutShape = { k: "polygon", p: encodeOutline([0, 0, 1, 0.2, 0.6, 1], 3) };
    // a 40×330 box turned 90: its upright frame is 330×40 (squished 1.5×1)
    const piece = cut(s, 1, { x: 200, y: 300, w: 40, h: 330, r: 90, shape: tri });
    const out = await buildPdf(project([s], pages, { [pages[1]!.id]: [piece] }), PLAIN, nodeDeps());
    const { streams } = await contents(out, 1);
    const last = streams[streams.length - 1]!;
    // box, turn, then the triangle mapped into the frame (v down → y up), then the scale
    expect(last).toMatch(/^q \S+ \S+ 40 330 re W n 0 1 -1 0 \S+ \S+ cm (\S+) (\S+) m (\S+) (\S+) l (\S+) (\S+) l h W n 1\.5 0 0 1 /);
    const m = /cm (\S+) (\S+) m (\S+) (\S+) l (\S+) (\S+) l h W n/.exec(last)!;
    const [x0, y0, x1, y1, x2, y2] = m.slice(1).map(Number) as [number, number, number, number, number, number];
    // the frame's left / top, right / 20 % down, 60 % along / bottom
    expect(x1 - x0).toBeCloseTo(330, 3);
    expect(y0 - y1).toBeCloseTo(8, 3);
    expect(x2 - x0).toBeCloseTo(198, 3);
    expect(y0 - y2).toBeCloseTo(40, 3);
    const ops = await opsOf(out, 1);
    expect(ops.pieces[0]!.clips.map((c) => c.codes)).toEqual([
      [DRAW.moveTo, DRAW.lineTo, DRAW.lineTo, DRAW.lineTo, DRAW.closePath],
      [DRAW.moveTo, DRAW.lineTo, DRAW.lineTo, DRAW.closePath],
    ]);
    near(ops.pieces[0]!.clips[1]!.box, [x0, y2, x1, y0]);
    // the content still comes through, at the piece's size
    expect((await textItems(out)).pages[1]!.some((x) => x[0] === "Page 2 of 3" && x[1] !== 24)).toBe(true);
  });

  it("a lasso piece writes one curve per stored point", async () => {
    const s = source("plain_3p.pdf");
    const pages = [pg(s, 0)];
    const n = 120;
    const uv: number[] = [];
    for (let k = 0; k < n; k++) {
      const t = (2 * Math.PI * k) / n;
      uv.push(0.5 + 0.5 * Math.cos(t), 0.5 + 0.5 * Math.sin(t) * (k % 2 ? 0.9 : 1));
    }
    const lasso: CutShape = { k: "lasso", p: encodeOutline(uv, n) };
    const piece = cut(s, 0, { shape: lasso });
    const out = await buildPdf(project([s], pages, { [pages[0]!.id]: [{ ...fillOf(piece, "#ffffff"), shape: lasso }, piece] }), PLAIN, nodeDeps());
    const ops = await opsOf(out, 0);
    const clip = ops.pieces[0]!.clips[1]!;
    expect(clip.codes.filter((c) => c === DRAW.curveTo)).toHaveLength(n);
    expect(ops.fills.filter((f) => f.codes.filter((c) => c === DRAW.curveTo).length === n)).toHaveLength(1);
  });
});

/* ---------------- Elements (0.9.7) ---------------- */

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

describe.skipIf(!HAVE)("Elements and the exported PDF", () => {
  // Three elements, none placed: one from a page the document shows, one
  // from a page it no longer shows (an outline), one from a source no page
  // uses at all (a lasso, cut on a turned page).
  const shelf = (a: PdfSource, b: PdfSource): PdfElement[] => {
    const n = 24;
    const uv: number[] = [];
    for (let k = 0; k < n; k++) uv.push(0.5 + 0.45 * Math.cos((2 * Math.PI * k) / n), 0.5 + 0.4 * Math.sin((2 * Math.PI * k) / n));
    return [
      { id: "el-shown", t: "pdf", src: a.id, page: 0, cut: [60, 300, 240, 90] },
      { id: "el-deleted", t: "pdf", src: a.id, page: 2, cut: [...HEADER], shape: { k: "ellipse" } },
      { id: "el-unused", t: "pdf", src: b.id, page: 1, cut: [40, 120, 300, 200], shape: { k: "lasso", p: encodeOutline(uv, n) }, rot: 90 },
    ];
  };

  it("an element nobody placed changes no byte of the export", async () => {
    const s = source("plain_3p.pdf");
    const r = source("rotated.pdf");
    const pages = [pg(s, 0), pg(s, 1)];
    const w: PdfAnnot = { id: uid("w"), t: "whiteout", x: 400, y: 600, w: 80, h: 30, c: "#ffffff" };
    const without = project([s, r], pages, { [pages[0]!.id]: [w] });
    const withShelf: ProjectFile = { ...without, elements: shelf(s, r) };
    for (const opts of [PLAIN, { flattenMarks: true, flattenForms: true }] as PdfExportOptions[]) {
      // nodeDeps fixes the clock, so two exports of one project are equal byte for byte
      const a = await buildPdf(without, opts, nodeDeps());
      const again = await buildPdf(without, opts, nodeDeps());
      expect(sameBytes(again, a), "two exports of one project differ: the comparison below would prove nothing").toBe(true);
      const b = await buildPdf(withShelf, opts, nodeDeps());
      expect(b.length).toBe(a.length);
      expect(sameBytes(b, a)).toBe(true);
    }
    // the same export with a piece on its page does change: the compare can see one
    const placed: PdfCutout = { id: uid("cut"), t: "cutout", x: 300, y: 400, w: 220, h: 40, src: s.id, page: 2, cut: [...HEADER] };
    const withPiece = await buildPdf({ ...withShelf, pdf: { ...withShelf.pdf!, annots: { [pages[0]!.id]: [w, placed] } } }, PLAIN, nodeDeps());
    expect(sameBytes(withPiece, await buildPdf(without, PLAIN, nodeDeps()))).toBe(false);
  });

  it("a placed element exports as a piece: sharp, from a page the document no longer shows", async () => {
    const { pieceForElement } = await import("../editor/marks/elements");
    const s = source("plain_3p.pdf");
    const r = source("rotated.pdf");
    const pages = [pg(s, 0), pg(s, 1)];
    const els = shelf(s, r);
    const el = els[1]!;
    // placed on page 1 (612 × 792, not turned), centred at (300, 450)
    const piece = pieceForElement(el, 612, 792, 0, 300, 450);
    expect([piece.src, piece.page, piece.cut]).toEqual([el.src, el.page, el.cut]);
    expect(piece.shape).toEqual(el.shape);
    expect(piece.x + piece.w / 2).toBeCloseTo(300, 6);
    expect(piece.y + piece.h / 2).toBeCloseTo(450, 6);
    const p: ProjectFile = { ...project([s, r], pages, { [pages[0]!.id]: [piece] }), elements: els };
    const out = await buildPdf(p, PLAIN, nodeDeps());

    // one form of page 3's content, drawn with Do inside the ellipse; no picture
    const { doc, streams, xobjects } = await contents(out, 0);
    const forms = cutForms(doc, xobjects);
    expect(forms.size).toBe(1);
    const [name] = [...forms.keys()];
    expect(streams[streams.length - 1]).toContain(`/${name} Do Q`);
    expect(imageCount(doc)).toBe(0);
    const ops = await opsOf(out, 0);
    expect(ops.pieces).toHaveLength(1);
    expect(ops.pieces[0]!.clips).toHaveLength(2);
    expect(ops.pieces[0]!.clips[1]!.codes.filter((c) => c === DRAW.curveTo)).toHaveLength(4);
    // the deleted page's header, as text at the cut's size, where it was placed
    const t = await textItems(out);
    expect(t.numPages).toBe(2);
    const header = t.pages[0]!.filter((x) => x[0] === "Page 3 of 3");
    expect(header).toHaveLength(1);
    expect(header[0]!.slice(1, 3)).toEqual([24, 24]);
  });
});
