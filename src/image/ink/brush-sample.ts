// The sample stroke in each row of the Brush's preset list: one short S-curve
// painted with the preset's real colour, size, opacity and pressure, by the
// same painters the editors draw with (paint.ts), so the row shows what the
// preset will really put down. Shared by both editors (in SHARED_WITH_PDF):
// the image editor's pencil has paper grain, the PDF editor's has none, which
// `grain` says.
//
// Painted only when a panel is built or that preset's look changes; nothing
// here runs at rest.

import type { InkKind, PressureMode } from "../../core/types";
import { strokeOpacity, widthPressure } from "./brush";
import { outlinePath, pencilHalfWidth } from "./outline";
import { paintLiveMark, type Scratch } from "./paint";
import { inkWidthFor } from "./sizes";

export interface SampleLook {
  kind: InkKind;
  color: string;
  size: number;
  opacity: number;
  pressure: PressureMode;
  /** the image editor's pencil grain (the PDF editor's pencil has none) */
  grain: boolean;
}

/** The sample's box, CSS px. */
export const SAMPLE_W = 96;
export const SAMPLE_H = 24;
const SAMPLE_COUNT = 24;
/** The widest a sample line is shown, CSS px: it never outgrows the row. */
const SAMPLE_WIDTH_MAX = 14;
const SAMPLE_WIDTH_MIN = 1.5;
const PAPER_LIGHT = "#f4f4f4";
const PAPER_DARK = "#2a2a2a";
const HEX = /^#[0-9a-f]{6}$/i;

/** 24 points of an S-curve in the 96×24 box: x = 6 + 84·i/23,
 *  y = 12 − 6·sin(2πi/23), p = 0.35 + 0.65·sin(πi/23) (light, firm, light:
 *  a pressure-driven preset shows its taper). */
export function samplePoints(): Float32Array {
  const n = SAMPLE_COUNT - 1;
  const out = new Float32Array(SAMPLE_COUNT * 3);
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    out[i * 3] = 6 + (84 * i) / n;
    out[i * 3 + 1] = 12 - 6 * Math.sin((2 * Math.PI * i) / n);
    out[i * 3 + 2] = 0.35 + 0.65 * Math.sin((Math.PI * i) / n);
  }
  return out;
}

/** The width a sample shows, CSS px: clamp(1.5 + 2.2·log2(1 + size), 1.5, 14).
 *  It grows with the size (so two sizes look different) but never past the
 *  row; the row's own "4 px" says the real number. */
export function sampleWidth(size: number): number {
  const s = Number.isFinite(size) && size > 0 ? size : 0;
  return Math.min(Math.max(SAMPLE_WIDTH_MIN + 2.2 * Math.log2(1 + s), SAMPLE_WIDTH_MIN), SAMPLE_WIDTH_MAX);
}

/** sRGB relative luminance of a #rrggbb (anything else reads as black). */
function luminance(hex: string): number {
  if (!HEX.test(hex)) return 0;
  const ch = (i: number): number => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
}

/** Paper under the sample: light, or dark when the ink itself is very light
 *  (a white pen on light paper would show nothing). */
export function samplePaper(color: string): string {
  return luminance(color) > 0.8 ? PAPER_DARK : PAPER_LIGHT;
}

/** Paint one preset's sample into `canvas`, sized here to 96×24 CSS px × dpr.
 *  A no-op when the canvas gives no 2D context. */
export function paintBrushSample(canvas: HTMLCanvasElement, look: SampleLook, dpr: number, scratch: Scratch): void {
  const d = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const W = Math.max(1, Math.round(SAMPLE_W * d));
  const H = Math.max(1, Math.round(SAMPLE_H * d));
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const g = canvas.getContext("2d");
  if (!g) return;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  g.clearRect(0, 0, W, H);

  const color = HEX.test(look.color) ? look.color.toLowerCase() : "#000000";
  const pts = samplePoints();
  let sum = 0;
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const raw = pts[i * 3 + 2]!;
    sum += raw;
    pts[i * 3 + 2] = widthPressure(look.kind, look.pressure, raw);
  }
  const o = strokeOpacity(look.opacity, look.pressure, sum / SAMPLE_COUNT);
  const w = inkWidthFor(look.kind, sampleWidth(look.size));

  g.setTransform(d, 0, 0, d, 0, 0);
  if (look.kind === "pencil" && !look.grain) {
    // The PDF editor's pencil: the plain outline, no grain (render.ts).
    g.save();
    g.globalAlpha = o;
    g.fillStyle = color;
    g.fill(outlinePath(pts, SAMPLE_COUNT, pencilHalfWidth(w)));
    g.restore();
  } else {
    paintLiveMark(g, { t: look.kind, c: color, w, o, pts, count: SAMPLE_COUNT }, scratch);
  }
  // The paper goes UNDER the mark: the marker paints destination-over itself,
  // so it must land on an empty canvas to show at all.
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "destination-over";
  g.fillStyle = samplePaper(color);
  g.fillRect(0, 0, W, H);
  g.restore();
}
