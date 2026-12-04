// The pure parts of the cut-out export: which source pages the output reads,
// which of them come from a second extraction, and the ops of one piece and
// one fill, with and without an outline (0.9.7).

import { describe, expect, it } from "vitest";
import { CUT_FILL_RULE, encodeOutline, outlineCommands } from "../../core/cut-outline";
import type { CutShape, PdfAnnot, PdfCutFill, PdfCutout, PdfMeta, PdfPage } from "../../core/types";
import { cutReferences, cutSourcesUsed, fillOps, outlineOps, pieceOps, referencePages } from "./cutouts";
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

/* ---------------- outlines (0.9.7) ---------------- */

/** A triangle whose corners encode exactly (0.2 and 0.6 are whole steps of
 *  1/65535), so the printed numbers can be pinned. */
const TRIANGLE: CutShape = { k: "polygon", p: encodeOutline([0, 0, 1, 0.2, 0.6, 1], 3) };
const ELLIPSE: CutShape = { k: "ellipse" };

describe("a cut without an outline writes what 0.9.6 wrote", () => {
  // Captured from the 0.9.6 code before outlines existed: a page whose crop
  // box is not at 0,0, a source with another crop box, a cut that is not
  // square and squished unevenly, every turn.
  const dest = { x: -12.5, y: 7.25, w: 595.3, h: 841.9 };
  const src = { x: 50, y: 60, w: 500, h: 700 };
  const odd = (r?: 90 | 180 | 270): PdfCutout => piece({ x: 33.3, y: 211.7, w: 180.25, h: 97.5, r, cut: [12.1, 40.7, 210.3, 77.9] });
  const PINNED = [
    "q 20.8 539.95 180.25 97.5 re W n 0.857109 0 0 1.251605 -32.426 -262.829 cm /TrtCut-7 Do Q",
    "q 20.8 539.95 180.25 97.5 re W n 0 1 -1 0 699.625 477.775 cm 0.463623 0 0 2.313864 33.384 -985.537 cm /TrtCut-7 Do Q",
    "q 20.8 539.95 180.25 97.5 re W n -1 0 0 -1 221.85 1177.4 cm 0.857109 0 0 1.251605 -32.426 -262.829 cm /TrtCut-7 Do Q",
    "q 20.8 539.95 180.25 97.5 re W n 0 -1 1 0 -477.775 699.625 cm 0.463623 0 0 2.313864 33.384 -985.537 cm /TrtCut-7 Do Q",
  ];

  it("pieceOps and fillOps of a rectangle are byte-identical to 0.9.6", () => {
    expect([undefined, 90, 180, 270].map((r) => pieceOps(odd(r as 90 | undefined), dest, src, "/TrtCut-7"))).toEqual(PINNED);
    const f: PdfCutFill = { id: "f", t: "cutfill", x: 12.345, y: 98.7654, w: 77.1, h: 33.33, of: "c1", c: "#3a7bd5" };
    expect(fillOps(f, dest)).toBe("q 0.227 0.482 0.835 rg -0.155 717.055 77.1 33.33 re f Q");
  });

  it("an outline that is not one Taroting draws is left out: the box, as 0.9.6", () => {
    for (const bad of [null, "ellipse", 5, { k: "star" }, { k: "lasso" }, { k: "polygon", p: 7 }, { k: "rect" }]) {
      const a = { ...odd(), shape: bad } as unknown as PdfCutout;
      expect(pieceOps(a, dest, src, "/TrtCut-7")).toBe(PINNED[0]);
      const f = { id: "f", t: "cutfill", x: 12.345, y: 98.7654, w: 77.1, h: 33.33, of: "c1", c: "#3a7bd5", shape: bad } as unknown as PdfCutFill;
      expect(fillOps(f, dest)).toBe("q 0.227 0.482 0.835 rg -0.155 717.055 77.1 33.33 re f Q");
    }
  });
});

