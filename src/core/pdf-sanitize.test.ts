// A PDF text mark's optional `fontId` (0.9.4 font library) through load-time
// sanitation: kept when well-shaped, removed alone when not, never invented;
// the rule on the legacy `font` is unchanged. Below them, the later optional
// parts (opacity, shape looks, cut-outs, cut outlines) the same way.

import { describe, expect, it } from "vitest";
import { createPdfProject } from "./pdf-project";
import { PDF_CUT_MIN_SIDE, checkPdfInvariants, sanitizePdfAnnot, sanitizePdfElements, sanitizePdfMeta } from "./pdf-sanitize";
import { sanitizeProject } from "./project";
import { CUT_SHAPE_MAX_CHARS, CUT_SHAPE_MAX_POINTS, CUT_SHAPE_TOTAL_POINTS, sameCutShape } from "./cut-shape";
import type { CutShape, MediaRef, PdfAnnot, PdfSource, ProjectFile } from "./types";
import { ELEMENTS_MAX, PDF_TEXT_MAX_RUNS } from "./types";

/** A 0.9.3 text mark: every field differs from the defaults a sanitizer
 *  could fill in. */
const mark = (): Record<string, unknown> => ({
  id: "t1",
  t: "text",
  x: 11,
  y: 22,
  w: 133,
  h: 44,
  text: "Hello",
  font: "Georgia",
  size: 17,
  c: "#123456",
  bold: true,
  italic: false,
  align: "center",
});
const clean = (raw: Record<string, unknown>): PdfAnnot | null => sanitizePdfAnnot(raw, new Set());

describe("a text mark's fontId on load", () => {
  it("keeps a well-shaped fontId (installed and library) beside the legacy font", () => {
    expect(clean({ ...mark(), fontId: "Consolas" })).toStrictEqual({ ...mark(), fontId: "Consolas" });
    expect(clean({ ...mark(), fontId: "lib:Inter" })).toMatchObject({ font: "Georgia", fontId: "lib:Inter" });
  });

  it.each([
    ["empty", ""],
    ["bare lib:", "lib:"],
    ["leading space", " Consolas"],
    ["control character", "Cons\u0007olas"],
    ["too long", "x".repeat(97)],
    ["a number", 42],
    ["null", null],
    ["an object", { id: "Consolas" }],
  ])("removes an ill-shaped fontId (%s) and keeps the mark with its legacy font", (_why, bad) => {
    const out = clean({ ...mark(), fontId: bad });
    expect(out).toStrictEqual(mark());
    expect("fontId" in out!).toBe(false);
  });

  it("an absent fontId stays absent: a 0.9.3 mark comes back unchanged", () => {
    const out = clean(mark());
    expect(out).toStrictEqual(mark());
    expect("fontId" in out!).toBe(false);
  });

  it("a mark whose legacy font is unknown is still dropped, whatever its fontId", () => {
    expect(clean({ ...mark(), font: "Consolas", fontId: "Consolas" })).toBeNull();
  });

  it("checkPdfInvariants reports a fontId the sanitizer would remove, and passes a good one", () => {
    const p = createPdfProject("x", { path: "C:\\a.pdf", size: 1, mtimeMs: 1, pages: 1 });
    const id = p.pdf!.pages[0]!.id;
    const withMark = (a: Record<string, unknown>) => ({ ...p, pdf: { ...p.pdf!, annots: { [id]: [a as unknown as PdfAnnot] } } });
    expect(checkPdfInvariants(withMark({ ...mark(), fontId: "lib:" }))).toContain("mark t1: invalid fontId");
    expect(checkPdfInvariants(withMark({ ...mark(), fontId: "lib:Inter" }))).toEqual([]);
  });
});

