// Opacity (0.9.6) in the exported PDF: every mark but ink, highlights,
// whiteout and page pictures, when below 1, becomes a transparency group
// painted at its alpha by an outer form, in both modes (annotation /AP /N, or
// drawn into the page). An opaque mark is the single form it always was. Ink
// and highlights keep their own in-stream ExtGState. Blank pages: no PDF
// fixture needed.

import { existsSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from "pdf-lib";
import { describe, expect, it } from "vitest";
import type { MediaRef, PdfAnnot } from "../../core/types";
import { buildPdf } from "./export";
import { buildAppearance, markContext, registerAppearance, type Appearance } from "./marks";
import { CONSOLAS, apStream, consolas, encodePts, hasFont, nodeDeps, pg, project, rawAnnots, textBox, uid } from "./testkit";

const NO_FLAT = { flattenMarks: false, flattenForms: false };
const FLAT = { flattenMarks: true, flattenForms: false };

const media: MediaRef = { id: "m1", path: "src-tauri/icons/32x32.png", size: 0, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false };

const decode = (s: PDFStream): string =>
  new TextDecoder().decode(s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as unknown as { getContents(): Uint8Array }).getContents());

const deref = (doc: PDFDocument, v: unknown): unknown => (v instanceof PDFRef ? doc.context.lookup(v) : v);

function dictOf(doc: PDFDocument, d: PDFDict, key: string): PDFDict | null {
  const v = deref(doc, d.get(PDFName.of(key)));
  return v instanceof PDFDict ? v : null;
}

const numOf = (d: PDFDict | null, key: string): number | null => {
  const v = d?.get(PDFName.of(key));
  return v instanceof PDFNumber ? v.asNumber() : null;
};

/** What one appearance form is: its ops, and — for the 0.9.6 wrapper — its
 *  alpha and the group form it paints. */
function readForm(doc: PDFDocument, form: PDFStream) {
  const res = dictOf(doc, form.dict, "Resources");
  const gsDict = res ? dictOf(doc, res, "ExtGState") : null;
  const gs0 = gsDict ? dictOf(doc, gsDict, "GS0") : null;
  const xo = res ? dictOf(doc, res, "XObject") : null;
  const fm0 = xo ? deref(doc, xo.get(PDFName.of("Fm0"))) : null;
  const group = form.dict.get(PDFName.of("Group"));
  return {
    ops: decode(form),
    group: group instanceof PDFDict ? group.get(PDFName.of("S"))?.toString() ?? "" : null,
    CA: numOf(gs0, "CA"),
    ca: numOf(gs0, "ca"),
    inner: fm0 instanceof PDFStream ? fm0 : null,
  };
}

const rect = (over: { o?: number } = {}): PdfAnnot => ({
  id: uid("r"),
  t: "rect",
  c: "#000000",
  w: 4,
  a: [40, 40],
  b: [160, 120],
  ...over,
});

const signature = (o?: number): PdfAnnot => ({
  id: uid("sig"),
  t: "signature",
  x: 40,
  y: 200,
  w: 150,
  h: 50,
  c: "#000033",
  strokes: [encodePts([0.1, 0.5, 0.5, 0.3, 0.2, 0.7, 0.5, 0.8, 0.6, 0.9, 0.4, 0.5])],
  ...(o !== undefined ? { o } : {}),
});

const picture = (o?: number): PdfAnnot => ({ id: uid("pic"), t: "image", x: 200, y: 40, w: 60, h: 40, media: "m1", ...(o !== undefined ? { o } : {}) });

/** Export `marks` on one blank page; the raw annotations (annotation mode). */
async function annotsOf(marks: PdfAnnot[], deps = nodeDeps()) {
  const page = pg(null, 0, 0, 400, 400);
  const out = await buildPdf(project([], [page], { [page.id]: marks }, {}, [media]), NO_FLAT, deps);
  return rawAnnots(out, 0);
}