describe("a shaped piece and fill", () => {
  const crop = { x: 50, y: 60, w: 500, h: 700 };

  it("the cut fill rule is nonzero: W n and f", () => {
    // if this ever changes, the operators below must become W* n and f*
    expect(CUT_FILL_RULE).toBe("nonzero");
  });

  it("a shaped piece is clipped to its outline after the turn, in its upright frame", () => {
    // frame 70,240 300×100 (PDF y up); the ellipse's quarter arcs, κ handles
    expect(pieceOps(piece({ shape: ELLIPSE }), crop, crop, "/TrtCut-1")).toBe(
      "q 70 240 300 100 re W n " +
        "370 290 m 370 262.386 302.843 240 220 240 c 137.157 240 70 262.386 70 290 c " +
        "70 317.614 137.157 340 220 340 c 302.843 340 370 317.614 370 290 c h W n " +
        "1.5 0 0 1 -155 -270 cm /TrtCut-1 Do Q",
    );
  });

  it("a turned polygon piece maps v down to y up in its frame", () => {
    // a 100×300 box turned 90: its upright frame is the 300×100 one of the
    // test above; (u, v) = (0, 0) is the frame's TOP left, so y = 240 + 100
    const a = piece({ x: 120, y: 320, w: 100, h: 300, r: 90, shape: TRIANGLE });
    expect(pieceOps(a, crop, crop, "/F")).toBe(
      "q 170 140 100 300 re W n 0 1 -1 0 510 70 cm 70 340 m 370 320 l 250 240 l h W n 1.5 0 0 1 -155 -270 cm /F Do Q",
    );
    // squished: the outline stretches with the frame, the content with it
    const wide = pieceOps({ ...a, w: 100, h: 600, y: 170 }, crop, crop, "/F");
    expect(wide).toContain(" 0 1 -1 0 ");
    expect(wide).toContain("-80 340 m 520 320 l 280 240 l h W n 3 0 0 1 ");
  });

  it("the outline sits between the turn and the scale, so the turn moves it and the scale does not", () => {
    for (const r of [90, 180, 270] as const) {
      const ops = pieceOps(piece({ x: 120, y: 320, w: 100, h: 300, r, shape: TRIANGLE }), crop, crop, "/F");
      const turnAt = ops.indexOf(" cm ");
      const outlineAt = ops.indexOf(" m ");
      const scaleAt = ops.indexOf(" cm ", turnAt + 1);
      expect(turnAt).toBeGreaterThan(0);
      expect(outlineAt).toBeGreaterThan(turnAt);
      expect(scaleAt).toBeGreaterThan(outlineAt);
      expect(ops.slice(outlineAt, scaleAt)).toContain(" h W n ");
    }
  });

  it("a shaped fill is its outline filled with f", () => {
    const fill: PdfCutFill = { id: "f", t: "cutfill", x: 100, y: 150, w: 200, h: 100, of: "c1", c: "#ff8000", shape: TRIANGLE };
    expect(fillOps(fill, crop)).toBe("q 1 0.502 0 rg 150 610 m 350 590 l 270 510 l h f Q");
    // a None fill draws nothing, outline or not
    expect(fillOps({ ...fill, c: undefined }, crop)).toBe("");
    const e = fillOps({ ...fill, shape: ELLIPSE }, crop);
    expect(e.startsWith("q 1 0.502 0 rg 350 560 m ")).toBe(true);
    expect(e.endsWith(" c h f Q")).toBe(true);
    expect(e).not.toContain(" re ");
  });

  it("a lasso is one curve per point, closed", () => {
    const lasso: CutShape = { k: "lasso", p: encodeOutline([0, 0, 1, 0.2, 0.8, 1, 0.2, 0.6], 4) };
    const ops = outlineOps(lasso, 10, 20, 300, 100);
    expect(ops.startsWith("10 120 m ")).toBe(true);
    expect(ops.split(" ").filter((t) => t === "c")).toHaveLength(4);
    expect(ops.endsWith(" h")).toBe(true);
    // the same commands the screen draws
    const cmds = outlineCommands(lasso);
    expect(ops.split(" ").filter((t) => /^[mlch]$/.test(t))).toHaveLength(1 + 4 + 1);
    expect(cmds.length).toBe(3 + 7 * 4 + 1);
  });

  it("outlineOps prints num() numbers and no -0", () => {
    // a box whose numbers land on tiny negatives and long fractions
    const ops = outlineOps(ELLIPSE, -100, -0.0004, 200, 0.0003);
    const tokens = ops.split(" ");
    const numbers = tokens.filter((t) => !/^[mlch]$/.test(t));
    expect(numbers.length).toBe(2 + 4 * 6);
    for (const t of numbers) {
      expect(t).toMatch(/^-?\d+(\.\d{1,3})?$/);
      expect(t).not.toBe("-0");
    }
    const third = outlineOps(TRIANGLE, 1 / 3, 2 / 3, 10 / 3, 1);
    expect(third).toBe("0.333 1.667 m 3.667 1.467 l 2.333 0.667 l h");
  });
});
