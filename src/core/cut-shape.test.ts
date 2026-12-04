// The stored form of a Cut out outline: what every project reader keeps and
// what it turns back into a plain box. Never decodes, so these tests build the
// strings by hand.

import { describe, expect, expectTypeOf, it } from "vitest";
import {
  CUT_SHAPE_KINDS,
  CUT_SHAPE_MAX_CHARS,
  CUT_SHAPE_MAX_POINTS,
  CUT_SHAPE_MIN_POINTS,
  CUT_SHAPE_TOTAL_POINTS,
  cleanCutShape,
  cutShapePoints,
  isCutShapeKind,
  sameCutShape,
} from "./cut-shape";
import type { CutShape, CutShapeKind } from "./types";

/** A well-formed `p` of n points (4 bytes each), padded base64. */
function pOf(n: number, fill = 7): string {
  return btoa(String.fromCharCode(...new Uint8Array(n * 4).fill(fill)));
}

describe("cleanCutShape", () => {
  it("keeps an ellipse and drops its extra keys", () => {
    const raw = { k: "ellipse", p: pOf(5), extra: 1 };
    const out = cleanCutShape(raw);
    expect(out).toEqual({ k: "ellipse" });
    expect(Object.keys(out!)).toEqual(["k"]);
    expect(out).not.toBe(raw);
  });

  it("keeps a well-formed polygon and lasso as fresh objects", () => {
    for (const k of ["polygon", "lasso"] as const) {
      // 3, 4 and 5 points: no padding, "==" and "=" in turn.
      for (const n of [3, 4, 5, CUT_SHAPE_MAX_POINTS]) {
        const raw = { k, p: pOf(n), junk: "x" };
        const out = cleanCutShape(raw);
        expect(out).toEqual({ k, p: raw.p });
        expect(out).not.toBe(raw);
        expect(Object.keys(out!)).toEqual(["k", "p"]);
      }
    }
    expect(pOf(3).endsWith("=")).toBe(false);
    expect(pOf(4).endsWith("==")).toBe(true);
    expect(pOf(5).endsWith("=") && !pOf(5).endsWith("==")).toBe(true);
  });

  it("drops an unknown kind, a non-object, a non-string p, an empty p", () => {
    for (const raw of [
      undefined,
      null,
      "ellipse",
      7,
      true,
      [],
      [{ k: "ellipse" }],
      { k: "rect" },
      { k: "Lasso", p: pOf(3) },
      { k: "star", p: pOf(3) },
      { p: pOf(3) },
      { k: "polygon" },
      { k: "polygon", p: 12 },
      { k: "lasso", p: ["AAAA"] },
      { k: "lasso", p: "" },
    ]) {
      expect(cleanCutShape(raw)).toBeUndefined();
    }
  });

  it("drops p longer than CUT_SHAPE_MAX_CHARS without reading it", () => {
    const huge = "A".repeat(10 * 1024 * 1024);
    const t = performance.now();
    expect(cleanCutShape({ k: "lasso", p: huge })).toBeUndefined();
    expect(performance.now() - t).toBeLessThan(50);
    // A string that would pass every other check, one block too long.
    expect(cleanCutShape({ k: "lasso", p: "AAAA".repeat(CUT_SHAPE_MAX_CHARS / 4 + 1) })).toBeUndefined();
  });

  it("drops p with a bad alphabet, a bad length, a byte count not a multiple of 4", () => {
    const good = pOf(3);
    expect(cleanCutShape({ k: "polygon", p: good })).toBeDefined();
    for (const p of [
      good.slice(0, -1), // length not a multiple of 4
      `${good}A`,
      `${good.slice(0, 4)}*${good.slice(5)}`, // outside the alphabet
      `${good.slice(0, 4)}-${good.slice(5)}`, // url-safe base64 is not ours
      `${good.slice(0, 4)}=${good.slice(5)}`, // padding in the middle
      `${good.slice(0, -4)}A===`, // three padding characters
      " ".repeat(16),
      btoa(String.fromCharCode(...new Uint8Array(13))), // 13 bytes
      btoa(String.fromCharCode(...new Uint8Array(14))), // 14 bytes
      btoa(String.fromCharCode(...new Uint8Array(15))), // 15 bytes
    ]) {
      expect(cleanCutShape({ k: "polygon", p })).toBeUndefined();
      expect(cleanCutShape({ k: "lasso", p })).toBeUndefined();
    }
  });

  it("drops fewer than 3 or more than 1000 points", () => {
    expect(CUT_SHAPE_MIN_POINTS).toBe(3);
    expect(CUT_SHAPE_MAX_POINTS).toBe(1000);
    expect(pOf(CUT_SHAPE_MAX_POINTS)).toHaveLength(CUT_SHAPE_MAX_CHARS);
    for (const n of [1, 2]) expect(cleanCutShape({ k: "lasso", p: pOf(n) })).toBeUndefined();
    expect(cleanCutShape({ k: "lasso", p: pOf(3) })).toBeDefined();
    expect(cleanCutShape({ k: "lasso", p: pOf(1000) })).toBeDefined();
    expect(cleanCutShape({ k: "lasso", p: pOf(1001) })).toBeUndefined();
  });

  it("honours the budget: an outline larger than what is left is dropped", () => {
    expect(CUT_SHAPE_TOTAL_POINTS).toBe(200_000);
    const p = pOf(40);
    expect(cleanCutShape({ k: "lasso", p }, 40)).toEqual({ k: "lasso", p });
    expect(cleanCutShape({ k: "lasso", p }, 39)).toBeUndefined();
    expect(cleanCutShape({ k: "lasso", p }, 0)).toBeUndefined();
    expect(cleanCutShape({ k: "lasso", p }, -5)).toBeUndefined();
    // A large budget never lifts the per-outline cap.
    expect(cleanCutShape({ k: "lasso", p: pOf(1001) }, 1e9)).toBeUndefined();
    // An ellipse holds no points: kept whatever is left.
    expect(cleanCutShape({ k: "ellipse" }, 0)).toEqual({ k: "ellipse" });
  });
});