describe("a text mark's style runs on load (0.9.4)", () => {
  // mark(): text "Hello", Georgia 17 #123456, bold ON, italic off
  const R1 = { s: 1, e: 3, c: "#aa0000" };
  const R2 = { s: 3, e: 5, size: 23, italic: true };
  const runsOf = (raw: Record<string, unknown>): unknown => {
    const out = clean(raw) as Record<string, unknown> | null;
    expect(out).not.toBeNull();
    return out!.runs;
  };

  it("keeps good runs", () => {
    expect(runsOf({ ...mark(), runs: [R1, R2] })).toEqual([R1, R2]);
  });

  it("a 0.9.3 mark (no runs key) comes back exactly as before", () => {
    const out = clean(mark());
    expect(out).toStrictEqual(mark());
    expect("runs" in out!).toBe(false);
  });

  it.each([
    ["not an array", { s: 1, e: 3 }],
    // each beside a good run, so "the WHOLE array" is what is checked
    ["non-integer s", [{ ...R1, s: 1.5 }, R2]],
    ["negative s", [{ ...R1, s: -1 }, R2]],
    ["e past the text", [R1, { ...R2, e: 6 }]],
    ["empty range", [{ ...R1, e: 1 }, R2]],
    ["unsorted", [R2, R1]],
    ["overlapping", [{ ...R1, e: 4 }, R2]],
    ["not a record", [R1, "x"]],
  ])("a structural fault (%s) drops the whole array and keeps the box", (_why, runs) => {
    const out = clean({ ...mark(), runs });
    expect(out).toStrictEqual(mark());
  });

  it("a split surrogate pair drops the whole array", () => {
    const m = { ...mark(), text: "a\u{1F600}b" }; // pair at [1, 3)
    expect(clean({ ...m, runs: [{ s: 2, e: 4, c: "#aa0000" }] })).toStrictEqual(m);
    expect(clean({ ...m, runs: [{ s: 0, e: 2, c: "#aa0000" }] })).toStrictEqual(m);
    expect(runsOf({ ...m, runs: [{ s: 1, e: 3, c: "#aa0000" }] })).toEqual([{ s: 1, e: 3, c: "#aa0000" }]);
  });

  it(`more than ${PDF_TEXT_MAX_RUNS} runs drops the whole array`, () => {
    const text = "x".repeat(2 * PDF_TEXT_MAX_RUNS + 4);
    const many = Array.from({ length: PDF_TEXT_MAX_RUNS + 1 }, (_, k) => ({ s: 2 * k, e: 2 * k + 1, bold: false }));
    expect(runsOf({ ...mark(), text, runs: many })).toBeUndefined();
    expect(runsOf({ ...mark(), text, runs: many.slice(1) })).toHaveLength(PDF_TEXT_MAX_RUNS);
  });

  it.each([
    ["font off the whitelist", { font: "Comic Sans" }],
    ["size too small", { size: 3 }],
    ["size too big", { size: 289 }],
    ["size not a number", { size: "20" }],
    ["unreadable colour", { c: "red" }],
    ["bold not a boolean", { bold: 1 }],
    ["italic not a boolean", { italic: "yes" }],
  ])("a bad field (%s) drops that field only", (_why, bad) => {
    // every field set, none equal to the box's own style
    const full: Record<string, unknown> = { s: 1, e: 4, font: "Arial", size: 23, c: "#aa0000", bold: false, italic: true };
    const want = { ...full };
    delete want[Object.keys(bad)[0]!];
    expect(runsOf({ ...mark(), runs: [{ ...full, ...bad }] })).toEqual([want]);
  });

  it("a fontId is kept only well-shaped AND beside a valid font", () => {
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 3, font: "Segoe UI", fontId: "Consolas" }] })).toEqual([
      { s: 1, e: 3, font: "Segoe UI", fontId: "Consolas" },
    ]);
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 3, font: "Segoe UI", fontId: " Consolas" }] })).toEqual([
      { s: 1, e: 3, font: "Segoe UI" },
    ]);
    // no font: the fontId goes, and the run with it (nothing left)
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 3, fontId: "Consolas" }, R2] })).toEqual([R2]);
  });

  it("a colour is stored lowercase #rrggbb; unknown keys are not copied", () => {
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 3, c: "#ABC", evil: 1 }] })).toEqual([{ s: 1, e: 3, c: "#aabbcc" }]);
  });

  it("a run left empty is dropped; none left = no key", () => {
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 3, c: "nope" }, R2] })).toEqual([R2]);
    const out = clean({ ...mark(), runs: [{ s: 1, e: 3, c: "nope" }] });
    expect("runs" in out!).toBe(false);
  });

  it("then the canonical form: a field equal to the box's style goes, neighbours merge", () => {
    // size 17 and bold true are the box's own
    expect(runsOf({ ...mark(), runs: [{ s: 1, e: 2, size: 17, c: "#aa0000" }, { s: 2, e: 3, bold: true, c: "#aa0000" }] })).toEqual([R1]);
    expect("runs" in clean({ ...mark(), runs: [{ s: 1, e: 3, size: 17 }] })!).toBe(false);
  });

  it("checkPdfInvariants reports runs the sanitizer would remove, and passes good ones", () => {
    const p = createPdfProject("x", { path: "C:\a.pdf", size: 1, mtimeMs: 1, pages: 1 });
    const id = p.pdf!.pages[0]!.id;
    const withMark = (a: Record<string, unknown>) => ({ ...p, pdf: { ...p.pdf!, annots: { [id]: [a as unknown as PdfAnnot] } } });
    expect(checkPdfInvariants(withMark({ ...mark(), runs: [R2, R1] }))).toContain("mark t1: invalid runs");
    expect(checkPdfInvariants(withMark({ ...mark(), runs: [R1, R2] }))).toEqual([]);
  });
});

/* ---------------- 0.9.6 ---------------- */

/** One signature stroke: base64 of Float32LE [0.5, 0.5, 1]. */
const STROKE = (() => {
  const b = new Uint8Array(new Float32Array([0.5, 0.5, 1]).buffer);
  return btoa(String.fromCharCode(...b));
})();
const MEDIA = new Set(["m1"]);
/** One mark of every kind that takes an optional opacity, with values that
 *  differ from anything a sanitizer could fill in. */
const optKinds = (): [string, Record<string, unknown>][] => [
  ["text", mark()],
  ["line", { id: "s1", t: "line", c: "#112233", w: 3, a: [1, 2], b: [30, 40] }],
  ["arrow", { id: "s2", t: "arrow", c: "#112233", w: 4, a: [5, 6], b: [70, 80] }],
  ["rect", { id: "s3", t: "rect", c: "#112233", w: 5, a: [9, 8], b: [60, 50] }],
  ["ellipse", { id: "s4", t: "ellipse", c: "#112233", w: 6, a: [2, 3], b: [90, 70] }],
  ["signature", { id: "g1", t: "signature", x: 3, y: 4, w: 50, h: 20, c: "#000080", strokes: [STROKE] }],
  ["picture", { id: "i1", t: "image", x: 7, y: 8, w: 40, h: 30, media: "m1" }],
];
const cleanM = (raw: Record<string, unknown>): PdfAnnot | null => sanitizePdfAnnot(raw, MEDIA);
/** A PDF project (one 1-page source) whose first page holds `list`, as is. */
function withMarks(list: Record<string, unknown>[]): ProjectFile {
  const p = createPdfProject("x", { path: "C:\\a.pdf", size: 1, mtimeMs: 1, pages: 1 });
  const id = p.pdf!.pages[0]!.id;
  return { ...p, pdf: { ...p.pdf!, annots: { [id]: list as unknown as PdfAnnot[] } } };
}

