// The geometry of a Cut out outline: the stored form both ways, the thinning of
// a freehand line, the one command list every surface draws, and the inside
// test the hit tests use.

import { describe, expect, it } from "vitest";
import {
  CMD_CLOSE,
  CMD_CURVE,
  CMD_LINE,
  CMD_MOVE,
  CORNER_TURN,
  CUT_FILL_RULE,
  type OutlineSink,
  decodeOutline,
  enclosesEnough,
  encodeOutline,
  insideOutline,
  outlineBounds,
  outlineCommands,
  outlineFromBox,
  outlineFromPoints,
  outlineSvgD,
  thinClosed,
  traceOutline,
} from "./cut-outline";
import { CUT_SHAPE_MAX_POINTS, cleanCutShape } from "./cut-shape";
import type { CutShape } from "./types";

/** `p` straight from whole Uint16 pairs, so a test controls every bit. */
function pOf(pairs: readonly number[]): string {
  const b = new Uint8Array(pairs.length * 2);
  pairs.forEach((v, i) => {
    b[i * 2] = v & 0xff;
    b[i * 2 + 1] = v >> 8;
  });
  return btoa(String.fromCharCode(...b));
}

/** A shape from unit-square points (rounded to the grid by the encoder). */
function shapeOf(k: "lasso" | "polygon", uv: readonly number[]): CutShape & { p: string } {
  return { k, p: encodeOutline(uv, uv.length / 2) };
}

/** The commands split into [code, ...numbers] rows. */
function rows(c: Float64Array): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < c.length; ) {
    const k = c[i]!;
    const len = k === CMD_CURVE ? 6 : k === CMD_CLOSE ? 0 : 2;
    out.push(Array.from(c.subarray(i, i + 1 + len)));
    i += 1 + len;
  }
  return out;
}

/** Points along every curve of a command list, t in 0..1 by `steps`. */
function sampleCurves(c: Float64Array, steps = 16): { seg: number; x: number; y: number }[] {
  const out: { seg: number; x: number; y: number }[] = [];
  let px = 0;
  let py = 0;
  let seg = 0;
  for (const r of rows(c)) {
    if (r[0] === CMD_MOVE || r[0] === CMD_LINE) {
      px = r[1]!;
      py = r[2]!;
    } else if (r[0] === CMD_CURVE) {
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const m = 1 - t;
        const bx = m * m * m * px + 3 * m * m * t * r[1]! + 3 * m * t * t * r[3]! + t * t * t * r[5]!;
        const by = m * m * m * py + 3 * m * m * t * r[2]! + 3 * m * t * t * r[4]! + t * t * t * r[6]!;
        out.push({ seg, x: bx, y: by });
      }
      px = r[5]!;
      py = r[6]!;
      seg++;
    }
  }
  return out;
}

/** A sink that writes down every call. */
function recorder(): OutlineSink & { calls: (string | number)[][] } {
  const calls: (string | number)[][] = [];
  return {
    calls,
    moveTo: (x, y) => calls.push(["M", x, y]),
    lineTo: (x, y) => calls.push(["L", x, y]),
    bezierCurveTo: (a, b, c, d, x, y) => calls.push(["C", a, b, c, d, x, y]),
    closePath: () => calls.push(["Z"]),
  };
}

