// Cut-outs (0.9.6) through the whole export, with real pdf.js and pdf-lib: the
// piece is vector content of its source page, clipped to its box and drawn
// over its fill; a reference page (one the output does not show) travels as
// a form only, never as a page with its annotations or fields.

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectCopier, PDFRawStream, PDFRef, PDFStream, StandardFonts, decodePDFRawStream } from "pdf-lib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot, PdfCutFill, PdfCutout, PdfSource } from "../../core/types";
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