describe("an optional mark opacity on load (0.9.6)", () => {
  it.each(optKinds())("%s: o 0.5 is kept, o -3 becomes 0", (_kind, m) => {
    expect(cleanM({ ...m, o: 0.5 })).toStrictEqual({ ...m, o: 0.5 });
    expect(cleanM({ ...m, o: -3 })).toStrictEqual({ ...m, o: 0 });
  });

  it.each(optKinds())("%s: o 1, 7, a string, NaN or null is left out and the mark KEPT", (_kind, m) => {
    for (const bad of [1, 7, "0.5", Number.NaN, null]) {
      const out = cleanM({ ...m, o: bad });
      expect(out).toStrictEqual(m);
      expect("o" in out!).toBe(false);
    }
  });

  it.each(optKinds())("%s without o comes back with exactly its keys", (_kind, m) => {
    expect(cleanM(m)).toStrictEqual(m);
  });

  it("never keeps o on whiteout or a page picture", () => {
    const w = { id: "w1", t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" };
    expect(cleanM({ ...w, o: 0.5 })).toStrictEqual(w);
    const bg = { id: "i1", t: "image", x: 0, y: 0, w: 40, h: 30, media: "m1", bg: true };
    expect(cleanM({ ...bg, o: 0.5 })).toStrictEqual(bg);
  });

  it("ink with a bad o is still dropped; ink and highlight keep a required o", () => {
    const ink = { id: "k1", t: "ink", kind: "pen", c: "#000000", w: 2, o: 0.7, p: STROKE };
    expect(cleanM(ink)).toStrictEqual(ink);
    expect(cleanM({ ...ink, o: "0.7" })).toBeNull();
    expect(cleanM({ ...ink, o: Number.NaN })).toBeNull();
  });

  it("checkPdfInvariants reports an o loading would drop, and passes a kept one", () => {
    const rect = optKinds()[3]![1];
    const w = { id: "w1", t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" };
    expect(checkPdfInvariants(withMarks([{ ...rect, o: 1 }]))).toContain("mark s3: invalid o");
    expect(checkPdfInvariants(withMarks([{ ...w, o: 0.5 }]))).toContain("mark w1: invalid o");
    expect(checkPdfInvariants(withMarks([{ ...mark(), o: 2 }]))).toContain("mark t1: invalid o");
    expect(checkPdfInvariants(withMarks([{ ...rect, o: 0.5 }]))).toEqual([]);
    expect(checkPdfInvariants(withMarks([{ ...mark(), o: 0.25 }]))).toEqual([]);
  });
});

describe("a shape's look on load (0.9.6)", () => {
  const rect = { id: "s3", t: "rect", c: "#112233", w: 5, a: [9, 8], b: [60, 50] };

  it("keeps a valid fill, dash, rounded corners and opacity", () => {
    const look = { f: "#00ff00", d: true, r: 0.2, o: 0.5 };
    expect(cleanM({ ...rect, ...look })).toStrictEqual({ ...rect, ...look });
  });

  it("drops bad look values one by one and keeps the shape", () => {
    expect(cleanM({ ...rect, f: "red", d: "yes", r: -1, o: 2 })).toStrictEqual(rect);
    expect(cleanM({ ...rect, f: "#00ff00", d: 1 })).toStrictEqual({ ...rect, f: "#00ff00" });
    const line = { ...rect, id: "s1", t: "line" };
    expect(cleanM({ ...line, f: "#00ff00", r: 0.2, d: true })).toStrictEqual({ ...line, d: true });
    const ell = { ...rect, id: "s4", t: "ellipse" };
    expect(cleanM({ ...ell, f: "#ABCDEF", r: 0.2 })).toStrictEqual({ ...ell, f: "#abcdef" });
  });

  it("checkPdfInvariants names a look key loading would drop or change", () => {
    expect(checkPdfInvariants(withMarks([{ ...rect, f: "red" }]))).toContain("mark s3: invalid f");
    expect(checkPdfInvariants(withMarks([{ ...rect, r: 0.9 }]))).toContain("mark s3: invalid r");
    expect(checkPdfInvariants(withMarks([{ ...rect, f: "#00ff00", d: true, r: 0.15, o: 0.5 }]))).toEqual([]);
  });
});

describe("cut-outs on load (0.9.6)", () => {
  const src: PdfSource = { id: "s1", path: "C:\\a.pdf", size: 9, mtimeMs: 8, pages: 3 };
  const sources = new Map([[src.id, src]]);
  const piece = { id: "c1", t: "cutout", x: 300, y: 40, w: 120, h: 60, src: "s1", page: 2, cut: [10, 20, 120, 60], r: 90 };
  const fill = { id: "f1", t: "cutfill", x: 10, y: 20, w: 120, h: 60, of: "c1", c: "#f0e0d0" };
  const cleanC = (raw: Record<string, unknown>) => sanitizePdfAnnot(raw, MEDIA, undefined, sources);
  /** A raw pdf block: pages P1 and P2 of src. */
  const meta = (annots: Record<string, unknown>) =>
    sanitizePdfMeta({
      sources: [src],
      pages: [
        { id: "P1", src: "s1", page: 0, rotate: 0 },
        { id: "P2", src: "s1", page: 1, rotate: 0 },
      ],
      annots,
    }, [] as MediaRef[]);

  it("a valid cut-out (turned) and its fill come back exactly", () => {
    expect(cleanC(piece)).toStrictEqual(piece);
    expect(cleanC(fill)).toStrictEqual(fill);
    const m = meta({ P1: [fill], P2: [piece] });
    expect(m.annots.P1).toStrictEqual([fill]);
    expect(m.annots.P2).toStrictEqual([piece]);
  });

  it.each([
    ["an unknown source", { src: "s9" }],
    ["no source id", { src: 7 }],
    ["a page the source does not have", { page: 3 }],
    ["a page that is not a whole number", { page: 1.5 }],
    ["a cut of width 0", { cut: [10, 20, 0, 60] }],
    ["a cut under the floor", { cut: [10, 20, 1e-300, 60] }],
    ["a cut with a NaN", { cut: [10, Number.NaN, 120, 60] }],
    ["a cut of 3 entries", { cut: [10, 20, 120] }],
    ["a box of width 0", { w: 0 }],
  ])("a cut-out with %s is dropped", (_why, bad) => {
    expect(cleanC({ ...piece, ...bad })).toBeNull();
  });

  it("the cut floor itself is accepted", () => {
    expect(cleanC({ ...piece, cut: [10, 20, PDF_CUT_MIN_SIDE, PDF_CUT_MIN_SIDE] })).not.toBeNull();
  });

  it("without the sources, a cut-out cannot be vouched for", () => {
    expect(sanitizePdfAnnot(piece, MEDIA)).toBeNull();
  });

  it("a turn that is not a quarter turn is left out; a fill's bad colour too (the fill kept)", () => {
    const { r: _r, ...upright } = piece;
    expect(cleanC({ ...piece, r: 45 })).toStrictEqual(upright);
    const { c: _c, ...none } = fill;
    expect(cleanC({ ...fill, c: "nope" })).toStrictEqual(none);
    expect(cleanC({ ...fill, c: "#ABC" })).toStrictEqual({ ...fill, c: "#aabbcc" });
    expect(cleanC({ ...fill, of: "__proto__" })).toBeNull();
  });

  it("a fill whose cut-out is gone or never was is dropped; an emptied page loses its key", () => {
    const w = { id: "w1", t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" };
    // the piece is dropped (bad source), so its fill goes too
    const m = meta({ P1: [fill], P2: [{ ...piece, src: "s9" }, w] });
    expect("P1" in m.annots).toBe(false);
    expect(m.annots.P2).toStrictEqual([w]);
    // a fill naming a mark that is not a cut-out
    const n = meta({ P1: [{ ...fill, of: "w1" }, w] });
    expect(n.annots.P1).toStrictEqual([w]);
    // a fill with no piece anywhere
    const o = meta({ P2: [{ ...fill, of: "zz" }] });
    expect(Object.keys(o.annots)).toEqual([]);
  });

  it("checkPdfInvariants reports a fill of an unknown cut-out and passes a whole cut", () => {
    const p = createPdfProject("x", { path: "C:\\a.pdf", size: 1, mtimeMs: 1, pages: 3 }, { id: (() => { let n = 0; return () => ["s1", "P1", "P2", "P3", "proj", "trk"][n++]!; })() });
    const at = (annots: Record<string, unknown[]>) => ({ ...p, pdf: { ...p.pdf!, annots: annots as unknown as Record<string, PdfAnnot[]> } });
    expect(checkPdfInvariants(at({ P1: [fill] }))).toContain("mark f1: fill of unknown cut-out c1");
    expect(checkPdfInvariants(at({ P1: [fill], P2: [piece] }))).toEqual([]);
    expect(checkPdfInvariants(at({ P1: [{ ...fill, c: "#F0E0D0" }], P2: [piece] }))).toContain("mark f1: invalid c");
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, r: 45 }] }))).toContain("mark c1: invalid r");
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, page: 3 }] }))).toContain("mark c1: invalid");
  });
});