describe("encodeOutline / decodeOutline", () => {
  it("encode then decode round-trips to 1/65535 and clamps into [0, 1]", () => {
    const uv = [0.1, 0.9, 0.333333, 0.5, 1, 0, 0.123456789, 0.987654321];
    const back = decodeOutline(encodeOutline(uv, 4))!;
    expect(back).toHaveLength(8);
    for (let i = 0; i < uv.length; i++) expect(Math.abs(back[i]! - uv[i]!)).toBeLessThanOrEqual(0.5 / 65535 + 1e-15);
    const clamped = decodeOutline(encodeOutline([-3, 2, 1.5, -0.1, 0.5, Number.NaN], 3))!;
    expect(Array.from(clamped)).toEqual([0, 1, 1, 0, Math.round(0.5 * 65535) / 65535, 0]);
    // Whole grid values come back exactly.
    expect(Array.from(decodeOutline(pOf([0, 65535, 1, 2, 40000, 7]))!)).toEqual([0, 1, 1 / 65535, 2 / 65535, 40000 / 65535, 7 / 65535]);
  });

  it("encodes little-endian Uint16 pairs, padded", () => {
    expect(encodeOutline([1 / 65535, 0, 0, 0, 0, 1], 3)).toBe(pOf([1, 0, 0, 0, 0, 65535]));
    expect(encodeOutline([0, 0, 0, 0, 0, 0], 3).length % 4).toBe(0);
  });

  it("refuses to encode fewer than 3 or more than the cap of points", () => {
    expect(() => encodeOutline([0, 0, 1, 1], 2)).toThrow(RangeError);
    expect(() => encodeOutline(new Float64Array(2002), 1001)).toThrow(RangeError);
    expect(() => encodeOutline([0, 0, 1, 1, 0], 3)).toThrow(RangeError);
    expect(encodeOutline(new Float64Array(2000), 1000)).toHaveLength(5336);
  });

  it("decodeOutline refuses what cleanCutShape refuses", () => {
    const good = [pOf([0, 0, 65535, 0, 0, 65535]), pOf(new Array(2000).fill(9))];
    const bad = [
      "",
      "AAAA",
      "AAAAAAA",
      "AA=A",
      "AAAAAA*A",
      pOf([0, 0, 1, 1]),
      pOf([1, 2, 3, 4, 5]),
      pOf(new Array(2002).fill(1)),
      "A".repeat(5340),
    ];
    for (const p of good) {
      expect(cleanCutShape({ k: "lasso", p })).toBeDefined();
      expect(decodeOutline(p)).not.toBeNull();
    }
    for (const p of bad) {
      expect(cleanCutShape({ k: "lasso", p })).toBeUndefined();
      expect(decodeOutline(p)).toBeNull();
    }
  });
});