describe("annotation mode", () => {
  it("a translucent rect's /AP /N paints a transparency group at its alpha; the opaque one is unchanged", async () => {
    const { doc, annots } = await annotsOf([rect({ o: 0.5 }), rect()]);
    expect(annots).toHaveLength(2);
    const faded = readForm(doc, apStream(doc, annots[0]!)!);
    const plain = readForm(doc, apStream(doc, annots[1]!)!);
    expect(faded.ops).toBe("/GS0 gs /Fm0 Do");
    expect([faded.CA, faded.ca]).toEqual([0.5, 0.5]);
    expect(faded.group).toBeNull();
    const inner = readForm(doc, faded.inner!);
    expect(inner.group).toBe("/Transparency");
    expect(inner.ops).toBe(plain.ops);
    // the opaque rect: one form, no group, no graphics state
    expect(plain.group).toBeNull();
    expect(plain.CA).toBeNull();
    expect(plain.inner).toBeNull();
    expect(plain.ops).toMatch(/ re S$/);
    // the fade lives in the appearance only: no /CA on either annotation
    for (const a of annots) expect(a.get(PDFName.of("CA"))).toBeUndefined();
    // and the wrapper's box is the mark's box
    const bbox = (s: PDFStream) => (s.dict.lookup(PDFName.of("BBox")) as PDFArray).asArray().map((n) => Number(n.toString()));
    expect(bbox(apStream(doc, annots[0]!)!)).toEqual(bbox(faded.inner!));
  });

  it("pictures and signatures are wrapped at 0.25", async () => {
    const { doc, annots } = await annotsOf([picture(0.25), signature(0.25)]);
    for (const a of annots) {
      const f = readForm(doc, apStream(doc, a)!);
      expect(f.ops).toBe("/GS0 gs /Fm0 Do");
      expect([f.CA, f.ca]).toEqual([0.25, 0.25]);
      expect(readForm(doc, f.inner!).group).toBe("/Transparency");
    }
    expect(readForm(doc, readForm(doc, apStream(doc, annots[0]!)!).inner!).ops).toContain("/Im0 Do");
  });

  it("ink and highlights at 0.4 keep their single stream with its own gs, no group", async () => {
    const ink: PdfAnnot = { id: uid("i"), t: "ink", kind: "pen", c: "#ff0000", w: 3, o: 0.4, p: encodePts([50, 50, 1, 150, 90, 1]) };
    const hl: PdfAnnot = { id: uid("h"), t: "highlight", c: "#ffff00", o: 0.4, rects: [[60, 300, 200, 16]] };
    const { doc, annots } = await annotsOf([ink, hl]);
    for (const a of annots) {
      const f = readForm(doc, apStream(doc, a)!);
      expect(f.ops.startsWith("/GS0 gs ")).toBe(true);
      expect(f.ops).not.toContain("/Fm0 Do");
      expect(f.inner).toBeNull();
      expect(f.group).toBeNull();
      expect(f.CA).toBe(0.4);
    }
  });

  it.skipIf(!hasFont("Georgia"))("a filled text box is ONE group: fill first, then its text", async () => {
    const { doc, annots } = await annotsOf([textBox({ id: uid("t"), bg: "#000000", c: "#000000", o: 0.5 } as never)]);
    const f = readForm(doc, apStream(doc, annots[0]!)!);
    expect(f.ops).toBe("/GS0 gs /Fm0 Do");
    const inner = readForm(doc, f.inner!);
    expect(inner.group).toBe("/Transparency");
    expect(inner.ops).toMatch(/^q 0 0 0 rg [\d. -]+ re f Q /);
    expect(inner.ops).toContain("BT");
  });

  it.skipIf(!existsSync(CONSOLAS))("an Arabic box drawn as a picture: the picture sits inside the group", async () => {
    const deps = nodeDeps({ resolveFonts: consolas("full") });
    const box = textBox({ id: uid("t"), text: "مرحبا بالعالم", fontId: "lib:Consolas", o: 0.5 } as never);
    const { doc, annots } = await annotsOf([box], deps);
    expect(deps.rasterCalls).toHaveLength(1);
    const f = readForm(doc, apStream(doc, annots[0]!)!);
    expect(f.ops).toBe("/GS0 gs /Fm0 Do");
    expect(readForm(doc, f.inner!).ops).toContain("/Im0 Do");
  });

  it("whiteout never fades, even given a stray o", async () => {
    const wo = { id: uid("w"), t: "whiteout", x: 10, y: 10, w: 50, h: 20, c: "#ffffff", o: 0.3 } as unknown as PdfAnnot;
    const { doc, annots } = await annotsOf([wo]);
    const f = readForm(doc, apStream(doc, annots[0]!)!);
    expect(f.inner).toBeNull();
    expect(f.ops).toMatch(/ re f$/);
  });
});