/* ---------------- 0.9.7 ---------------- */

/** Standard padded base64 of `n` outline points [u, v] (Uint16LE pairs), the
 *  values spread so no two points coincide. */
function outlineP(n: number): string {
  const v = new Uint16Array(2 * n);
  for (let i = 0; i < n; i++) {
    v[2 * i] = (i * 7919) % 65536;
    v[2 * i + 1] = (i * 104729 + 13) % 65536;
  }
  const b = new Uint8Array(v.buffer);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s);
}

describe("a 0.9.6 PDF project loads to exactly the graph it always did (0.9.7)", () => {
  // every kind a 0.9.6 file can hold, on two pages of a source that is not at
  // page 0, a turned piece, a fill with a colour, nothing with a `shape` key
  const raw = () => ({
    sources: [{ id: "s1", path: "D:/docs/a.pdf", size: 9123, mtimeMs: 81, pages: 3 }],
    pages: [
      { id: "P1", src: "s1", page: 1, rotate: 0 },
      { id: "P2", src: "s1", page: 2, rotate: 90 },
      { id: "P3", src: null, page: 0, rotate: 0, w: 595, h: 842 },
    ],
    annots: {
      P1: [
        { id: "f1", t: "cutfill", x: 12, y: 21, w: 130, h: 64, of: "c1", c: "#f0e0d0" },
        { id: "f2", t: "cutfill", x: 200, y: 300, w: 40, h: 90, of: "c2" },
        { id: "w1", t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" },
        { id: "k1", t: "ink", kind: "pen", c: "#000000", w: 2, o: 0.7, p: STROKE },
        { ...mark(), runs: [{ s: 1, e: 3, c: "#aa0000" }], o: 0.5 },
        { id: "s3", t: "rect", c: "#112233", w: 5, a: [9, 8], b: [60, 50], f: "#00ff00", d: true, r: 0.2 },
      ],
      P2: [
        { id: "c1", t: "cutout", x: 300, y: 40, w: 64, h: 130, src: "s1", page: 1, cut: [12, 21, 130, 64], r: 90 },
        { id: "h1", t: "highlight", c: "#ffee00", o: 0.4, rects: [[1, 2, 30, 4]] },
        { id: "i1", t: "image", x: 7, y: 8, w: 40, h: 30, media: "m1", o: 0.25 },
      ],
      P3: [{ id: "c2", t: "cutout", x: 50, y: 60, w: 80, h: 180, src: "s1", page: 1, cut: [200, 300, 40, 90] }],
    },
    forms: { s1: { "12R": "typed" } },
    export: { flattenMarks: true, flattenForms: false },
  });
  const media = [{ id: "m1", kind: "image" }] as unknown as MediaRef[];

  it("every mark comes back deep-equal, with no shape key, in the same JSON", () => {
    const want = raw();
    const out = sanitizePdfMeta(raw(), media);
    expect({ ...out.annots }).toStrictEqual(want.annots);
    for (const list of Object.values(out.annots)) for (const a of list) expect("shape" in a).toBe(false);
    // the file written back is the same text as 0.9.6 wrote (captured on 0.9.6)
    expect(JSON.stringify(out)).toBe(SAVED_096);
  });
});

describe("a cut's outline on load (0.9.7)", () => {
  const src: PdfSource = { id: "s1", path: "C:\\a.pdf", size: 9, mtimeMs: 8, pages: 3 };
  const sources = new Map([[src.id, src]]);
  // a cut that is not square, from a page that is not 0, turned, moved away
  const piece = { id: "c1", t: "cutout", x: 300, y: 40, w: 64, h: 130, src: "s1", page: 2, cut: [10, 20, 130, 64], r: 90 };
  const fill = { id: "f1", t: "cutfill", x: 10, y: 20, w: 130, h: 64, of: "c1", c: "#f0e0d0" };
  const cleanC = (raw: Record<string, unknown>, budget?: number) => sanitizePdfAnnot(raw, MEDIA, undefined, sources, budget);
  const POLY: CutShape = { k: "polygon", p: outlineP(20) };
  const LASSO_MAX: CutShape = { k: "lasso", p: outlineP(CUT_SHAPE_MAX_POINTS) };
  const meta = (annots: Record<string, unknown>) =>
    sanitizePdfMeta({
      sources: [src],
      pages: [
        { id: "P1", src: "s1", page: 0, rotate: 0 },
        { id: "P2", src: "s1", page: 1, rotate: 0 },
      ],
      annots,
    }, [] as MediaRef[]);
  const shapeOf = (a: PdfAnnot | null | undefined): CutShape | undefined => (a as { shape?: CutShape } | null | undefined)?.shape;

  it("keeps a cut-out's and its fill's outline through loading", () => {
    expect(LASSO_MAX.p.length).toBe(CUT_SHAPE_MAX_CHARS);
    for (const shape of [{ k: "ellipse" } as CutShape, POLY, LASSO_MAX]) {
      const p = cleanC({ ...piece, shape });
      const f = cleanC({ ...fill, shape });
      expect(p).toStrictEqual({ ...piece, shape });
      expect(f).toStrictEqual({ ...fill, shape });
      expect(sameCutShape(shapeOf(p), shape)).toBe(true);
      expect(sameCutShape(shapeOf(f), shape)).toBe(true);
      // a fresh object, never the file's own
      expect(shapeOf(p)).not.toBe(shape);
      const m = meta({ P1: [{ ...fill, shape }], P2: [{ ...piece, shape }] });
      expect(shapeOf(m.annots.P1![0])).toStrictEqual(shape);
      expect(shapeOf(m.annots.P2![0])).toStrictEqual(shape);
    }
  });

  it("an outline's unknown keys are not copied", () => {
    expect(shapeOf(cleanC({ ...piece, shape: { k: "ellipse", p: POLY.p, evil: 1 } }))).toStrictEqual({ k: "ellipse" });
    expect(shapeOf(cleanC({ ...fill, shape: { ...POLY, evil: 1 } }))).toStrictEqual(POLY);
  });

  it.each([
    ["a bad alphabet", { k: "lasso", p: "ab!d" + outlineP(20).slice(4) }],
    ["two points", { k: "polygon", p: outlineP(2) }],
    ["one point too many", { k: "lasso", p: outlineP(CUT_SHAPE_MAX_POINTS + 1) }],
    ["a 10 MB p", { k: "lasso", p: "A".repeat(10_000_000) }],
    ["a p that is not a whole number of points", { k: "polygon", p: btoa("abcdefghijklmn") }],
    ["no p", { k: "lasso" }],
    ["a p that is a number", { k: "polygon", p: 12 }],
    ["k rect (never stored)", { k: "rect" }],
    ["an unknown kind", { k: "star", p: outlineP(20) }],
    ["a string", "ellipse"],
    ["an array", [POLY]],
    ["null", null],
  ])("a bad outline (%s) leaves the cut as its rectangle, never drops it", (_why, shape) => {
    const p = cleanC({ ...piece, shape });
    const f = cleanC({ ...fill, shape });
    expect(p).toStrictEqual(piece);
    expect(f).toStrictEqual(fill);
    expect("shape" in p!).toBe(false);
    expect("shape" in f!).toBe(false);
    const m = meta({ P1: [{ ...fill, shape }], P2: [{ ...piece, shape }] });
    expect(m.annots.P1).toStrictEqual([fill]);
    expect(m.annots.P2).toStrictEqual([{ ...piece }]);
  });

  it("a mark's own budget: an outline over what is left becomes the rectangle; an ellipse costs nothing", () => {
    const shape = { k: "lasso", p: outlineP(300) };
    expect(shapeOf(cleanC({ ...piece, shape }, 300))).toStrictEqual(shape);
    expect(shapeOf(cleanC({ ...piece, shape }, 299))).toBeUndefined();
    expect(shapeOf(cleanC({ ...fill, shape }, 299))).toBeUndefined();
    expect(shapeOf(cleanC({ ...piece, shape: { k: "ellipse" } }, 0))).toStrictEqual({ k: "ellipse" });
  });

  it("outlines past CUT_SHAPE_TOTAL_POINTS, in document order, become rectangles", () => {
    // 101 cuts of 1000-point lassos on piece AND fill: 2000 points a cut, so
    // the first 100 spend the whole 200,000; 60 cuts on P1 and 41 on P2
    expect(CUT_SHAPE_TOTAL_POINTS).toBe(100 * 2 * CUT_SHAPE_MAX_POINTS);
    const cut = (i: number) => [
      { ...piece, id: `c${i}`, shape: LASSO_MAX },
      { ...fill, id: `f${i}`, of: `c${i}`, shape: LASSO_MAX },
    ];
    const P1 = Array.from({ length: 60 }, (_, i) => cut(i)).flat();
    const P2 = [...Array.from({ length: 41 }, (_, i) => cut(60 + i)).flat(), { ...piece, id: "e1", shape: { k: "ellipse" } }];
    const m = meta({ P1, P2 });
    const all = [...m.annots.P1!, ...m.annots.P2!];
    // every mark kept
    expect(all.map((a) => a.id)).toEqual([...P1, ...P2].map((a) => a.id));
    const shaped = all.filter((a) => shapeOf(a)?.k === "lasso").map((a) => a.id);
    expect(shaped).toHaveLength(200);
    expect(shaped.includes("c99") && shaped.includes("f99")).toBe(true);
    // the 101st cut is the last on P2: its piece and its fill are rectangles
    const last = m.annots.P2!.slice(-3, -1);
    expect(last.map((a) => a.id)).toEqual(["c100", "f100"]);
    expect(last).toStrictEqual([
      { ...piece, id: "c100" },
      { ...fill, id: "f100", of: "c100" },
    ]);
    // an ellipse holds no points: kept with the budget spent
    expect(shapeOf(m.annots.P2!.at(-1))).toStrictEqual({ k: "ellipse" });
  });

  it("a cut-out or fill dropped for another reason spends none of the budget", () => {
    // 100 good cuts after one piece that names an unknown source: all keep
    // their outlines, because the dropped piece counted nothing
    const bad = { ...piece, id: "cx", src: "s9", shape: LASSO_MAX };
    const P1 = [bad, ...Array.from({ length: 100 }, (_, i) => [
      { ...piece, id: `c${i}`, shape: LASSO_MAX },
      { ...fill, id: `f${i}`, of: `c${i}`, shape: LASSO_MAX },
    ]).flat()];
    const m = meta({ P1 });
    expect(m.annots.P1).toHaveLength(200);
    expect(m.annots.P1!.every((a) => shapeOf(a)?.k === "lasso")).toBe(true);
  });

  it("checkPdfInvariants passes a kept outline and reports one loading changes", () => {
    const p = createPdfProject("x", { path: "C:\\a.pdf", size: 1, mtimeMs: 1, pages: 3 }, { id: (() => { let n = 0; return () => ["s1", "P1", "P2", "P3", "proj", "trk"][n++]!; })() });
    const at = (annots: Record<string, unknown[]>) => ({ ...p, pdf: { ...p.pdf!, annots: annots as unknown as Record<string, PdfAnnot[]> } });
    // kept outlines pass (the cleaner returns fresh objects: compared by value)
    expect(checkPdfInvariants(at({ P1: [{ ...fill, shape: POLY }], P2: [{ ...piece, shape: POLY }] }))).toEqual([]);
    expect(checkPdfInvariants(at({ P1: [{ ...fill, shape: { k: "ellipse" } }], P2: [{ ...piece, shape: { k: "ellipse" } }] }))).toEqual([]);
    // an absent outline is a rectangle, as is an explicit undefined
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, shape: undefined }] }))).toEqual([]);
    // outlines loading would remove or change
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, shape: { k: "polygon", p: outlineP(2) } }] }))).toContain("mark c1: invalid shape");
    expect(checkPdfInvariants(at({ P1: [{ ...fill, shape: { k: "rect" } }], P2: [piece] }))).toContain("mark f1: invalid shape");
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, shape: { k: "lasso", p: "!!!!" } }] }))).toContain("mark c1: invalid shape");
    // the existing checks still run beside it
    expect(checkPdfInvariants(at({ P1: [{ ...fill, c: "#F0E0D0", shape: POLY }], P2: [{ ...piece, shape: POLY }] }))).toEqual(["mark f1: invalid c"]);
    expect(checkPdfInvariants(at({ P1: [fill], P2: [{ ...piece, r: 45, shape: { k: "star" } }] }))).toContain("mark c1: invalid r, shape");
  });
});