describe("outlineCommands", () => {
  it("the rectangle command list is M L L L Z on the unit square", () => {
    expect(rows(outlineCommands(undefined))).toEqual([[CMD_MOVE, 0, 0], [CMD_LINE, 1, 0], [CMD_LINE, 1, 1], [CMD_LINE, 0, 1], [CMD_CLOSE]]);
  });

  it("the ellipse is four cubic arcs within 0.03 % of the circle", () => {
    const c = outlineCommands({ k: "ellipse" });
    const r = rows(c);
    expect(r.map((x) => x[0])).toEqual([CMD_MOVE, CMD_CURVE, CMD_CURVE, CMD_CURVE, CMD_CURVE, CMD_CLOSE]);
    let worst = 0;
    for (const s of sampleCurves(c, 64)) worst = Math.max(worst, Math.abs(Math.hypot(s.x - 0.5, s.y - 0.5) - 0.5) / 0.5);
    expect(worst).toBeLessThan(0.0003);
    // It touches all four sides of the box.
    expect(outlineBounds({ k: "ellipse" })).toEqual([0, 0, 1, 1]);
  });

  it("a polygon is straight edges through its corners, closed", () => {
    const pairs = [0, 0, 65535, 10000, 30000, 65535, 0, 40000];
    const r = rows(outlineCommands({ k: "polygon", p: pOf(pairs) }));
    expect(r).toEqual([
      [CMD_MOVE, 0, 0],
      [CMD_LINE, 1, 10000 / 65535],
      [CMD_LINE, 30000 / 65535, 1],
      [CMD_LINE, 0, 40000 / 65535],
      [CMD_CLOSE],
    ]);
  });

  it("a lasso curve passes through every stored point", () => {
    const uv = [0.1, 0.2, 0.6, 0, 1, 0.4, 0.8, 1, 0.3, 0.9, 0, 0.5];
    const s = shapeOf("lasso", uv);
    const pts = decodeOutline(s.p)!;
    const r = rows(outlineCommands(s));
    expect(r[0]).toEqual([CMD_MOVE, pts[0], pts[1]]);
    const ends = r.filter((x) => x[0] === CMD_CURVE).map((x) => [x[5], x[6]]);
    expect(ends).toHaveLength(6);
    for (let i = 0; i < 6; i++) expect(ends[i]).toEqual([pts[((i + 1) % 6) * 2], pts[((i + 1) % 6) * 2 + 1]]);
    expect(r[r.length - 1]).toEqual([CMD_CLOSE]);
  });

  it("lasso control points never leave the unit square", () => {
    // Points hugging the edges with sharp-ish bends: unclamped handles would
    // overshoot past 0 and 1.
    const uv = [0, 0.5, 0.02, 0.02, 0.5, 0, 0.98, 0.02, 1, 0.5, 0.98, 0.98, 0.5, 1, 0.02, 0.98];
    const c = outlineCommands(shapeOf("lasso", uv));
    let clampedSomething = false;
    for (const r of rows(c)) {
      for (const v of r.slice(1)) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
        if (v === 0 || v === 1) clampedSomething = true;
      }
    }
    expect(clampedSomething).toBe(true);
    for (const s of sampleCurves(c)) {
      expect(s.x).toBeGreaterThanOrEqual(0);
      expect(s.x).toBeLessThanOrEqual(1);
    }
    expect(outlineBounds(shapeOf("lasso", uv))).toEqual([0, 0, 1, 1]);
  });

  it("a sharp turn over CORNER_TURN gets no handles", () => {
    // A thin spike: the turn at its tip is close to 180°; a soft bend elsewhere.
    const uv = [0, 0, 0.5, 0.45, 1, 0, 0.55, 0.5, 1, 1, 0, 1];
    const pts = decodeOutline(shapeOf("lasso", uv).p)!;
    const r = rows(outlineCommands(shapeOf("lasso", uv))).filter((x) => x[0] === CMD_CURVE);
    // The tip is point 2 (1, 0): its incoming curve's second handle and its
    // outgoing curve's first handle sit on the point itself.
    expect([r[1]![3], r[1]![4]]).toEqual([pts[4], pts[5]]);
    expect([r[2]![1], r[2]![2]]).toEqual([pts[4], pts[5]]);
    // Sanity: the turn there really is over the limit.
    const a = [pts[4]! - pts[2]!, pts[5]! - pts[3]!];
    const b = [pts[6]! - pts[4]!, pts[7]! - pts[5]!];
    expect(Math.atan2(Math.abs(a[0]! * b[1]! - a[1]! * b[0]!), a[0]! * b[0]! + a[1]! * b[1]!)).toBeGreaterThan(CORNER_TURN);
    // A right angle is under the limit and does get handles: point 5 (0, 1).
    expect([r[5]![1], r[5]![2]]).not.toEqual([pts[10], pts[11]]);
  });

  it("a short segment beside a long one does not loop", () => {
    // Two points very close together after a long run: with handles not
    // scaled by their own segment the short piece swings far out.
    const uv = [0, 0, 1, 0.1, 1, 0.12, 0.5, 1];
    const pts = decodeOutline(shapeOf("lasso", uv).p)!;
    const c = outlineCommands(shapeOf("lasso", uv));
    const L = Math.hypot(pts[4]! - pts[2]!, pts[5]! - pts[3]!);
    for (const s of sampleCurves(c, 32).filter((x) => x.seg === 1)) {
      // Every sample of the short segment stays within its own length of both ends.
      expect(Math.hypot(s.x - pts[2]!, s.y - pts[3]!)).toBeLessThanOrEqual(L * 1.0001);
      expect(Math.hypot(s.x - pts[4]!, s.y - pts[5]!)).toBeLessThanOrEqual(L * 1.0001);
    }
  });

  it("a lasso's commands map with its points under u → 1 − u and u ↔ v", () => {
    const pairs = [0, 30000, 9000, 2000, 41000, 0, 65535, 21000, 60000, 52000, 33000, 65535, 12000, 61000, 3000, 45000];
    const flip = pairs.map((v, i) => (i % 2 === 0 ? 65535 - v : v));
    const swap = pairs.map((_, i) => pairs[i % 2 === 0 ? i + 1 : i - 1]!);
    const a = outlineCommands({ k: "lasso", p: pOf(pairs) });
    const f = outlineCommands({ k: "lasso", p: pOf(flip) });
    const s = outlineCommands({ k: "lasso", p: pOf(swap) });
    const ra = rows(a);
    const rf = rows(f);
    const rs = rows(s);
    expect(rf.length).toBe(ra.length);
    expect(rs.length).toBe(ra.length);
    for (let i = 0; i < ra.length; i++) {
      const r = ra[i]!;
      expect(rf[i]![0]).toBe(r[0]);
      expect(rs[i]![0]).toBe(r[0]);
      for (let j = 1; j < r.length; j += 2) {
        expect(rf[i]![j]).toBeCloseTo(1 - r[j]!, 12);
        expect(rf[i]![j + 1]).toBeCloseTo(r[j + 1]!, 12);
        expect(rs[i]![j]).toBeCloseTo(r[j + 1]!, 12);
        expect(rs[i]![j + 1]).toBeCloseTo(r[j]!, 12);
      }
    }
  });

  it("outlineCommands is cached per shape object and shared for rect / ellipse", () => {
    const s = shapeOf("lasso", [0, 0, 1, 0.2, 0.4, 1]);
    const first = outlineCommands(s);
    expect(outlineCommands(s)).toBe(first);
    expect(outlineCommands({ ...s })).not.toBe(first);
    expect(outlineCommands({ ...s })).toEqual(first);
    expect(outlineCommands({ k: "ellipse" })).toBe(outlineCommands({ k: "ellipse" }));
    expect(outlineCommands(undefined)).toBe(outlineCommands(undefined));
    // A bad p draws as the box.
    expect(outlineCommands({ k: "polygon", p: "!!!!" })).toBe(outlineCommands(undefined));
  });
});

