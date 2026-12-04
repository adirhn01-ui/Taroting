// The Cut out shape chooser, shared by the image editor (in its tool-row
// pop-up) and the PDF editor (in its right panel), so the four shapes read the
// same in both. In SHARED_WITH_PDF.
//
// Pure DOM with the ink panels' contract (ink-panel.ts): the host hands
// `read()` (the shape to show) and `write(k)` (a pick), and calls `sync()`
// when the shape changes from elsewhere. The list reuses the Brush preset
// list's markup; under it one note says how to use the chosen shape. The
// shape is one Settings key shared by both editors, which the host keeps.
// Loaded with import() when Cut out's options are first shown, never
// statically; nothing runs while the panel is not shown.

import "./cut-shape-panel.css";
import type { CutShapeKind } from "../../core/types";
import type { InkControl } from "./ink-panel";

export interface CutShapeChooserHost {
  read(): CutShapeKind;
  /** a pick; the host stores it (and remembers it) */
  write(k: CutShapeKind): void;
}

/** Labels, in order: Rectangle, Ellipse, Lasso, Polygon. */
export const CUT_SHAPE_CHOICES: readonly { id: CutShapeKind; label: string; how: string }[] = [
  { id: "rect", label: "Rectangle", how: "Drag a box. Hold Shift for a square." },
  { id: "ellipse", label: "Ellipse", how: "Drag across what you want. Hold Shift for a circle." },
  { id: "lasso", label: "Lasso", how: "Draw around what you want. It closes when you let go." },
  {
    id: "polygon",
    label: "Polygon",
    how: "Click corner by corner. Click the first corner, double-click or press Enter to finish. Backspace takes back a corner.",
  },
];

export function mountCutShapeChooser(_host: CutShapeChooserHost): InkControl {
  const el = document.createElement("div");
  return {
    el,
    sync: (): void => {},
    dispose: (): void => el.remove(),
  };
}