describe("cutShapePoints", () => {
  it("cutShapePoints counts from the length (ellipse 0, undefined 0)", () => {
    expect(cutShapePoints(undefined)).toBe(0);
    expect(cutShapePoints({ k: "ellipse" })).toBe(0);
    for (const n of [3, 4, 5, 6, 999, 1000]) {
      expect(cutShapePoints({ k: "polygon", p: pOf(n) })).toBe(n);
      expect(cutShapePoints({ k: "lasso", p: pOf(n) })).toBe(n);
    }
  });
});

describe("sameCutShape", () => {
  it("sameCutShape: undefined equals undefined; same kind and p; not across kinds", () => {
    const p = pOf(4);
    expect(sameCutShape(undefined, undefined)).toBe(true);
    expect(sameCutShape({ k: "ellipse" }, { k: "ellipse" })).toBe(true);
    expect(sameCutShape({ k: "lasso", p }, { k: "lasso", p: `${p}` })).toBe(true);
    expect(sameCutShape({ k: "lasso", p }, { k: "lasso", p: pOf(4, 8) })).toBe(false);
    expect(sameCutShape({ k: "lasso", p }, { k: "polygon", p })).toBe(false);
    expect(sameCutShape({ k: "ellipse" }, { k: "lasso", p })).toBe(false);
    expect(sameCutShape(undefined, { k: "ellipse" })).toBe(false);
    expect(sameCutShape({ k: "polygon", p }, undefined)).toBe(false);
    // What the PDF validator relies on: a cleaned copy is the same outline.
    const raw: CutShape = { k: "polygon", p };
    expect(sameCutShape(cleanCutShape(raw), raw)).toBe(true);
  });
});

describe("CUT_SHAPE_KINDS", () => {
  it("CUT_SHAPE_KINDS matches the CutShapeKind union (compile-time Record)", () => {
    // Fails to compile when the union gains or loses a kind this list misses.
    const all: Record<CutShapeKind, true> = { rect: true, ellipse: true, lasso: true, polygon: true };
    expect([...CUT_SHAPE_KINDS].sort()).toEqual(Object.keys(all).sort());
    expect(CUT_SHAPE_KINDS).toEqual(["rect", "ellipse", "lasso", "polygon"]);
    expectTypeOf(CUT_SHAPE_KINDS).toEqualTypeOf<readonly CutShapeKind[]>();
    for (const k of CUT_SHAPE_KINDS) expect(isCutShapeKind(k)).toBe(true);
    for (const v of ["Rect", "star", "", 0, null, undefined, {}]) expect(isCutShapeKind(v)).toBe(false);
  });
});
