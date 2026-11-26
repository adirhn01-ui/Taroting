// Brush, eraser and shape sizes in DOCUMENT units: picture px in the image
// editor, points in the PDF editor, the same number at every zoom. A size is
// the WIDEST line the mark paints, for every preset, so the cursor circle is
// exactly the mark. Pure; shared by both editors.

import type { InkKind } from "../../core/types";
import { PENCIL_MAX_WIDTHS } from "./paint";

export const INK_SIZE_MIN = 0.5;
export const INK_SIZE_MAX = 1000;
/** `[` / `]` rungs. */
export const INK_SIZE_LADDER: readonly number[] = [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1000];
export const INK_SLIDER_MAX = 1000;
/** A circle under this many CSS px reads as nothing: only its centre dot shows. */
export const CURSOR_TINY_CSS = 6;
/** The circle is never laid out larger than this. */
export const CURSOR_MAX_CSS = 4096;

/** In range; one decimal under 10, whole numbers from 10. Not a number → the minimum. */
export function clampInkSize(v: number): number {
  if (!Number.isFinite(v)) return INK_SIZE_MIN;
  const c = Math.min(Math.max(v, INK_SIZE_MIN), INK_SIZE_MAX);
  return c < 10 ? Math.max(INK_SIZE_MIN, Math.round(c * 10) / 10) : Math.round(c);
}
/** The next rung above / below `v` (between rungs: the nearest rung that way). */
export function stepInkSize(v: number, dir: 1 | -1): number {
  const s = clampInkSize(v);
  if (dir > 0) return INK_SIZE_LADDER.find((r) => r > s) ?? INK_SIZE_MAX;
  for (let i = INK_SIZE_LADDER.length - 1; i >= 0; i--) if (INK_SIZE_LADDER[i]! < s) return INK_SIZE_LADDER[i]!;
  return INK_SIZE_MIN;
}
const LMIN = Math.log(INK_SIZE_MIN);
const LMAX = Math.log(INK_SIZE_MAX);
/** Log-mapped slider 0..INK_SLIDER_MAX: small sizes get most of the travel. */
export function inkSliderToSize(v: number): number {
  const t = Math.min(Math.max(v / INK_SLIDER_MAX, 0), 1);
  return clampInkSize(Math.exp(LMIN + t * (LMAX - LMIN)));
}
export function inkSizeToSlider(size: number): number {
  return Math.round(((Math.log(clampInkSize(size)) - LMIN) / (LMAX - LMIN)) * INK_SLIDER_MAX);
}
/** The image tool row's size dot: 3..16 CSS px, log-scaled like the slider. */
export function inkDotDiameter(size: number): number {
  return Math.round(3 + (13 * inkSizeToSlider(size)) / INK_SLIDER_MAX);
}
/** "2.5" / "12": a size as the number box shows it. */
export function formatInkSize(size: number): string {
  return String(clampInkSize(size));
}
/** Stored stroke width for a tool size (the pencil paints up to 1.5 × its width). */
export function inkWidthFor(kind: InkKind, size: number): number {
  return kind === "pencil" ? size / PENCIL_MAX_WIDTHS : size;
}
/** The size a stored width reads as (inverse of inkWidthFor). */
export function inkSizeOf(kind: InkKind, w: number): number {
  return kind === "pencil" ? w * PENCIL_MAX_WIDTHS : w;
}
/** Circle diameter, CSS px, image editor (zoom = device px per canvas px). */
export function imageRingCss(size: number, zoom: number, dpr: number): number {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  const d = dpr > 0 && Number.isFinite(dpr) ? dpr : 1;
  return Math.min((size * z) / d, CURSOR_MAX_CSS);
}
/** Circle diameter, CSS px, PDF editor (zoom = CSS px per point). */
export function pdfRingCss(size: number, zoom: number): number {
  const z = zoom > 0 && Number.isFinite(zoom) ? zoom : 1;
  return Math.min(size * z, CURSOR_MAX_CSS);
}
/** The image editor's start sizes are multiplied by this (canvas W×H at mount). */
export function defaultInkScale(w: number, h: number): number {
  const m = Math.max(Number.isFinite(w) ? w : 0, Number.isFinite(h) ? h : 0);
  return Math.min(16, Math.max(1, Math.round(m / 1000)));
}