describe("drawn into the page (flattened)", () => {
  it("no annotations; the page paints the outer form, which paints the group at its alpha", async () => {
    const page = pg(null, 0, 0, 400, 400);
    const out = await buildPdf(project([], [page], { [page.id]: [rect({ o: 0.5 })] }), FLAT, nodeDeps());
    const doc = await PDFDocument.load(out, { updateMetadata: false });
    const p = doc.getPage(0);
    expect(p.node.Annots()?.size() ?? 0).toBe(0);
    const xo = p.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    const names = xo.keys().map((k) => k.asString()).filter((k) => k.startsWith("/TrtMark"));
    expect(names).toHaveLength(1);
    const outer = readForm(doc, xo.lookup(PDFName.of(names[0]!.slice(1))) as PDFStream);
    expect(outer.ops).toBe("/GS0 gs /Fm0 Do");
    expect([outer.CA, outer.ca]).toEqual([0.5, 0.5]);
    expect(readForm(doc, outer.inner!).group).toBe("/Transparency");
  });

  it("a page picture given an o still goes under everything, unwrapped", async () => {
    const page = pg(null, 0, 0, 400, 400);
    const bg = { id: uid("bg"), t: "image", x: 0, y: 0, w: 400, h: 400, media: "m1", bg: true, o: 0.5 } as unknown as PdfAnnot;
    const out = await buildPdf(project([], [page], { [page.id]: [bg] }, {}, [media]), NO_FLAT, nodeDeps());
    const doc = await PDFDocument.load(out, { updateMetadata: false });
    const p = doc.getPage(0);
    const xo = p.node.Resources()!.lookup(PDFName.of("XObject"), PDFDict);
    const names = xo.keys().map((k) => k.asString()).filter((k) => k.startsWith("/TrtPage"));
    expect(names).toHaveLength(1);
    const form = readForm(doc, xo.lookup(PDFName.of(names[0]!.slice(1))) as PDFStream);
    expect(form.group).toBeNull();
    expect(form.CA).toBeNull();
    expect(form.ops).toContain("/Im0 Do");
    expect(form.ops).not.toContain("/Fm0");
  });
});

describe("buildAppearance and registerAppearance", () => {
  const appOf = async (a: PdfAnnot): Promise<Appearance | null> => {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    return buildAppearance(a, { x: 0, y: 0, w: 400, h: 400 }, markContext(doc, project([], [], {}, {}, [media]), nodeDeps()));
  };

  it("carries the opacity below 1 only, and never for ink or highlights", async () => {
    expect((await appOf(rect({ o: 0.5 })))!.opacity).toBe(0.5);
    expect((await appOf(rect({ o: 0 })))!.opacity).toBe(0);
    expect(await appOf(rect())).not.toHaveProperty("opacity");
    expect(await appOf(signature())).not.toHaveProperty("opacity");
    const ink: PdfAnnot = { id: "i", t: "ink", kind: "marker", c: "#00ff00", w: 12, o: 0.4, p: encodePts([10, 10, 1, 90, 10, 1]) };
    expect(await appOf(ink)).not.toHaveProperty("opacity");
  });

  it("an opaque appearance is one form exactly as before; alpha rounded to 3 decimals", async () => {
    const doc = await PDFDocument.create();
    const app: Appearance = { rect: [0, 0, 10, 10], ops: "0 0 0 rg 0 0 10 10 re f", resources: {}, annot: { Subtype: "Square" } };
    for (const o of [undefined, 1, 2, Number.NaN]) {
      const f = readForm(doc, doc.context.lookup(registerAppearance(doc, { ...app, ...(o !== undefined ? { opacity: o } : {}) })) as PDFStream);
      expect(f.ops).toBe(app.ops);
      expect(f.inner).toBeNull();
      expect(f.group).toBeNull();
    }
    const w = readForm(doc, doc.context.lookup(registerAppearance(doc, { ...app, opacity: 0.33333 })) as PDFStream);
    expect([w.CA, w.ca]).toEqual([0.333, 0.333]);
    expect(readForm(doc, w.inner!).ops).toBe(app.ops);
  });
});
