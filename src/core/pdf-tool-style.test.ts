// The remembered PDF tool style (Settings → pdfToolStyle) and its optional
// `fontId` (0.9.4 font library): sanitized on load like every other field.

import { describe, expect, it } from "vitest";
import { sanitizeSettings } from "./session";

const style = (o: Record<string, unknown>) => sanitizeSettings({ pdfToolStyle: o }).pdfToolStyle;

describe("pdfToolStyle.fontId on load", () => {
  it("keeps a well-shaped fontId beside the legacy font", () => {
    expect(style({ font: "Arial", fontId: "lib:Inter" })).toStrictEqual({ font: "Arial", fontId: "lib:Inter" });
  });

  it("drops an ill-shaped fontId and keeps the legacy font", () => {
    for (const bad of ["", "lib:", "Inter ", "a\u0000b", 7, null]) {
      const out = style({ font: "Georgia", fontId: bad });
      expect(out).toStrictEqual({ font: "Georgia" });
    }
  });

  it("absent stays absent; the legacy font rule is unchanged", () => {
    expect("fontId" in style({ font: "Impact" })).toBe(false);
    expect(style({ font: "Consolas" })).toStrictEqual({});
  });
});

describe("pdfToolStyle's 0.9.6 keys on load", () => {
  it("opacity: Shapes and Text clamped into 0..1, Brush presets into 0.01..1; unknown keys and non-numbers go", () => {
    expect(style({ opacity: { shape: 0.4, text: 2, other: 0.1 } })).toStrictEqual({ opacity: { shape: 0.4, text: 1 } });
    expect(style({ opacity: { shape: "x" } })).toStrictEqual({});
    expect(style({ opacity: { pen: 0, pencil: 0.5, marker: -1, text: -3 } })).toStrictEqual({ opacity: { pen: 0.01, pencil: 0.5, marker: 0.01, text: 0 } });
    expect(style({ opacity: { shape: Number.NaN, pen: Infinity } })).toStrictEqual({});
    expect("opacity" in style({ font: "Arial" })).toBe(false);
  });

  it("pressure: the four modes, the marker only Off or Opacity", () => {
    expect(style({ pressure: { pen: "both", pencil: "opacity", marker: "size" } })).toStrictEqual({ pressure: { pen: "both", pencil: "opacity" } });
    expect(style({ pressure: { marker: "opacity", pen: "loud" } })).toStrictEqual({ pressure: { marker: "opacity" } });
  });

  it("smoothing, eraser mode and the shape look from their whitelists", () => {
    expect(style({ smoothing: "high", eraserMode: "pixel", shapeFill: "#ABC", shapeDashed: true, shapeRounded: false })).toStrictEqual({
      smoothing: "high",
      eraserMode: "pixel",
      shapeFill: "#aabbcc",
      shapeDashed: true,
      shapeRounded: false,
    });
    expect(style({ shapeFill: null })).toStrictEqual({ shapeFill: null });
    expect(style({ smoothing: "max", eraserMode: "all", shapeFill: "red", shapeDashed: 1, shapeRounded: "yes" })).toStrictEqual({});
  });

  it("sizes: ink, eraser and shape 0.5..1000 points, text 0.5..288", () => {
    expect(style({ sizes: { pen: 0.5, eraser: 1000, shape: 2.5, text: 288 } })).toStrictEqual({ sizes: { pen: 0.5, eraser: 1000, shape: 2.5, text: 288 } });
    expect(style({ sizes: { pen: 0.4, eraser: 1001, text: 289 } })).toStrictEqual({});
  });
});
