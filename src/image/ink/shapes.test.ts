// Committed shapes: the range guard that keeps one out-of-range arrow from
// blocking every later save, the path each kind emits (unchanged for every
// 0.9.5 shape) and the 0.9.6 look fields a new shape carries.

import { describe, expect, it } from "vitest";
import type { Stroke } from "../../core/types";
import { validateStroke } from "../strokes";
import {
  SHAPE_MAX_COORD,
  arrowWings,
  emitShape,
  emitShapeParts,
  shapeEndsInRange,
  shapeStroke,
  type Pt,
  type ShapeSink,
} from "./shapes";

type ShapeStroke = Extract<Stroke, { a: [number, number] }>;

/** Records every path call with its arguments. */
function sink(): ShapeSink & { calls: string[] } {
  const calls: string[] = [];
  const r = (n: number): string => String(Math.round(n * 1e6) / 1e6);
  return {
    calls,
    moveTo: (x, y) => calls.push(`M ${r(x)} ${r(y)}`),
    lineTo: (x, y) => calls.push(`L ${r(x)} ${r(y)}`),
    closePath: () => calls.push("Z"),
    ellipse: (x, y, rx, ry, rot, a0, a1) => calls.push(`E ${[x, y, rx, ry, rot, a0, a1].map(r).join(" ")}`),
    arcTo: (x1, y1, x2, y2, rad) => calls.push(`A ${[x1, y1, x2, y2, rad].map(r).join(" ")}`),
  };
}

describe("emitShape", () => {
  // Dragged up and to the left, so a normalized box would differ from a..b.
  const a: Pt = [120, 90];
  const b: Pt = [20, 50];

  it("emits exactly 0.9.5's calls for every kind without look fields", () => {
    const wing = arrowWings(a, b, 3)!;
    const w = (p: Pt): string => `${Math.round(p[0] * 1e6) / 1e6} ${Math.round(p[1] * 1e6) / 1e6}`;
    const want: Record<string, string[]> = {
      line: ["M 120 90", "L 20 50"],
      arrow: ["M 120 90", "L 20 50", `M ${w(wing[0])}`, "L 20 50", `L ${w(wing[1])}`],
      rect: ["M 120 90", "L 20 90", "L 20 50", "L 120 50", "Z"],
      ellipse: ["M 120 70", `E 70 70 50 20 0 0 ${Math.round(Math.PI * 2 * 1e6) / 1e6}`, "Z"],
    };
    for (const t of ["line", "arrow", "rect", "ellipse"] as const) {
      const s = sink();
      emitShape({ t, c: "#000000", w: 3, a, b }, s);
      expect(s.calls, t).toEqual(want[t]);
    }
  });

  it("keeps a dashed or faded square rect on 0.9.5's path (only the radius changes it)", () => {
    const plain = sink();
    emitShape({ t: "rect", c: "#000000", w: 3, a, b }, plain);
    const looked = sink();
    emitShape({ t: "rect", c: "#000000", w: 3, a, b, d: true, o: 0.5, f: "#ff0000" }, looked);
    expect(looked.calls).toEqual(plain.calls);
  });
});

describe("emitShapeParts", () => {
  it("rounds a rect's corners with four arcs from the top edge's middle", () => {
    // 100 × 40, r 0.15 of the shorter side = 6
    const s: ShapeStroke = { t: "rect", c: "#000000", w: 2, a: [110, 60], b: [10, 20], r: 0.15 };
    const body = sink();
    const head = sink();
    emitShapeParts(s, body, head);
    expect(body.calls).toEqual([
      "M 60 20",
      "A 110 20 110 60 6",
      "A 110 60 10 60 6",
      "A 10 60 10 20 6",
      "A 10 20 110 20 6",
      "Z",
    ]);
    expect(head.calls).toEqual([]);
  });

  it("sends an arrow's wings to the head sink and only its shaft to the body", () => {
    const s: ShapeStroke = { t: "arrow", c: "#000000", w: 3, a: [0, 0], b: [100, 0] };
    const body = sink();
    const head = sink();
    emitShapeParts(s, body, head);
    expect(body.calls).toEqual(["M 0 0", "L 100 0"]);
    expect(head.calls).toHaveLength(3);
    expect(head.calls[1]).toBe("L 100 0");
    // with no head sink the wings are left out
    const only = sink();
    emitShapeParts(s, only, null);
    expect(only.calls).toEqual(["M 0 0", "L 100 0"]);
  });
});

