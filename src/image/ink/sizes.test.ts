// Brush, eraser and shape sizes in document units (picture px / points): the
// clamp, the [ ] ladder, the log slider, the pencil's width rule, the cursor
// circle's diameter in both editors and the image editor's start-size scale.

import { describe, expect, it } from "vitest";
import {
  CURSOR_MAX_CSS,
  INK_SIZE_LADDER,
  INK_SIZE_MAX,
  INK_SIZE_MIN,
  INK_SLIDER_MAX,
  clampInkSize,
  defaultInkScale,
  formatInkSize,
  imageRingCss,
  inkDotDiameter,
  inkSizeOf,
  inkSizeToSlider,
  inkSliderToSize,
  inkWidthFor,
  pdfRingCss,
  stepInkSize,
} from "./sizes";

describe("clampInkSize", () => {
  it("keeps one decimal under 10 and whole numbers from 10, inside 0.5..1000", () => {
    expect(clampInkSize(0.33)).toBe(0.5);
    expect(clampInkSize(3.14)).toBe(3.1);
    expect(clampInkSize(9.96)).toBe(10);
    expect(clampInkSize(12.6)).toBe(13);
    expect(clampInkSize(5000)).toBe(1000);
    expect(clampInkSize(-4)).toBe(0.5);
  });

  it("reads anything that is not a number as the smallest size", () => {
    expect(clampInkSize(Number.NaN)).toBe(INK_SIZE_MIN);
    expect(clampInkSize(Infinity)).toBe(INK_SIZE_MIN);
  });

  it("formats a size as the box shows it", () => {
    expect(formatInkSize(2.54)).toBe("2.5");
    expect(formatInkSize(12.4)).toBe("12");
  });
});

describe("stepInkSize", () => {
  it("moves to the next rung either way, from on a rung or between two", () => {
    expect(stepInkSize(4, 1)).toBe(6);
    expect(stepInkSize(5, 1)).toBe(6);
    expect(stepInkSize(5, -1)).toBe(4);
    expect(stepInkSize(4, -1)).toBe(3);
  });

  it("stops at both ends", () => {
    expect(stepInkSize(1000, 1)).toBe(1000);
    expect(stepInkSize(0.5, -1)).toBe(0.5);
    expect(INK_SIZE_LADDER[0]).toBe(INK_SIZE_MIN);
    expect(INK_SIZE_LADDER[INK_SIZE_LADDER.length - 1]).toBe(INK_SIZE_MAX);
  });
});

describe("the log slider", () => {
  it("round-trips at the ends and at an ordinary size", () => {
    for (const s of [0.5, 4, 1000]) expect(inkSliderToSize(inkSizeToSlider(s)), String(s)).toBe(s);
    expect(inkSizeToSlider(0.5)).toBe(0);
    expect(inkSizeToSlider(1000)).toBe(INK_SLIDER_MAX);
  });

  it("gives small sizes most of the travel", () => {
    // 10 px is past a third of the way on a log scale, not 1 % as on a linear one
    expect(inkSizeToSlider(10)).toBeGreaterThan(INK_SLIDER_MAX / 3);
    expect(inkSliderToSize(-50)).toBe(0.5);
    expect(inkSliderToSize(5000)).toBe(1000);
  });

  it("sizes the tool row's dot from 3 to 16 px", () => {
    expect(inkDotDiameter(0.5)).toBe(3);
    expect(inkDotDiameter(1000)).toBe(16);
    expect(inkDotDiameter(4)).toBeGreaterThan(3);
    expect(inkDotDiameter(4)).toBeLessThan(16);
  });
});

describe("the pencil's width", () => {
  it("is stored at size / 1.5 so its widest line is the size", () => {
    expect(inkWidthFor("pencil", 3)).toBe(2);
    expect(inkWidthFor("pen", 3)).toBe(3);
    expect(inkWidthFor("marker", 18)).toBe(18);
  });

  it("reads back as the size it was drawn at", () => {
    for (const kind of ["pen", "pencil", "marker"] as const) {
      for (const s of [0.5, 3, 7.5, 1000]) expect(inkSizeOf(kind, inkWidthFor(kind, s)), `${kind} ${s}`).toBeCloseTo(s, 12);
    }
    expect(inkSizeOf("pencil", 2)).toBe(3);
  });
});

describe("the cursor circle", () => {
  it("is the true size on screen in the image editor (device px per canvas px)", () => {
    expect(imageRingCss(10, 2, 2)).toBe(10);
    expect(imageRingCss(10, 4, 1)).toBe(40);
    expect(imageRingCss(10, 2, 1.5)).toBeCloseTo(13.333, 3);
    expect(imageRingCss(1e6, 10, 1)).toBe(CURSOR_MAX_CSS);
    // a zoom or dpr that is not a number reads as 1
    expect(imageRingCss(10, Number.NaN, 0)).toBe(10);
  });

  it("is the true size on screen in the PDF editor (CSS px per point)", () => {
    expect(pdfRingCss(6, 96 / 72)).toBeCloseTo(8, 9);
    expect(pdfRingCss(4, 2)).toBe(8);
    expect(pdfRingCss(1e6, 4)).toBe(CURSOR_MAX_CSS);
    expect(pdfRingCss(5, -1)).toBe(5);
  });
});

describe("defaultInkScale", () => {
  it("follows the canvas so a big photo's first stroke is visible at fit", () => {
    expect(defaultInkScale(800, 600)).toBe(1);
    expect(defaultInkScale(4032, 3024)).toBe(4);
    expect(defaultInkScale(1e6, 1)).toBe(16);
    expect(defaultInkScale(0, 0)).toBe(1);
    expect(defaultInkScale(Number.NaN, 2600)).toBe(3);
  });
});
