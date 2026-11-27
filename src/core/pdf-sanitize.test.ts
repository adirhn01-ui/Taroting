// A PDF text mark's optional `fontId` (0.9.4 font library) through load-time
// sanitation: kept when well-shaped, removed alone when not, never invented;
// the rule on the legacy `font` is unchanged.

import { describe, expect, it } from "vitest";
import { createPdfProject } from "./pdf-project";
import { PDF_CUT_MIN_SIDE, checkPdfInvariants, sanitizePdfAnnot, sanitizePdfMeta } from "./pdf-sanitize";
import type { MediaRef, PdfAnnot, PdfSource, ProjectFile } from "./types";
import { PDF_TEXT_MAX_RUNS } from "./types";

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
