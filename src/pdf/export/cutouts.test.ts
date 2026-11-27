// The pure parts of the cut-out export: which source pages the output reads,
// which of them come from a second extraction, and the ops of one piece and
// one fill.

import { describe, expect, it } from "vitest";
import type { PdfAnnot, PdfCutFill, PdfCutout, PdfMeta, PdfPage } from "../../core/types";
import { cutReferences, cutSourcesUsed, fillOps, pieceOps, referencePages } from "./cutouts";
import { turnCm } from "./marks";
import { planExtract } from "./plan";

const page = (id: string, src: string | null, n: number): PdfPage => ({ id, src, page: n, rotate: 0 });

const piece = (over: Partial<PdfCutout> = {}): PdfCutout => ({
  id: "c1",
  t: "cutout",
  x: 20,
  y: 420,
  w: 300,
  h: 100,
  src: "A",
  page: 0,
  cut: [100, 150, 200, 100],
  ...over,
});

const meta = (pages: PdfPage[], annots: Record<string, PdfAnnot[]>): PdfMeta =>
  ({ sources: [], pages, annots, forms: {} }) as unknown as PdfMeta;

describe("cutSourcesUsed / cutReferences", () => {
  const pages = [page("p1", "A", 0), page("p2", "A", 1), page("p3", "B", 0)];
  const annots: Record<string, PdfAnnot[]> = {
    // two pieces of A/2 (counted once), one of B/4 (no output page shows it)
    p1: [piece({ id: "a", src: "A", page: 2 }), piece({ id: "b", src: "A", page: 2 }), piece({ id: "c", src: "B", page: 4 })],
    // a piece of A/1, a page the output shows
    p2: [piece({ id: "d", src: "A", page: 1 })],
    // a piece on page 3 only: outside the range below
    p3: [piece({ id: "e", src: "B", page: 9 })],
  };

  it("counts only cut-outs on OUTPUT pages, each source page once, first use first", () => {
    const plan = planExtract(pages, [1, 2]);
    expect(cutSourcesUsed(meta(pages, annots), plan)).toEqual([
      { src: "A", page: 2 },
      { src: "B", page: 4 },
      { src: "A", page: 1 },
    ]);
  });

  it("a source page that is also an output page is not a reference", () => {
    const plan = planExtract(pages, [1, 2]);
    const used = cutSourcesUsed(meta(pages, annots), plan);
    expect(cutReferences(used, plan)).toEqual([
      { src: "A", page: 2 },
      { src: "B", page: 4 },
    ]);
  });

  it("a whole export of the same project reads B/9 too, and B/0 (shown) is never a reference", () => {
    const plan = planExtract(pages);
    const used = cutSourcesUsed(meta(pages, { p3: [piece({ src: "B", page: 0 }), piece({ id: "z", src: "B", page: 9 })] }), plan);
    expect(cutReferences(used, plan)).toEqual([{ src: "B", page: 9 }]);
  });

  it("a project without cut-outs uses nothing", () => {
    const plan = planExtract(pages);
    expect(cutSourcesUsed(meta(pages, { p1: [{ id: "w", t: "whiteout", x: 0, y: 0, w: 5, h: 5, c: "#ffffff" }] }), plan)).toEqual([]);
    expect(cutReferences([], plan)).toEqual([]);
  });

  it("reads only own page lists (an id like toString is not inherited)", () => {
    const ps = [page("toString", "A", 0)];
    expect(cutSourcesUsed(meta(ps, {}), planExtract(ps))).toEqual([]);
  });
});

describe("referencePages", () => {
  it("planExtract gives slot k to refs[k], across sources and out of page order", () => {
    const refs = [
      { src: "B", page: 4 },
      { src: "A", page: 2 },
      { src: "A", page: 0 },
      { src: "B", page: 1 },
    ];
    const pages = referencePages(refs);
    expect(pages.map((p) => p.id)).toEqual(["ref0", "ref1", "ref2", "ref3"]);
    const plan = planExtract(pages);
    expect(plan.slotOf).toEqual([0, 1, 2, 3]);
    // each entry's include k sits in the slot of the ref it came from
    for (const e of plan.entries) {
      e.includePages.forEach((n, k) => {
        expect(refs[e.pageIndices[k]!]).toEqual({ src: e.src, page: n });
      });
    }
  });
});

describe("pieceOps", () => {
  // a crop box 50,60..550,760 and a 200×100 cut squished 1.5×1
  const crop = { x: 50, y: 60, w: 500, h: 700 };

  it("at r 0 clips to the box, then scales and shifts the cut into it", () => {
    expect(pieceOps(piece(), crop, crop, "/TrtCut-1")).toBe("q 70 240 300 100 re W n 1.5 0 0 1 -155 -270 cm /TrtCut-1 Do Q");
  });

  it("at r 90 turns about the box centre, then maps the cut into the upright frame", () => {
    // a 100×300 box (the turned frame is 300×100) centred where line A's is
    const a = piece({ x: 120, y: 320, w: 100, h: 300, r: 90 });
    const ops = pieceOps(a, crop, crop, "/F");
    const X = 50 + 120;
    const Y = 60 + 700 - 320 - 300;
    expect(ops.startsWith(`q ${X} ${Y} 100 300 re W n ${turnCm(90, X + 50, Y + 150)}1.5 0 0 1 `)).toBe(true);
    expect(ops).toContain(turnCm(90, X + 50, Y + 150));
    expect(ops).not.toBe(pieceOps({ ...a, r: undefined }, crop, crop, "/F"));
  });

  it("prints a scale num() would round with 6 decimals, and a shift that places the content exactly", () => {
    // fW / cut.w = 1.23456…
    const a = piece({ x: 0, y: 0, w: 246.912, h: 100, cut: [400, 0, 200, 100] });
    const geom = { x: 0, y: 0, w: 612, h: 792 };
    const ops = pieceOps(a, geom, geom, "/F");
    const m = /re W n (\S+) 0 0 (\S+) (\S+) (\S+) cm/.exec(ops)!;
    const [sx, , tx] = [Number(m[1]), Number(m[2]), Number(m[3])];
    expect(m[1]).toBe("1.23456");
    // the cut's left edge (source x 400) lands on the frame's left edge (0)
    expect(Math.abs(sx * 400 + tx - 0)).toBeLessThan(1e-3);
  });

  it("draws nothing for a non-finite number", () => {
    expect(pieceOps(piece({ w: Number.NaN }), crop, crop, "/F")).toBe("");
    expect(pieceOps(piece({ cut: [0, 0, 0, 10] }), crop, crop, "/F")).toBe("");
  });
});

describe("fillOps", () => {
  const fill = (c?: string): PdfCutFill => ({ id: "f", t: "cutfill", x: 100, y: 150, w: 200, h: 100, of: "c1", ...(c ? { c } : {}) });

  it("without a colour is empty (the original shows)", () => {
    expect(fillOps(fill(), { x: 0, y: 0, w: 612, h: 792 })).toBe("");
  });

  it("is one filled rect in the page's user space", () => {
    expect(fillOps(fill("#ff8000"), { x: 50, y: 60, w: 500, h: 700 })).toBe("q 1 0.502 0 rg 150 510 200 100 re f Q");
  });
});
