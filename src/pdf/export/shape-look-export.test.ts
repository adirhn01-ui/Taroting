// Shape options (0.9.6) in the exported PDF: a fill, a dashed outline and
// rounded corners on a shape mark's appearance and annotation dictionary. A
// shape without any of them must export exactly as 0.9.5 did (the pins at the
// top were taken from the 0.9.5 code). Opacity is the transparency-group
// wrapper's (opacity-export.test.ts), never written into these operators.

import { describe, expect, it } from "vitest";
import type { PdfAnnot } from "../../core/types";
import { hexRgb } from "./marks";
import { appear } from "./testkit";

type Shape = Extract<PdfAnnot, { t: "line" | "arrow" | "rect" | "ellipse" }>;
const shape = (over: Partial<Shape> & { t: Shape["t"] }): Shape =>
  ({ id: "s1", c: "#008800", w: 2, a: [100, 100], b: [200, 150], ...over }) as Shape;

// The test page is 612 x 792 (testkit `appear`): page (x, y) is user (x, 792 - y).
const STROKE = "0 0.533 0 RG 2 w 1 J 1 j ";
const ARROW_HEAD = "192.936 95.756 m 200 92 l 192.936 88.244 l";
const ELLIPSE =
  "200 667 m 200 680.807 177.614 692 150 692 c 122.386 692 100 680.807 100 667 c 100 653.193 122.386 642 150 642 c 177.614 642 200 653.193 200 667 c h";
const GREEN = hexRgb("#008800");
const RED = hexRgb("#ff0000");

const annotOf = (out: { annot: unknown } | null): Record<string, unknown> => out!.annot as Record<string, unknown>;

/** The operators of a content stream, in order ("100 642 m" → "m"). */
const operators = (ops: string): string[] => ops.split(/\s+/).filter((t) => /^[a-zA-Z]+$/.test(t));

describe("shapes without look fields export exactly as 0.9.5", () => {
  it("a plain rect", async () => {
    const out = await appear(shape({ t: "rect" }));
    expect(out!.ops).toBe(`${STROKE}100 642 100 50 re S`);
    expect(out!.rect).toEqual([99, 641, 201, 693]);
    expect(out!.resources).toEqual({});
    expect(out!.annot).toEqual({ Subtype: "Square", C: GREEN, BS: { W: 2 }, RD: [1, 1, 1, 1] });
  });
  it("a plain arrow", async () => {
    const out = await appear(shape({ t: "arrow", a: [50, 700], b: [200, 700] }));
    expect(out!.ops).toBe(`${STROKE}50 92 m 200 92 l ${ARROW_HEAD} S`);
    expect(out!.annot).toEqual({ Subtype: "Line", L: [50, 92, 200, 92], LE: ["None", "OpenArrow"], C: GREEN, BS: { W: 2 } });
  });
  it("a plain ellipse and a plain line", async () => {
    const e = await appear(shape({ t: "ellipse" }));
    expect(e!.ops).toBe(`${STROKE}${ELLIPSE} S`);
    expect(e!.annot).toEqual({ Subtype: "Circle", C: GREEN, BS: { W: 2 }, RD: [1, 1, 1, 1] });
    const l = await appear(shape({ t: "line" }));
    expect(l!.ops).toBe(`${STROKE}100 692 m 200 642 l S`);
  });
  it("an opacity alone changes nothing here (the group wrapper carries it)", async () => {
    const out = await appear(shape({ t: "rect", o: 0.5 }));
    expect(out!.ops).toBe(`${STROKE}100 642 100 50 re S`);
    expect(out!.resources).toEqual({});
  });
});

describe("fill", () => {
  it("a filled rect is `re B` with the fill colour, and IC on the annotation", async () => {
    const out = await appear(shape({ t: "rect", f: "#ff0000" }));
    expect(out!.ops).toBe(`${STROKE}1 0 0 rg 100 642 100 50 re B`);
    expect(out!.annot).toEqual({ Subtype: "Square", C: GREEN, IC: RED, BS: { W: 2 }, RD: [1, 1, 1, 1] });
  });
  it("a filled ellipse ends in B", async () => {
    const out = await appear(shape({ t: "ellipse", f: "#ff0000" }));
    expect(out!.ops).toBe(`${STROKE}1 0 0 rg ${ELLIPSE} B`);
    expect(annotOf(out)["IC"]).toEqual(RED);
  });
  it("a fill on a line, or a malformed one, never reaches the file", async () => {
    const l = await appear(shape({ t: "line", f: "#ff0000" } as never));
    expect(l!.ops).toBe(`${STROKE}100 692 m 200 642 l S`);
    expect(annotOf(l)).not.toHaveProperty("IC");
    const bad = await appear(shape({ t: "rect", f: "red" }));
    expect(bad!.ops).toBe(`${STROKE}100 642 100 50 re S`);
    expect(annotOf(bad)).not.toHaveProperty("IC");
  });
});