describe("outlineSvgD", () => {
  it("outlineSvgD maps into a box with the given decimals and never prints -0", () => {
    expect(outlineSvgD(undefined, 10, 20, 30, 40, 2)).toBe("M10 20L40 20L40 60L10 60Z");
    expect(outlineSvgD(undefined, -0.001, 0.5, 1.23456, 2, 2)).toBe("M0 0.5L1.23 0.5L1.23 2.5L0 2.5Z");
    const poly: CutShape = { k: "polygon", p: pOf([0, 0, 65535, 21845, 32768, 65535]) };
    expect(outlineSvgD(poly, 0, 0, 1, 1, 3)).toBe("M0 0L1 0.333L0.5 1Z");
    expect(outlineSvgD(poly, 100, 200, 10, 30, 1)).toBe("M100 200L110 210L105 230Z");
    const e = outlineSvgD({ k: "ellipse" }, -5, -5, 10, 10, 2);
    expect(e.startsWith("M5 0C5 2.76 2.76 5 0 5C")).toBe(true);
    expect(e).not.toMatch(/-0(?![.\d])/);
    expect(outlineSvgD(undefined, -0.4, -0.4, 0.4, 0.4, 0)).toBe("M0 0L0 0L0 0L0 0Z");
  });

  it("caches the unit square only, per decimals", () => {
    const s = shapeOf("lasso", [0, 0, 1, 0.3, 0.2, 1, 0.6, 0.5]);
    const a = outlineSvgD(s, 0, 0, 1, 1, 5);
    expect(outlineSvgD(s, 0, 0, 1, 1, 5)).toBe(a);
    expect(outlineSvgD(s, 0, 0, 1, 1, 2)).not.toBe(a);
    expect(outlineSvgD(s, 0, 0, 1, 1, 2).length).toBeLessThan(a.length);
    expect(outlineSvgD(s, 0, 0, 2, 1, 5)).not.toBe(a);
  });
});

describe("traceOutline", () => {
  it("traceOutline makes the same calls as outlineCommands mapped into the box", () => {
    for (const s of [undefined, { k: "ellipse" } as CutShape, shapeOf("polygon", [0, 0, 1, 0, 0.5, 1]), shapeOf("lasso", [0, 0.2, 1, 0, 0.7, 1, 0.1, 0.8])]) {
      const rec = recorder();
      traceOutline(rec, s, 7, -3, 20, 50);
      const want = rows(outlineCommands(s)).map((r) => {
        const name = r[0] === CMD_MOVE ? "M" : r[0] === CMD_LINE ? "L" : r[0] === CMD_CURVE ? "C" : "Z";
        return [name, ...r.slice(1).map((v, j) => (j % 2 === 0 ? 7 + v * 20 : -3 + v * 50))];
      });
      expect(rec.calls).toEqual(want);
    }
  });
});