describe("shapeStroke look", () => {
  it("carries the look fields it is given", () => {
    const s = shapeStroke("rect", "#e5484d", 4, [0, 0], [50, 30], 1, { o: 0.5, f: "#00ff00", d: true, r: 0.15 });
    expect(s).toEqual({ t: "rect", c: "#e5484d", w: 4, a: [0, 0], b: [50, 30], o: 0.5, f: "#00ff00", d: true, r: 0.15 });
    // and the loader keeps that very object
    expect(validateStroke(s)).toBe(s);
  });

  it("writes no field a kind cannot have, and none at its default", () => {
    expect(shapeStroke("line", "#e5484d", 4, [0, 0], [50, 30], 1, { f: "#00ff00", r: 0.2, o: 1 })).toEqual({
      t: "line",
      c: "#e5484d",
      w: 4,
      a: [0, 0],
      b: [50, 30],
    });
    expect(Object.keys(shapeStroke("ellipse", "#e5484d", 4, [0, 0], [50, 30], 1)!)).toEqual(["t", "c", "w", "a", "b"]);
  });
});

describe("shapeStroke range", () => {
  it("commits a shape whose ends sit exactly on the bound, on every axis and sign", () => {
    const M = SHAPE_MAX_COORD;
    for (const [a, b] of [
      [[-M, 0], [M, 0]],
      [[0, -M], [0, M]],
      [[3, 4], [M, -M]],
    ] as [Pt, Pt][]) {
      const s = shapeStroke("arrow", "#ff0000", 4, a, b, 1);
      expect(s).not.toBeNull();
      // …and the loader keeps exactly what was committed
      expect(validateStroke(s)).toEqual(s);
    }
  });

  it("refuses a shape with any one end coordinate past the bound (what the loader and the save refuse)", () => {
    const over = SHAPE_MAX_COORD * 1.0000001;
    const inside: Pt = [120, 80];
    const cases: [Pt, Pt][] = [
      [[over, 80], [240, 160]],
      [[120, -over], [240, 160]],
      [inside, [-over, 160]],
      [inside, [240, over]],
    ];
    for (const kind of ["line", "arrow", "rect", "ellipse"] as const) {
      for (const [a, b] of cases) {
        expect(shapeStroke(kind, "#ff0000", 4, a, b, 1)).toBeNull();
        // the loader agrees: such a stroke could never be read back
        expect(validateStroke({ t: kind, c: "#ff0000", w: 4, a, b })).toBeNull();
      }
    }
  });

  it("an arrow drawn on a layer scaled to 0.05% (5000 canvas px → 1e7+ layer px) is not committed", () => {
    const scale = 0.0005;
    const a: Pt = [0, 0];
    const b: Pt = [5001 / scale, 0];
    expect(shapeEndsInRange(a, b)).toBe(false);
    expect(shapeStroke("arrow", "#000000", 2 / scale, a, b, 1 / scale)).toBeNull();
    // the same drag on the layer at 100% is an ordinary arrow
    expect(shapeStroke("arrow", "#000000", 2, a, [5001, 0], 1)).not.toBeNull();
  });

  it("still refuses a non-finite end", () => {
    expect(shapeEndsInRange([Number.NaN, 0], [1, 1])).toBe(false);
    expect(shapeStroke("line", "#000000", 2, [0, 0], [Infinity, 0], 1)).toBeNull();
  });
});
