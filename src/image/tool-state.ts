// The image editor's tool state: which tool is active, and each tool's colour
// and size. Data only — the toolbar writes it, the ink and select tools read
// it. Transient: never saved in the project (recent colours live in Settings).

import { Store } from "../core/store";
import type { CutShapeKind, FontFamily, FontId, InkEraseMode, InkKind, PressureMode, ShapeKind, SmoothingLevel } from "../core/types";
import { isInkKind } from "./ink/brush";
import { defaultInkScale } from "./ink/sizes";

export type ToolId = "select" | "pen" | "pencil" | "marker" | "eraser" | "shape" | "text" | "cutout";
export type EraserMode = InkEraseMode;

/** canvas px, degrees (−180, 180] */
export interface RulerState {
  cx: number;
  cy: number;
  angle: number;
}

export interface ToolState {
  tool: ToolId;
  /** the Brush preset the Brush button picks: kept equal to `tool` while a preset is in hand */
  brush: InkKind;
  colors: { pen: string; pencil: string; marker: string; shape: string; text: string };
  /** pen/pencil/marker/eraser/shape: PICTURE px (canvas px), the same at every
   *  zoom (0.9.6). text: SCREEN px as before (turned into source px when placed). */
  sizes: { pen: number; pencil: number; marker: number; eraser: number; shape: number; text: number };
  /** the next mark's opacity 0..1 per preset and for Shapes */
  opacity: { pen: number; pencil: number; marker: number; shape: number };
  pressure: { pen: PressureMode; pencil: PressureMode; marker: PressureMode };
  /** one value for the whole Brush */
  smoothing: SmoothingLevel;
  /** the font a new text layer gets (a legacy font has no fontId) */
  font: { legacy: FontFamily; fontId?: FontId };
  eraserMode: EraserMode;
  shape: ShapeKind;
  /** the next shape's fill #rrggbb; null = none */
  shapeFill: string | null;
  shapeDashed: boolean;
  shapeRounded: boolean;
  /** null = hidden */
  ruler: RulerState | null;
  /** the outline Cut out draws next; remembered in Settings.cutShape (shared
   *  with the PDF editor), seeded once per mount */
  cutShape: CutShapeKind;
}

/** the Text tool's size, screen px */
export const SIZE_MIN = 1;
export const SIZE_MAX = 200;

export const DEFAULT_TOOL_STATE: ToolState = {
  tool: "select",
  brush: "pen",
  colors: { pen: "#000000", pencil: "#3a3a3a", marker: "#ffd400", shape: "#e5484d", text: "#000000" },
  // pencil 3 = 0.9.5's mouse pencil at 100 % (2 × 1.5): a size is the widest line
  sizes: { pen: 4, pencil: 3, marker: 18, eraser: 16, shape: 4, text: 32 },
  opacity: { pen: 1, pencil: 1, marker: 0.4, shape: 1 },
  pressure: { pen: "size", pencil: "both", marker: "off" },
  smoothing: "medium",
  font: { legacy: "Segoe UI" },
  eraserMode: "stroke",
  shape: "arrow",
  shapeFill: null,
  shapeDashed: false,
  shapeRounded: false,
  ruler: null,
  cutShape: "rect",
};

/** A fresh store per mount. Ink, eraser and shape sizes are the defaults times
 *  defaultInkScale(canvas), so the first mark on a big photo at "fit" is about
 *  as wide on screen as 0.9.5's was. Nested objects are copied. `cutShape` is
 *  the remembered Cut out shape (Settings.cutShape, already sanitized). */
export function createToolStore(canvasW = 0, canvasH = 0, cutShape: CutShapeKind = "rect"): Store<ToolState> {
  const k = defaultInkScale(canvasW, canvasH);
  const d = DEFAULT_TOOL_STATE.sizes;
  return new Store({
    ...DEFAULT_TOOL_STATE,
    colors: { ...DEFAULT_TOOL_STATE.colors },
    sizes: { pen: d.pen * k, pencil: d.pencil * k, marker: d.marker * k, eraser: d.eraser * k, shape: d.shape * k, text: d.text },
    opacity: { ...DEFAULT_TOOL_STATE.opacity },
    pressure: { ...DEFAULT_TOOL_STATE.pressure },
    font: { ...DEFAULT_TOOL_STATE.font },
    cutShape,
  });
}

/** `s` with `tool` picked; picking a preset also remembers it in `brush`.
 *  Returns `s` itself when nothing changes. */
export function withTool(s: ToolState, tool: ToolId): ToolState {
  if (s.tool === tool && (!isInkKind(tool) || s.brush === tool)) return s;
  return isInkKind(tool) ? { ...s, tool, brush: tool } : { ...s, tool };
}

/** Screen CSS px → source px of a layer drawn at `zoom` device px per canvas px
 *  and layer scale k. */
export function cssToSource(css: number, dpr: number, zoom: number, k: number): number {
  return (css * dpr) / (zoom * k);
}