describe("dashed", () => {
  const DASHED_BS = { W: 2, S: "D", D: [4, 6] };
  it("a dashed line: [4 6] 0 d (2w, 3w) and a dashed border style", async () => {
    const out = await appear(shape({ t: "line", d: true }));
    expect(out!.ops).toBe(`${STROKE}[4 6] 0 d 100 692 m 200 642 l S`);
    expect(annotOf(out)["BS"]).toEqual(DASHED_BS);
  });
  it("a dashed arrow's wings follow `[] 0 d`, solid", async () => {
    const out = await appear(shape({ t: "arrow", a: [50, 700], b: [200, 700], d: true }));
    expect(out!.ops).toBe(`${STROKE}[4 6] 0 d 50 92 m 200 92 l S [] 0 d ${ARROW_HEAD} S`);
    expect(annotOf(out)["BS"]).toEqual(DASHED_BS);
  });
  it("a dashed square rect is a path from the drag's first corner, not `re`", async () => {
    const out = await appear(shape({ t: "rect", d: true }));
    expect(out!.ops).toBe(`${STROKE}[4 6] 0 d 100 692 m 200 692 l 200 642 l 100 642 l h S`);
    expect(annotOf(out)["BS"]).toEqual(DASHED_BS);
  });
  it("drawn from bottom-right to top-left: no `re`, and its first `m` is where a is", async () => {
    const out = await appear(shape({ t: "rect", a: [200, 150], b: [100, 100], d: true }));
    expect(operators(out!.ops)).not.toContain("re");
    // a = (200, 150) on the page is (200, 642) in user space
    expect(out!.ops).toMatch(/\] 0 d 200 642 m /);
  });
  it("a dashed ellipse runs as the screen's does: from the right-most point, down the page first", async () => {
    // the screen's SVG <ellipse> starts at (cx + rx, cy) and runs toward +y on
    // the page (down); user space flips y, so the first curve ends at the
    // bottom point, user (150, 642), not the top one
    const out = await appear(shape({ t: "ellipse", d: true }));
    expect(out!.ops).toBe(
      `${STROKE}[4 6] 0 d 200 667 m 200 653.193 177.614 642 150 642 c 122.386 642 100 653.193 100 667 c ` +
        `100 680.807 122.386 692 150 692 c 177.614 692 200 680.807 200 667 c h S`,
    );
    // the same points as the solid one, only the order differs
    expect(out!.ops).not.toContain(ELLIPSE);
  });
  it("a dashed, filled ellipse keeps the screen's order too", async () => {
    const out = await appear(shape({ t: "ellipse", d: true, f: "#ff0000" }));
    expect(out!.ops.startsWith(`${STROKE}[4 6] 0 d 1 0 0 rg 200 667 m 200 653.193 177.614 642 150 642 c `)).toBe(true);
    expect(out!.ops.endsWith(" h B")).toBe(true);
  });
  it("only `true` turns an ellipse: anything else is the solid order", async () => {
    const out = await appear(shape({ t: "ellipse", d: "yes" } as never));
    expect(out!.ops).toBe(`${STROKE}${ELLIPSE} S`);
  });
  it("only `true` dashes", async () => {
    const out = await appear(shape({ t: "line", d: "yes" } as never));
    expect(out!.ops).toBe(`${STROKE}100 692 m 200 642 l S`);
    expect(annotOf(out)["BS"]).toEqual({ W: 2 });
  });
});

describe("rounded corners", () => {
  it("a rounded rect has 4 Bézier corners and no `re`, from the top edge's middle", async () => {
    // r 0.15 of the shorter side (50) = 7.5 pt
    const out = await appear(shape({ t: "rect", r: 0.15 }));
    const ops = operators(out!.ops);
    expect(ops.filter((o) => o === "c")).toHaveLength(4);
    expect(ops).not.toContain("re");
    expect(ops.filter((o) => o === "l")).toHaveLength(4);
    // the top edge on the page (y 100) is user y 692; its middle x 150
    expect(out!.ops.startsWith(`${STROKE}150 692 m 192.5 692 l `)).toBe(true);
    // first corner: tangent to tangent, control points KAPPA along each side
    expect(out!.ops).toContain("192.5 692 l 196.642 692 200 688.642 200 684.5 c 200 649.5 l");
    expect(out!.ops.endsWith(" h S")).toBe(true);
  });
  it("the same points whichever corner the drag began at", async () => {
    const one = await appear(shape({ t: "rect", r: 0.15 }));
    const other = await appear(shape({ t: "rect", a: [200, 150], b: [100, 100], r: 0.15 }));
    expect(other!.ops).toBe(one!.ops);
  });
  it("filled, dashed and rounded together", async () => {
    const out = await appear(shape({ t: "rect", r: 0.15, d: true, f: "#ff0000" }));
    expect(out!.ops.startsWith(`${STROKE}[4 6] 0 d 1 0 0 rg 150 692 m `)).toBe(true);
    expect(out!.ops.endsWith(" h B")).toBe(true);
    expect(out!.annot).toEqual({ Subtype: "Square", C: GREEN, IC: RED, BS: { W: 2, S: "D", D: [4, 6] }, RD: [1, 1, 1, 1] });
  });
  it("a radius on an ellipse or a flat rect draws no corners", async () => {
    const e = await appear(shape({ t: "ellipse", r: 0.15 } as never));
    expect(e!.ops).toBe(`${STROKE}${ELLIPSE} S`);
    const flat = await appear(shape({ t: "rect", a: [100, 100], b: [200, 100], r: 0.15 }));
    expect(flat!.ops).toBe(`${STROKE}100 692 100 0 re S`);
  });
});