describe("insideOutline", () => {
  it("insideOutline: ellipse edge, polygon concave notch, figure-eight lobes both inside (nonzero)", () => {
    const e: CutShape = { k: "ellipse" };
    expect(insideOutline(e, 1, 0.5)).toBe(true);
    expect(insideOutline(e, 0.5, 0)).toBe(true);
    expect(insideOutline(e, 0.95, 0.95)).toBe(false);
    expect(insideOutline(e, 0.5, 0.5)).toBe(true);
    // A U: the notch between the arms is outside.
    const u: CutShape = { k: "polygon", p: pOf([0, 0, 21845, 0, 21845, 32768, 43690, 32768, 43690, 0, 65535, 0, 65535, 65535, 0, 65535]) };
    expect(insideOutline(u, 0.5, 0.2)).toBe(false);
    expect(insideOutline(u, 0.15, 0.2)).toBe(true);
    expect(insideOutline(u, 0.5, 0.8)).toBe(true);
    // A figure eight: the two lobes wind opposite ways; both are cut.
    const eight: CutShape = { k: "polygon", p: pOf([0, 0, 65535, 65535, 65535, 0, 0, 65535]) };
    expect(insideOutline(eight, 0.15, 0.5)).toBe(true);
    expect(insideOutline(eight, 0.85, 0.5)).toBe(true);
    expect(insideOutline(eight, 0.5, 0.1)).toBe(false);
    expect(insideOutline(eight, 0.5, 0.9)).toBe(false);
    // Outside the unit square is never inside; the rectangle is the box.
    expect(insideOutline(undefined, 1, 1)).toBe(true);
    expect(insideOutline(undefined, 1.01, 0.5)).toBe(false);
    expect(insideOutline(e, -0.1, 0.5)).toBe(false);
  });

  it("insideOutline follows CUT_FILL_RULE for a doubly circled region", () => {
    // Round a square twice: the middle is wound twice.
    const twice: CutShape = { k: "polygon", p: pOf([0, 0, 65535, 0, 65535, 65535, 0, 65535, 0, 100, 65000, 100, 65000, 65000, 100, 65000]) };
    expect(insideOutline(twice, 0.5, 0.5)).toBe(CUT_FILL_RULE === "nonzero");
    expect(CUT_FILL_RULE).toBe("nonzero");
  });

  it("reads the points once per shape object", () => {
    const s = shapeOf("lasso", [0, 0, 1, 0, 1, 1, 0, 1]);
    const realAtob = globalThis.atob;
    let calls = 0;
    globalThis.atob = (x: string) => {
      calls++;
      return realAtob(x);
    };
    try {
      for (let i = 0; i < 50; i++) insideOutline(s, 0.5, 0.5);
      outlineCommands(s);
      expect(calls).toBe(1);
    } finally {
      globalThis.atob = realAtob;
    }
  });
});

describe("outlineBounds", () => {
  it("outlineBounds is [0, 0, 1, 1] for built outlines and tight for a hand-made p", () => {
    const built = outlineFromPoints("lasso", [10, 10, 60, 12, 80, 50, 40, 90, 12, 60], 5, 0.1)!;
    expect(outlineBounds(built.shape)).toEqual([0, 0, 1, 1]);
    const poly = outlineFromPoints("polygon", [5, 5, 50, 8, 30, 40], 3, 0)!;
    expect(outlineBounds(poly.shape)).toEqual([0, 0, 1, 1]);
    expect(outlineBounds(undefined)).toEqual([0, 0, 1, 1]);
    const hand: CutShape = { k: "polygon", p: pOf([13107, 6553, 52428, 6553, 32768, 39321]) };
    const b = outlineBounds(hand);
    expect(b[0]).toBeCloseTo(0.2, 4);
    expect(b[1]).toBeCloseTo(0.1, 4);
    expect(b[2]).toBeCloseTo(0.6, 4);
    expect(b[3]).toBeCloseTo(0.5, 4);
    // A hand-made lasso: the curve may bow past its points, never past [0, 1].
    const lb = outlineBounds({ k: "lasso", p: pOf([13107, 13107, 52428, 13107, 52428, 52428, 13107, 52428]) });
    expect(lb[0]).toBeLessThan(0.2);
    expect(lb[0]).toBeGreaterThanOrEqual(0);
    expect(lb[0] + lb[2]).toBeGreaterThan(0.8);
    expect(lb[0] + lb[2]).toBeLessThanOrEqual(1);
  });
});

