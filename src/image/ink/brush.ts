// The Brush's presets and their stroke maths, shared by both editors. Pure.
//   Pressure (a pen only; a mouse or finger reads full pressure):
//     width   — pen h = w(0.25+0.75p)/2, pencil h = w(0.75+0.75p)/2 (outline.ts);
//               when pressure does not drive size the points carry p = 1.
//     opacity — preset opacity × (0.3 + 0.7 × mean pressure), 0.9.5's pencil rule.
//   Smoothing: the EMA weight of each new sample (input.ts StrokeSampler).
//   "medium" IS 0.9.5's constants, so an untouched Brush draws as before.

import type { InkKind, PressureMode, SmoothingLevel } from "../../core/types";
import { EMA_OTHER, EMA_PEN } from "./input";

export const BRUSH_PRESETS: readonly { id: InkKind; label: string }[] = [
  { id: "pen", label: "Pen" },
  { id: "pencil", label: "Pencil" },
  { id: "marker", label: "Marker" },
];
export const DEFAULT_INK_OPACITY: Readonly<Record<InkKind, number>> = { pen: 1, pencil: 1, marker: 0.4 };
export const DEFAULT_PRESSURE: Readonly<Record<InkKind, PressureMode>> = { pen: "size", pencil: "both", marker: "off" };
export const DEFAULT_SMOOTHING: SmoothingLevel = "medium";
/** A Brush below 1 % would draw nothing, which reads as broken. */
export const BRUSH_OPACITY_MIN = 0.01;

export const PRESSURE_LABEL: Readonly<Record<PressureMode, string>> = { off: "Off", size: "Size", opacity: "Opacity", both: "Size and opacity" };
/** The marker is one constant-width stroke: its width cannot follow pressure. */
export function pressureChoices(kind: InkKind): readonly PressureMode[] {
  return kind === "marker" ? ["off", "opacity"] : ["off", "size", "opacity", "both"];
}
export const SMOOTHING_CHOICES: readonly [SmoothingLevel, string][] = [["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]];

/** EMA weight of each new sample: [pen, anything else]. 1 = follows the pointer exactly. */
export const SMOOTHING_ALPHA: Readonly<Record<SmoothingLevel, readonly [number, number]>> = {
  off: [1, 1],
  low: [0.7, 0.55],
  medium: [EMA_PEN, EMA_OTHER],
  high: [0.3, 0.2],
};
export function smoothingAlpha(level: SmoothingLevel, pointerType: string): number {
  const a = SMOOTHING_ALPHA[isSmoothingLevel(level) ? level : DEFAULT_SMOOTHING];
  return pointerType === "pen" ? a[0] : a[1];
}
/** What a point is stored with: the raw pressure when pressure drives size, else 1.
 *  The marker's painters ignore p (one constant-width stroke), so its points keep
 *  the raw pressure exactly as 0.9.5 stored them: a marker stroke stays
 *  byte-identical with a pen tablet too. */
export function widthPressure(kind: InkKind, mode: PressureMode, raw: number): number {
  return kind === "marker" || mode === "size" || mode === "both" ? raw : 1;
}
/** 0.3 + 0.7 × mean pressure (clamped; NaN → 1). */
export function pressureOpacityCurve(mean: number): number {
  const p = Number.isFinite(mean) ? Math.min(Math.max(mean, 0), 1) : 1;
  return 0.3 + 0.7 * p;
}
/** A preset opacity in [BRUSH_OPACITY_MIN, 1], to the percent. */
export function clampBrushOpacity(v: number): number {
  return Number.isFinite(v) ? Math.min(Math.max(Math.round(v * 100) / 100, BRUSH_OPACITY_MIN), 1) : 1;
}
/** A stroke's `o`: the preset's opacity, faded by pressure when the mode says so. */
export function strokeOpacity(preset: number, mode: PressureMode, meanPressure: number): number {
  const base = clampBrushOpacity(preset);
  return mode === "opacity" || mode === "both" ? base * pressureOpacityCurve(meanPressure) : base;
}
export function isInkKind(v: unknown): v is InkKind {
  return v === "pen" || v === "pencil" || v === "marker";
}
export function isPressureMode(v: unknown): v is PressureMode {
  return v === "off" || v === "size" || v === "opacity" || v === "both";
}
export function isSmoothingLevel(v: unknown): v is SmoothingLevel {
  return v === "off" || v === "low" || v === "medium" || v === "high";
}
/** The mode a preset can actually do ("size"/"both" on a marker read as off/opacity). */
export function pressureFor(kind: InkKind, mode: PressureMode): PressureMode {
  if (kind !== "marker") return mode;
  return mode === "opacity" || mode === "both" ? "opacity" : "off";
}
/** Mean of the RAW pressures of a gesture, for a preset whose points carry 1. */
export class RawPressureMean {
  private sum = 0;
  private n = 0;
  add(p: number): void {
    if (Number.isFinite(p)) {
      this.sum += Math.min(Math.max(p, 0), 1);
      this.n++;
    }
  }
  get mean(): number {
    return this.n === 0 ? 1 : this.sum / this.n;
  }
}