/** What 0.9.6's sanitizer made of the project above, as JSON. */
const SAVED_096 =
  '{"sources":[{"id":"s1","path":"D:/docs/a.pdf","size":9123,"mtimeMs":81,"pages":3}],"pages":[{"id":"P1","src":"s1","page":1,"rotate":0},{"id":"P2","src":"s1","page":2,"rotate":90},{"id":"P3","src":null,"page":0,"rotate":0,"w":595,"h":842}],"annots":{"P1":[{"id":"f1","t":"cutfill","x":12,"y":21,"w":130,"h":64,"of":"c1","c":"#f0e0d0"},{"id":"f2","t":"cutfill","x":200,"y":300,"w":40,"h":90,"of":"c2"},{"id":"w1","t":"whiteout","x":1,"y":2,"w":3,"h":4,"c":"#ffffff"},{"id":"k1","t":"ink","kind":"pen","c":"#000000","w":2,"o":0.7,"p":"AAAAPwAAAD8AAIA/"},{"id":"t1","t":"text","x":11,"y":22,"w":133,"h":44,"text":"Hello","font":"Georgia","size":17,"c":"#123456","bold":true,"italic":false,"align":"center","runs":[{"s":1,"e":3,"c":"#aa0000"}],"o":0.5},{"id":"s3","t":"rect","c":"#112233","w":5,"a":[9,8],"b":[60,50],"f":"#00ff00","d":true,"r":0.2}],"P2":[{"id":"c1","t":"cutout","x":300,"y":40,"w":64,"h":130,"src":"s1","page":1,"cut":[12,21,130,64],"r":90},{"id":"h1","t":"highlight","c":"#ffee00","o":0.4,"rects":[[1,2,30,4]]},{"id":"i1","t":"image","x":7,"y":8,"w":40,"h":30,"media":"m1","o":0.25}],"P3":[{"id":"c2","t":"cutout","x":50,"y":60,"w":80,"h":180,"src":"s1","page":1,"cut":[200,300,40,90]}]},"forms":{"s1":{"12R":"typed"}},"export":{"flattenMarks":true,"flattenForms":false}}';