/** A dense square ring of side 100 with ±0.1 jitter, starting `start` steps in. */
function noisySquare(start: number): Float64Array {
  const ring: number[] = [];
  let seed = 7;
  const rnd = (): number => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647 - 0.5) * 0.2;
  };
  const side = (ax: number, ay: number, bx: number, by: number): void => {
    for (let i = 0; i < 100; i++) {
      const t = i / 100;
      const corner = i === 0;
      ring.push(ax + (bx - ax) * t + (corner ? 0 : rnd()), ay + (by - ay) * t + (corner ? 0 : rnd()));
    }
  };
  side(0, 0, 100, 0);
  side(100, 0, 100, 100);
  side(100, 100, 0, 100);
  side(0, 100, 0, 0);
  const n = ring.length / 2;
  const out = new Float64Array(ring.length);
  for (let i = 0; i < n; i++) {
    const j = (i + start) % n;
    out[i * 2] = ring[j * 2]!;
    out[i * 2 + 1] = ring[j * 2 + 1]!;
  }
  return out;
}

/** Distance from (px, py) to the segment a → b. */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l = dx * dx + dy * dy;
  const t = l > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}

const asPairs = (a: Float64Array): string[] => {
  const out: string[] = [];
  for (let i = 0; i < a.length; i += 2) out.push(`${a[i]},${a[i + 1]}`);
  return out;
};

describe("thinClosed", () => {
  it("thinClosed keeps a square's four corners from a dense noisy square", () => {
    const kept = asPairs(thinClosed(noisySquare(0), 400, 0.75));
    expect(kept.sort()).toEqual(["0,0", "0,100", "100,0", "100,100"]);
  });

  it("thinClosed result does not depend on where the ring was started", () => {
    const a = thinClosed(noisySquare(0), 400, 0.05);
    expect(a.length / 2).toBeGreaterThan(4);
    for (const start of [37, 150, 233, 399]) expect(Array.from(thinClosed(noisySquare(start), 400, 0.05))).toEqual(Array.from(a));
  });

  it("thinClosed raises the tolerance until at most maxPoints remain", () => {
    // A circle of 4000 points: at a tiny tolerance all of them stay.
    const n = 4000;
    const ring = new Float64Array(n * 2);
    for (let i = 0; i < n; i++) {
      ring[i * 2] = 500 + 500 * Math.cos((2 * Math.PI * i) / n);
      ring[i * 2 + 1] = 500 + 500 * Math.sin((2 * Math.PI * i) / n);
    }
    expect(thinClosed(ring, n, 1e-4, 1e9).length / 2).toBe(n);
    const capped = thinClosed(ring, n, 1e-4);
    // Fewer than the cap: a raised tolerance, not an even pick of exactly 1000.
    expect(capped.length / 2).toBeLessThan(CUT_SHAPE_MAX_POINTS);
    expect(capped.length / 2).toBeGreaterThan(CUT_SHAPE_MAX_POINTS / 2);
    expect(thinClosed(ring, n, 1e-4, 50).length / 2).toBeLessThanOrEqual(50);
    // No tolerance: every point stays until the cap, then an even pick.
    expect(thinClosed(ring, n, 0, 10).length / 2).toBe(10);
  });

  it("thinClosed leaves every point of the line within the tolerance of the outline it keeps", () => {
    // Wobbly rings with the anchors landing anywhere: dropping an anchor must
    // not move the points beside it further than the tolerance either.
    let seed = 1;
    const rnd = (): number => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let worst = 0;
    for (let trial = 0; trial < 3000; trial++) {
      const n = 6 + Math.floor(rnd() * 20);
      const pts: number[] = [];
      for (let i = 0; i < n; i++) {
        const a = (2 * Math.PI * i) / n;
        const r = 10 + rnd() * 3;
        pts.push(r * Math.cos(a) + rnd(), r * Math.sin(a) + rnd());
      }
      const tol = 0.5 + rnd() * 2;
      const k = thinClosed(pts, n, tol);
      const m = k.length / 2;
      for (let i = 0; i < n; i++) {
        let d = Infinity;
        for (let j = 0; j < m; j++) {
          const q = (j + 1) % m;
          d = Math.min(d, segmentDistance(pts[i * 2]!, pts[i * 2 + 1]!, k[j * 2]!, k[j * 2 + 1]!, k[q * 2]!, k[q * 2 + 1]!));
        }
        worst = Math.max(worst, d / tol);
      }
    }
    expect(worst).toBeLessThanOrEqual(1 + 1e-9);
  });

  it("reads only the first n points", () => {
    expect(thinClosed([0, 0, 10, 0, 10, 10, 99, 99], 3, 0.1).length).toBe(6);
  });
});

