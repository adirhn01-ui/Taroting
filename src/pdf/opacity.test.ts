// Which PDF marks take an opacity (0.9.6) and what it reads as: one rule for
// the marks panel, the page view and the export.

import { describe, expect, it } from "vitest";
import type { PdfAnnot } from "../core/types";
import { hasOpacity, markOpacity, opacityField } from "./opacity";

const marks: Record<string, PdfAnnot> = {
  ink: { id: "a", t: "ink", kind: "pen", c: "#000000", w: 2, o: 1, p: "" },
  highlight: { id: "b", t: "highlight", c: "#ffff00", o: 0.4, rects: [[0, 0, 1, 1]] },
  text: { id: "c", t: "text", x: 0, y: 0, w: 1, h: 1, text: "", font: "Arial", size: 12, c: "#000000", bold: false, italic: false, align: "left" },
  line: { id: "d", t: "line", c: "#000000", w: 1, a: [0, 0], b: [1, 1] },
  arrow: { id: "e", t: "arrow", c: "#000000", w: 1, a: [0, 0], b: [1, 1] },
  rect: { id: "f", t: "rect", c: "#000000", w: 1, a: [0, 0], b: [1, 1] },
  ellipse: { id: "g", t: "ellipse", c: "#000000", w: 1, a: [0, 0], b: [1, 1] },
  image: { id: "h", t: "image", x: 0, y: 0, w: 1, h: 1, media: "m" },
  signature: { id: "i", t: "signature", x: 0, y: 0, w: 1, h: 1, c: "#000000", strokes: [] },
};

describe("hasOpacity", () => {
  it("is true for the nine kinds that take one", () => {
    for (const [kind, a] of Object.entries(marks)) expect([kind, hasOpacity(a)]).toEqual([kind, true]);
  });

  it("is false for whiteout, a page picture and the cut-out kinds; true for a plain picture", () => {
    expect(hasOpacity({ id: "w", t: "whiteout", x: 0, y: 0, w: 1, h: 1, c: "#ffffff" })).toBe(false);
    expect(hasOpacity({ ...marks.image!, bg: true } as PdfAnnot)).toBe(false);
    expect(hasOpacity(marks.image!)).toBe(true);
    expect(hasOpacity({ id: "k", t: "cutout", x: 0, y: 0, w: 1, h: 1, src: "s", page: 0, cut: [0, 0, 1, 1] })).toBe(false);
    expect(hasOpacity({ id: "l", t: "cutfill", x: 0, y: 0, w: 1, h: 1, of: "k" })).toBe(false);
  });
});

describe("markOpacity", () => {
  const rect = (o: unknown) => ({ ...marks.rect!, o }) as PdfAnnot;

  it("reads absent as opaque, keeps a value in range and clamps one below 0", () => {
    expect(markOpacity(marks.rect!)).toBe(1);
    expect(markOpacity(rect(0.4))).toBe(0.4);
    expect(markOpacity(rect(-1))).toBe(0);
  });

  it("reads an unreadable value, and any value on a kind without one, as opaque", () => {
    expect(markOpacity(rect("0.5"))).toBe(1);
    expect(markOpacity(rect(Number.NaN))).toBe(1);
    expect(markOpacity({ id: "w", t: "whiteout", x: 0, y: 0, w: 1, h: 1, c: "#ffffff", o: 0.2 } as unknown as PdfAnnot)).toBe(1);
  });
});

describe("opacityField", () => {
  it("is empty when opaque or unreadable, the value below 1", () => {
    expect(opacityField(1)).toEqual({});
    expect(opacityField(0.5)).toEqual({ o: 0.5 });
    expect(opacityField(Number.NaN)).toEqual({});
    expect(opacityField(-2)).toEqual({ o: 0 });
  });
});