describe("the Elements shelf of a PDF project on load (0.9.7)", () => {
  // two sources: s1 (3 pages) shown by two pages, s2 (2 pages) shown by none
  const S1 = { id: "s1", path: "D:/docs/a.pdf", size: 9123, mtimeMs: 81, pages: 3 };
  const S2 = { id: "s2", path: "D:/docs/b.pdf", size: 77, mtimeMs: 5, pages: 2 };
  /** A PDF project with fixed ids and clock, a turned page, a shaped piece
   *  and its fill: every value differs from what a sanitizer could fill in. */
  function base(): ProjectFile {
    let n = 0;
    const p = createPdfProject("Shelf", { path: S1.path, size: S1.size, mtimeMs: S1.mtimeMs, pages: 3 }, {
      now: new Date(Date.UTC(2026, 11, 3, 9, 30)),
      id: () => `id${++n}`,
    });
    return {
      ...p,
      pdf: {
        sources: [S1, S2],
        pages: [
          { id: "P1", src: "s1", page: 1, rotate: 90 },
          { id: "P2", src: "s1", page: 2, rotate: 0 },
        ],
        annots: {
          P1: [{ id: "f1", t: "cutfill", x: 12, y: 21, w: 130, h: 64, of: "c1", c: "#f0e0d0", shape: { k: "ellipse" } }],
          P2: [{ id: "c1", t: "cutout", x: 300, y: 40, w: 64, h: 130, src: "s1", page: 1, cut: [12, 21, 130, 64], r: 90, shape: { k: "ellipse" } }],
        },
        forms: {},
      },
    } as ProjectFile;
  }
  /** A clean element: a cut that is not square, from page 2 (not 0) of s1,
   *  turned 90, with a polygon outline. */
  const el = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "e1",
    t: "pdf",
    src: "s1",
    page: 2,
    cut: [12.5, 40, 130, 64],
    shape: { k: "polygon", p: outlineP(7) },
    rot: 90,
    ...over,
  });
  /** `base()` with `elements` as a file would hand it over, loaded. */
  const load = (elements: unknown, p: ProjectFile = base()): ProjectFile =>
    sanitizeProject(JSON.parse(JSON.stringify({ ...p, elements })) as ProjectFile);
  const idsOf = (p: ProjectFile): string[] | undefined => p.elements?.map((e) => e.id);

  it("a project without elements is returned without an elements key", () => {
    const out = sanitizeProject(JSON.parse(JSON.stringify(base())) as ProjectFile);
    expect("elements" in out).toBe(false);
    // the graph loading has always made of this file (captured before the
    // shelf existed): nothing added, nothing moved
    expect(JSON.stringify(out)).toBe(SHELFLESS);
    expect(checkPdfInvariants(out)).toEqual([]);
  });

  it("keeps a clean element as fresh data, oldest first, every key it may hold", () => {
    const raw = [el(), el({ id: "e2", src: "s2", page: 1, cut: [1, 2, 3, 4], shape: { k: "ellipse" } }), el({ id: "e3", shape: undefined, rot: undefined })];
    const out = load(raw);
    expect(out.elements).toStrictEqual(JSON.parse(JSON.stringify(raw)));
    expect(checkPdfInvariants(out)).toEqual([]);
  });

  it.each([
    ["a photo entry", el({ t: "photo" })],
    ["an unknown source", el({ src: "s9" })],
    ["a source id that is not one", el({ src: "s 1" })],
    ["a page past the source", el({ src: "s2", page: 2 })],
    ["a page that is not a whole number", el({ page: 1.5 })],
    ["a cut of width 0", el({ cut: [12.5, 40, 0, 64] })],
    ["a cut of 3 entries", el({ cut: [12.5, 40, 130] })],
    ["a cut with a string", el({ cut: [12.5, "40", 130, 64] })],
    ["a bad id", el({ id: "e 1" })],
    ["a reserved id", el({ id: "__proto__" })],
    ["no id", el({ id: undefined })],
    ["a non-record", "e1"],
    ["null", null],
    ["an array", [el()]],
  ])("elements: drops %s, keeps the others", (_why, bad) => {
    const good = el({ id: "ok" });
    const out = load([good, bad]);
    expect(idsOf(out)).toEqual(["ok"]);
    // only bad entries: the key goes
    expect("elements" in load([bad])).toBe(false);
  });

  it("elements: a list that is not an array, or empty, leaves no key", () => {
    for (const raw of [{ 0: el() }, "x", 7, null, []]) expect("elements" in load(raw)).toBe(false);
  });

  it("elements: of two equal ids the newer is kept", () => {
    const out = load([el({ page: 0 }), el({ id: "e2" }), el({ page: 1 })]);
    expect(idsOf(out)).toEqual(["e2", "e1"]);
    expect(out.elements![1]).toMatchObject({ id: "e1", page: 1 });
  });

  it("elements: keeps the newest 100 of 100,000 entries, and reads only those 100", () => {
    const many = Array.from({ length: 100_000 }, (_, i) => el({ id: `e${i}`, shape: undefined }));
    const out = load(many);
    expect(out.elements).toHaveLength(ELEMENTS_MAX);
    expect(out.elements![0]!.id).toBe("e99900");
    expect(out.elements![99]!.id).toBe("e99999");
    // 99,900 good entries then 100 nulls: only the last 100 are read
    const tailBad = [...many.slice(0, 99_900), ...Array.from({ length: 100 }, () => null)];
    expect("elements" in load(tailBad)).toBe(false);
    // the same with sanitizePdfElements itself
    expect(sanitizePdfElements(tailBad, new Map([[S1.id, S1]]), Infinity)).toBeUndefined();
  });

  it("elements: a shape past the budget becomes a rectangle element, pieces keep theirs, the oldest element loses its outline first", () => {
    // 100 pieces and their 100 fills, each a 999-point lasso: 199,800 points,
    // 200 left for the shelf
    const lasso = { k: "lasso", p: outlineP(999) };
    const pieces = Array.from({ length: 100 }, (_, i) => ({
      id: `c${i}`, t: "cutout", x: 300, y: 40, w: 64, h: 130, src: "s1", page: 1, cut: [12, 21, 130, 64], shape: lasso,
    }));
    const fills = Array.from({ length: 100 }, (_, i) => ({ id: `f${i}`, t: "cutfill", x: 12, y: 21, w: 130, h: 64, of: `c${i}`, shape: lasso }));
    const p = base();
    const full = { ...p, pdf: { ...p.pdf!, annots: { P1: fills, P2: pieces } } } as unknown as ProjectFile;
    // three 80-point elements, oldest first: the newest two fit (160), the oldest not
    const shaped = (id: string) => el({ id, shape: { k: "lasso", p: outlineP(80) } });
    const out = load([shaped("old"), shaped("mid"), shaped("new"), el({ id: "oval", shape: { k: "ellipse" } })], full);
    for (const list of Object.values(out.pdf!.annots)) {
      for (const a of list) expect(sameCutShape((a as { shape?: CutShape }).shape, lasso as CutShape)).toBe(true);
    }
    expect(idsOf(out)).toEqual(["old", "mid", "new", "oval"]);
    expect("shape" in out.elements![0]!).toBe(false);
    expect((out.elements![1] as { shape?: CutShape }).shape).toStrictEqual({ k: "lasso", p: outlineP(80) });
    expect((out.elements![2] as { shape?: CutShape }).shape).toStrictEqual({ k: "lasso", p: outlineP(80) });
    // an ellipse costs nothing and is kept whatever is left
    expect((out.elements![3] as { shape?: CutShape }).shape).toStrictEqual({ k: "ellipse" });
    // the element turned rectangle is otherwise the same element
    expect(out.elements![0]).toMatchObject({ id: "old", src: "s1", page: 2, cut: [12.5, 40, 130, 64], rot: 90 });
  });

  it("elements: an element survives a source no page uses", () => {
    const out = load([el({ id: "lonely", src: "s2", page: 1 })]);
    expect(idsOf(out)).toEqual(["lonely"]);
    expect(out.pdf!.sources.map((s) => s.id)).toEqual(["s1", "s2"]);
  });

  it("elements: a rot of 45 is left out", () => {
    for (const rot of [45, 0, 360, "90", -90]) {
      const out = load([el({ rot })]);
      expect(idsOf(out)).toEqual(["e1"]);
      expect("rot" in out.elements![0]!).toBe(false);
    }
    expect(load([el({ rot: 270 })]).elements![0]!).toMatchObject({ rot: 270 });
  });

  it("elements: a bad outline leaves the element as its rectangle; unknown keys are not copied", () => {
    const out = load([el({ shape: { k: "star", p: outlineP(7) }, evil: 1, media: "m1" })]);
    expect(out.elements).toStrictEqual([{ id: "e1", t: "pdf", src: "s1", page: 2, cut: [12.5, 40, 130, 64], rot: 90 }]);
  });

  it("checkPdfInvariants accepts a clean elements list and names an invalid entry", () => {
    const p = sanitizeProject(JSON.parse(JSON.stringify(base())) as ProjectFile);
    const withEls = (elements: unknown) => ({ ...p, elements }) as ProjectFile;
    expect(checkPdfInvariants(withEls([el(), el({ id: "e2", rot: undefined, shape: { k: "ellipse" } })]))).toEqual([]);
    // an outline is compared by value: an equal fresh copy passes
    expect(checkPdfInvariants(withEls([el({ shape: { k: "polygon", p: outlineP(7) } })]))).toEqual([]);
    expect(checkPdfInvariants(withEls([el(), el({ id: "e2", page: 3 })]))).toEqual(["element e2: invalid"]);
    expect(checkPdfInvariants(withEls([el({ rot: 45 })]))).toEqual(["element e1: invalid"]);
    expect(checkPdfInvariants(withEls([el({ shape: { k: "polygon", p: outlineP(2) } })]))).toEqual(["element e1: invalid"]);
    expect(checkPdfInvariants(withEls([el({ extra: true })]))).toEqual(["element e1: invalid"]);
    expect(checkPdfInvariants(withEls([el(), el()]))).toEqual(["element e1: duplicate id"]);
    expect(checkPdfInvariants(withEls([]))).toEqual([`elements: not a list of 1 to ${ELEMENTS_MAX}`]);
    expect(checkPdfInvariants(withEls(Array.from({ length: ELEMENTS_MAX + 1 }, (_, i) => el({ id: `e${i}` }))))).toEqual([
      `elements: not a list of 1 to ${ELEMENTS_MAX}`,
    ]);
  });
});

