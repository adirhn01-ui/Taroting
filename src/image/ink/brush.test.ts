// The Brush's preset maths: smoothing weights, how pressure reaches a point and
// a stroke's opacity, and that the defaults draw exactly as 0.9.5 did.

import { describe, expect, it } from "vitest";
import {
  BRUSH_OPACITY_MIN,
  BRUSH_PRESETS,
  DEFAULT_INK_OPACITY,
  DEFAULT_PRESSURE,
  DEFAULT_SMOOTHING,
  RawPressureMean,
  clampBrushOpacity,
  isInkKind,
  isPressureMode,
  isSmoothingLevel,
  pressureChoices,
  pressureFor,
  smoothingAlpha,
  strokeOpacity,
  widthPressure,
} from "./brush";
import { EMA_OTHER, EMA_PEN, StrokeSampler } from "./input";
import { MARKER_OPACITY, pencilOpacity } from "./ink";

describe("smoothing", () => {
  it("medium is 0.9.5's weights, per pointer kind", () => {
    expect(DEFAULT_SMOOTHING).toBe("medium");
    expect(smoothingAlpha("medium", "pen")).toBe(EMA_PEN);
    expect(smoothingAlpha("medium", "mouse")).toBe(EMA_OTHER);
    expect(smoothingAlpha("medium", "touch")).toBe(EMA_OTHER);
  });

  it("off follows the pointer exactly; high steadies more than low", () => {
    expect(smoothingAlpha("off", "pen")).toBe(1);
    expect(smoothingAlpha("off", "mouse")).toBe(1);
    expect(smoothingAlpha("high", "mouse")).toBeLessThan(smoothingAlpha("low", "mouse"));
    expect(smoothingAlpha("high", "pen")).toBeLessThan(smoothingAlpha("medium", "pen"));
  });

  it("an unknown level reads as medium", () => {
    expect(smoothingAlpha("bogus" as never, "pen")).toBe(EMA_PEN);
  });

  it("a sampler at weight 1 keeps the raw samples", () => {
    const raw = [
      [0, 0, 0.2],
      [10, 3, 0.9],
      [21, -4, 0.4],
      [30, 8, 0.7],
    ];
    const s = new StrokeSampler(smoothingAlpha("off", "mouse"), 0);
    for (const [x, y, p] of raw) s.push(x!, y!, p!);
    expect(s.count).toBe(raw.length);
    const kept = Array.from(s.points.subarray(0, s.count * 3));
    expect(kept.map((v) => Math.round(v * 1e5) / 1e5)).toEqual(raw.flat());
    // at medium the same samples are smoothed (the test above would fail there)
    const m = new StrokeSampler(smoothingAlpha("medium", "mouse"), 0);
    for (const [x, y, p] of raw) m.push(x!, y!, p!);
    expect(m.points[3]).not.toBe(10);
  });
});

describe("pressure", () => {
  it("fades opacity by 0.3 + 0.7 x mean pressure only when the mode says so", () => {
    expect(strokeOpacity(1, "both", 0.5)).toBeCloseTo(0.65, 12);
    expect(strokeOpacity(1, "opacity", 0)).toBeCloseTo(0.3, 12);
    expect(strokeOpacity(0.4, "off", 0.2)).toBe(0.4);
    expect(strokeOpacity(0.5, "size", 0.2)).toBe(0.5);
    // a mean that is not a number reads as full pressure
    expect(strokeOpacity(0.8, "both", Number.NaN)).toBeCloseTo(0.8, 12);
  });

  it("the default pencil's opacity is 0.9.5's, for every mean pressure", () => {
    for (const m of [0, 0.25, 0.5, 0.73, 1]) {
      expect(strokeOpacity(DEFAULT_INK_OPACITY.pencil, DEFAULT_PRESSURE.pencil, m), String(m)).toBe(pencilOpacity(m));
    }
  });

  it("the default pen and marker opacities are 0.9.5's constants", () => {
    expect(strokeOpacity(DEFAULT_INK_OPACITY.pen, DEFAULT_PRESSURE.pen, 0.3)).toBe(1);
    expect(strokeOpacity(DEFAULT_INK_OPACITY.marker, DEFAULT_PRESSURE.marker, 0.3)).toBe(MARKER_OPACITY);
    expect(clampBrushOpacity(0.4)).toBe(0.4);
  });

  it("a point carries the raw pressure only when pressure drives size (the marker always)", () => {
    expect(widthPressure("pen", "off", 0.3)).toBe(1);
    expect(widthPressure("pen", "opacity", 0.3)).toBe(1);
    expect(widthPressure("pen", "size", 0.3)).toBe(0.3);
    expect(widthPressure("pencil", "both", 0.3)).toBe(0.3);
    expect(widthPressure("marker", "off", 0.3)).toBe(0.3);
    expect(widthPressure("marker", "opacity", 0.3)).toBe(0.3);
  });

  it("the marker can only follow pressure with its opacity", () => {
    expect(pressureFor("marker", "size")).toBe("off");
    expect(pressureFor("marker", "both")).toBe("opacity");
    expect(pressureFor("marker", "opacity")).toBe("opacity");
    expect(pressureFor("pen", "both")).toBe("both");
    expect(pressureChoices("marker")).toEqual(["off", "opacity"]);
    expect(pressureChoices("pencil")).toHaveLength(4);
  });

  it("the raw mean is 1 with no samples, clamps, and skips what is not a number", () => {
    const r = new RawPressureMean();
    expect(r.mean).toBe(1);
    r.add(0.2);
    r.add(1.6);
    r.add(Number.NaN);
    expect(r.mean).toBeCloseTo(0.6, 12);
  });
});

describe("preset opacity", () => {
  it("is held to the percent inside 1 %..100 %", () => {
    expect(clampBrushOpacity(0.456)).toBe(0.46);
    expect(clampBrushOpacity(0)).toBe(BRUSH_OPACITY_MIN);
    expect(clampBrushOpacity(3)).toBe(1);
    expect(clampBrushOpacity(Number.NaN)).toBe(1);
  });
});

describe("the presets and the guards", () => {
  it("are Pen, Pencil and Marker, in that order", () => {
    expect(BRUSH_PRESETS.map((p) => [p.id, p.label])).toEqual([
      ["pen", "Pen"],
      ["pencil", "Pencil"],
      ["marker", "Marker"],
    ]);
  });

  it("recognise only their own values", () => {
    expect(["pen", "pencil", "marker", "eraser", 1].map(isInkKind)).toEqual([true, true, true, false, false]);
    expect(["off", "size", "opacity", "both", "Size"].map(isPressureMode)).toEqual([true, true, true, true, false]);
    expect(["off", "low", "medium", "high", null].map(isSmoothingLevel)).toEqual([true, true, true, true, false]);
  });
});
