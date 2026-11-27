// The 0.9.6 shape options (opacity, fill, dash, rounded corners): one cleaner
// for both editors and both sanitizers, and the small maths they share.

import { describe, expect, it } from "vitest";
import { ROUND_FRACTION, cleanShapeLook, cornerRadius, dashPattern, insideFilled, newShapeLook, optOpacity } from "./shape-look";

describe("optOpacity", () => {
  it("keeps a finite number below 1 (clamped at 0), nothing else", () => {
    expect(optOpacity(0.5)).toBe(0.5);
    expect(optOpacity(0)).toBe(0);
    expect(optOpacity(-2)).toBe(0);
    for (const bad of [1, 7, "0.5", Number.NaN, Infinity, null, undefined, {}]) expect(optOpacity(bad)).toBeUndefined();
  });
});

describe("cleanShapeLook", () => {
  it.each([
    ["o 1 is opaque: dropped", { o: 1 }, "rect", {}],
    ["o below 0 clamps to 0", { o: -2 }, "rect", { o: 0 }],
    ["a fill on a line is dropped", { f: "#00ff00" }, "line", {}],
    ["a fill on an arrow is dropped", { f: "#00ff00" }, "arrow", {}],
    ["a fill is stored lowercase", { f: "#ABCDEF" }, "ellipse", { f: "#abcdef" }],
    ["a short or named colour is not a fill", { f: "#abc" }, "rect", {}],
    ["red is not a fill", { f: "red" }, "rect", {}],
    ["d only when exactly true", { d: 1 }, "rect", {}],
    ["d true kept", { d: true }, "line", { d: true }],
    ["r above the max is capped", { r: 0.9 }, "rect", { r: 0.5 }],
    ["r on an ellipse is dropped", { r: 0.2 }, "ellipse", {}],
    ["r 0 is square: dropped", { r: 0 }, "rect", {}],
    ["r not finite is dropped", { r: Infinity }, "rect", {}],
  ])("%s", (_why, raw, t, want) => {
    expect(cleanShapeLook(raw as Record<string, unknown>, t)).toStrictEqual(want);
  });

  it("keeps a full valid look on a rect, and never throws on junk", () => {
    expect(cleanShapeLook({ o: 0.5, f: "#00ff00", d: true, r: 0.2 }, "rect")).toStrictEqual({ o: 0.5, f: "#00ff00", d: true, r: 0.2 });
    expect(cleanShapeLook({}, "rect")).toStrictEqual({});
  });
});

describe("newShapeLook", () => {
  it("leaves the defaults out and refuses what the kind cannot carry", () => {
    expect(newShapeLook("rect", { opacity: 1, fill: null, dashed: false, rounded: false })).toStrictEqual({});
    expect(newShapeLook("line", { opacity: 1, fill: "#ff0000", dashed: false, rounded: true })).toStrictEqual({});
    expect(newShapeLook("rect", { opacity: 0.25, fill: "#ff0000", dashed: true, rounded: true })).toStrictEqual({ o: 0.25, f: "#ff0000", d: true, r: ROUND_FRACTION });
  });
});

describe("cornerRadius and the dash", () => {
  it("a 100×40 rect at r 0.15 has a 6 radius; a square rect and an ellipse have none", () => {
    expect(cornerRadius({ t: "rect", a: [10, 10], b: [110, 50], r: 0.15 })).toBeCloseTo(6);
    expect(cornerRadius({ t: "rect", a: [10, 10], b: [110, 50] })).toBe(0);
    expect(cornerRadius({ t: "ellipse", a: [10, 10], b: [110, 50], r: 0.15 })).toBe(0);
    expect(dashPattern(3)).toEqual([6, 9]);
  });
});

describe("insideFilled", () => {
  const ell = { t: "ellipse", a: [0, 0] as [number, number], b: [100, 40] as [number, number], f: "#ff0000" };

  it("is true at a filled ellipse's centre, false just outside its rim and when unfilled", () => {
    expect(insideFilled(ell, 50, 20)).toBe(true);
    expect(insideFilled(ell, 101, 20)).toBe(false);
    expect(insideFilled(ell, 2, 2)).toBe(false);
    expect(insideFilled({ ...ell, f: undefined }, 50, 20)).toBe(false);
  });

  it("a filled rect holds its box; a line never", () => {
    expect(insideFilled({ t: "rect", a: [100, 40], b: [0, 0], f: "#ff0000" }, 1, 39)).toBe(true);
    expect(insideFilled({ t: "line", a: [0, 0], b: [100, 40], f: "#ff0000" }, 50, 20)).toBe(false);
  });
});
