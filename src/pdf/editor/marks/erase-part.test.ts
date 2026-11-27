import { describe, expect, it } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { encodePoints } from "../../../image/strokes";
import { cutPolyline, cutReach, spliceMark } from "./erase-part";

const f32 = (a: number[]): Float32Array => new Float32Array(a);
const triples = (p: Float32Array): number[][] => {
  const out: number[][] = [];
  for (let i = 0; i + 2 < p.length; i += 3) out.push([p[i]!, p[i + 1]!, p[i + 2]!]);
  return out;
};
const ink = (id: string, kind: "pen" | "pencil" | "marker" = "pen", w = 4): Extract<PdfAnnot, { t: "ink" }> => ({
  id,
  t: "ink",
  kind,
  c: "#000000",
  w,
  o: 1,
  p: encodePoints(f32([0, 0, 1, 10, 0, 1])),
});

describe("cutPolyline", () => {
  it("a tap on a horizontal line cuts it in two at the disk's edge, pressure interpolated", () => {
    // 3 points, the middle one at the rub; pressures differ along the line
    const pts = f32([0, 0, 0.2, 50, 0, 1, 100, 0, 0.6]);
    const parts = cutPolyline(pts, 50, 0, 50, 0, 2);
    expect(parts).toHaveLength(2);
    const [a, b] = parts.map(triples);
    expect(a![0]).toEqual([0, 0, expect.closeTo(0.2, 5)]);
    expect(a!.at(-1)![0]).toBeCloseTo(48, 3);
    // 48 of 50 along the first segment: 0.2 + 0.8 * 0.96
    expect(a!.at(-1)![2]).toBeCloseTo(0.968, 3);
    expect(b![0]![0]).toBeCloseTo(52, 3);
    // 2 of 50 along the second: 1 - 0.4 * 0.04
    expect(b![0]![2]).toBeCloseTo(0.984, 3);
    expect(b!.at(-1)).toEqual([100, 0, expect.closeTo(0.6, 5)]);
  });

  it("a segment whose ends are both outside is still cut where the sweep dips into it", () => {
    const parts = cutPolyline(f32([0, 0, 1, 100, 0, 1]), 50, -1, 50, 1, 2);
    expect(parts.map((p) => triples(p).map((q) => Math.round(q[0]! * 1000) / 1000))).toEqual([
      [0, 48],
      [52, 100],
    ]);
  });

  it("a sweep along the line removes the part it passed over", () => {
    const parts = cutPolyline(f32([0, 0, 1, 100, 0, 1]), 30, 0, 70, 0, 5);
    expect(parts.map((p) => triples(p).map((q) => Math.round(q[0]!)))).toEqual([
      [0, 25],
      [75, 100],
    ]);
  });

  it("a miss returns the very same array; a segment wholly inside goes", () => {
    const pts = f32([0, 0, 1, 100, 0, 1]);
    const miss = cutPolyline(pts, 50, 10, 60, 10, 2);
    expect(miss).toHaveLength(1);
    expect(miss[0]).toBe(pts);
    expect(cutPolyline(f32([10, 0, 1, 12, 0, 1]), 11, 0, 11, 0, 5)).toEqual([]);
    // the end inside: one piece, up to the disk
    const end = cutPolyline(f32([0, 0, 1, 100, 0, 1]), 100, 0, 100, 0, 10);
    expect(end.map((p) => triples(p).map((q) => Math.round(q[0]!)))).toEqual([[0, 90]]);
  });

  it("drops crumbs and keeps or drops a one-point mark whole", () => {
    // the piece left beyond the disk is 0.1 pt long: dropped
    expect(cutPolyline(f32([0, 0, 1, 10.1, 0, 1]), 5, 0, 5, 0, 5)).toEqual([]);
    const dot = f32([5, 5, 1]);
    expect(cutPolyline(dot, 5, 6, 5, 6, 2)).toEqual([]);
    const kept = cutPolyline(dot, 50, 50, 50, 50, 2);
    expect(kept[0]).toBe(dot);
  });
});

describe("cutReach and spliceMark", () => {
  it("adds the mark's widest half: w/2 for the pen and marker, 0.75 w for the pencil", () => {
    expect(cutReach(ink("a", "pen", 4), 3)).toBe(5);
    expect(cutReach(ink("a", "marker", 18), 3)).toBe(12);
    expect(cutReach(ink("a", "pencil", 4), 3)).toBe(6);
  });

  it("replaces a mark in place by its pieces, the others keep their order", () => {
    const list: PdfAnnot[] = [ink("a"), ink("b"), ink("c")];
    const out = spliceMark(list, "b", [ink("b"), ink("b2")]);
    expect(out.map((a) => a.id)).toEqual(["a", "b", "b2", "c"]);
    expect(out[0]).toBe(list[0]);
    expect(out[4 - 1]).toBe(list[2]);
    expect(spliceMark(list, "b", []).map((a) => a.id)).toEqual(["a", "c"]);
  });
});