/** What loading made of the shelf test's `base()` project before the shelf
 *  existed, as JSON. */
const SHELFLESS =
  '{"schema":4,"kind":"pdf","app":"taroting","id":"id5","name":"Shelf","createdAt":"2026-12-03T09:30:00.000Z","modifiedAt":"2026-12-03T09:30:00.000Z","media":[],"timeline":{"fps":{"num":30,"den":1},"width":1920,"height":1080,"tracks":[{"id":"id6","kind":"video","name":"Video","muted":false,"clips":[]}]},"export":{"format":"mp4","vcodec":"h264","resolution":"original","fps":"original","videoBitrate":"auto","audioBitrate":"auto","useHardware":true},"pdf":{"sources":[{"id":"s1","path":"D:/docs/a.pdf","size":9123,"mtimeMs":81,"pages":3},{"id":"s2","path":"D:/docs/b.pdf","size":77,"mtimeMs":5,"pages":2}],"pages":[{"id":"P1","src":"s1","page":1,"rotate":90},{"id":"P2","src":"s1","page":2,"rotate":0}],"annots":{"P1":[{"id":"f1","t":"cutfill","x":12,"y":21,"w":130,"h":64,"of":"c1","c":"#f0e0d0","shape":{"k":"ellipse"}}],"P2":[{"id":"c1","t":"cutout","x":300,"y":40,"w":64,"h":130,"src":"s1","page":1,"cut":[12,21,130,64],"r":90,"shape":{"k":"ellipse"}}]},"forms":{}}}';