describe("outlineFromPoints / outlineFromBox / enclosesEnough", () => {
  it("outlineFromPoints gives the tight box and normalises into it", () => {
    const o = outlineFromPoints("polygon", [30, 40, 130, 45, 90, 240], 3, 0)!;
    expect(o.box).toEqual([30, 40, 100, 200]);
    expect(o.shape!.k).toBe("polygon");
    const uv = decodeOutline((o.shape as { p: string }).p)!;
    expect(Array.from(uv)).toEqual([0, 0, 1, Math.round(0.025 * 65535) / 65535, Math.round(0.6 * 65535) / 65535, 1]);
    const l = outlineFromPoints("lasso", [-20, 5, 40, 0, 60, 70, 0, 50], 4, 0.5)!;
    expect(l.box).toEqual([-20, 0, 80, 70]);
    expect(l.shape!.k).toBe("lasso");
    expect(cleanCutShape(l.shape)).toEqual(l.shape);
  });

  it("outlineFromPoints drops consecutive duplicates and a closing point equal to the first", () => {
    const o = outlineFromPoints("polygon", [0, 0, 0, 0, 10, 0, 10, 0, 10, 10, 0, 0, 0, 0], 7, 0)!;
    expect(decodeOutline((o.shape as { p: string }).p)!.length / 2).toBe(3);
    // Two distinct points only, however many times: nothing to cut.
    expect(outlineFromPoints("polygon", [0, 0, 5, 5, 0, 0, 5, 5], 4, 0)).toBeNull();
    // A zero side.
    expect(outlineFromPoints("polygon", [0, 0, 5, 0, 9, 0], 3, 0)).toBeNull();
    // n limits what is read.
    expect(outlineFromPoints("polygon", [0, 0, 5, 0, 5, 5], 2, 0)).toBeNull();
  });

  it("enclosesEnough refuses a line drawn back and forth and a box side under the minimum", () => {
    // Back and forth along a diagonal, wobbling 1 unit: a 100 × 100 box with
    // nothing inside.
    const pts: number[] = [];
    for (let i = 0; i <= 40; i++) pts.push(i * 2.5, i * 2.5 + (i % 2));
    for (let i = 40; i >= 0; i--) pts.push(i * 2.5 + 0.5, i * 2.5 + (i % 2 ? 0 : 1));
    const line = outlineFromPoints("lasso", pts, pts.length / 2, 0.01)!;
    expect(line.box[2]).toBeGreaterThan(90);
    expect(line.box[3]).toBeGreaterThan(90);
    expect(enclosesEnough(line, 4)).toBe(false);
    expect(enclosesEnough(line, 0.5)).toBe(true);
    // A real loop of the same size is enough.
    const loop = outlineFromPoints("lasso", [0, 0, 100, 10, 90, 100, 5, 80], 4, 0.5)!;
    expect(enclosesEnough(loop, 4)).toBe(true);
    // A box side under the minimum, for every shape.
    expect(enclosesEnough({ box: [0, 0, 3.9, 50] }, 4)).toBe(false);
    expect(enclosesEnough({ box: [0, 0, 50, 3.9], shape: { k: "ellipse" } }, 4)).toBe(false);
    expect(enclosesEnough({ box: [0, 0, 4, 4] }, 4)).toBe(true);
    expect(enclosesEnough({ box: [0, 0, Number.NaN, 9] }, 4)).toBe(false);
  });

  it("outlineFromBox: rect has no shape; ellipse has { k: \"ellipse\" }", () => {
    const r = outlineFromBox("rect", [3, 4, 50, 20]);
    expect(r).toEqual({ box: [3, 4, 50, 20] });
    expect("shape" in r).toBe(false);
    expect(outlineFromBox("ellipse", [3, 4, 50, 20])).toEqual({ box: [3, 4, 50, 20], shape: { k: "ellipse" } });
  });
});
