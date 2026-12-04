// The Cut out gesture, shared by the image editor and the PDF editor so the
// four shapes (rectangle, ellipse, lasso, polygon) are made the same way in
// both. In SHARED_WITH_PDF. Two layers in one file:
//
//   CutDraft         — the pure state machine (no DOM, no listeners): every
//                      rule of how a shape is made lives here, so tests pin
//                      them once for both editors.
//   createCutGesture — the small DOM driver around it.
//
// Nothing at rest. No listener exists until a press with Cut out; from then
// until the cut ends there is ONE window keydown listener in the capture phase
// (a key the draft takes is prevented and stopped there, so the editor's own
// shortcuts never see it), and while a polygon is open between presses ONE
// hover pointermove on the host's surface and at most one queued frame. All of
// them go the moment the draft ends. The editor's own press plumbing captures
// the pointer and routes the press, as it does for every other tool, so its
// pan, palm and mode checks run first. Reached only through import() when
// Cut out is picked (directly, or from a cut module that is itself loaded that
// way), never from what an editor loads when it opens.

import type { CutShapeKind } from "../../core/types";
import type { CutOutline } from "../../core/cut-outline";

/** Close radius around a polygon's first corner, CSS px (mouse, pen). */
export const CLOSE_CSS = 8;
/** The same for a finger. */
export const CLOSE_TOUCH_CSS = 16;
/** Two presses this close in time and place are a double-click. */
export const DOUBLE_MS = 500;
export const DOUBLE_CSS = 6;
export const DOUBLE_TOUCH_CSS = 12;
/** Lasso samples closer than this (CSS px) are dropped while drawing. */
export const LASSO_SPACING_CSS = 1;
/** The size of the lasso's raw sample buffer; it halves when full and the
 *  line keeps going. */
export const LASSO_RAW_MAX = 65_536;
/** The ring drawn on a polygon's first corner, radius in CSS px, and its
 *  radius while a release there would close the polygon. Both editors draw
 *  the same ring. */
export const FIRST_RING_CSS = 4;
export const FIRST_RING_HOT_CSS = 6;

export interface CutPt {
  x: number;
  y: number;
}

/** Where one cut is made: fixed for the life of a draft (a polygon stays on
 *  the page it began on). */
export interface CutTarget {
  /** a client point in the target's space (drags may leave it); null = cannot map now */
  toLocal(clientX: number, clientY: number): CutPt | null;
  /** the area a cut may cover, local units: [0, w] × [0, h] */
  readonly w: number;
  readonly h: number;
  /** draw what is being made (local units), or clear it (null) */
  paint(p: CutPreview | null): void;
  /** a finished outline: cut it. The final outline stays painted; the
   *  editor clears it (paint(null)) when the cut lands or is refused. */
  land(o: CutOutline): void;
  /** the draft ended with nothing cut (Escape, too small, cancel()); the
   *  preview is already cleared */
  dropped(): void;
}

export interface CutGestureHost {
  /** where the editor's pointer events arrive (PDF: view.el; image: its stage
   *  surface); the hover listener sits here while a polygon is open */
  surface: HTMLElement;
  /** local units per CSS px NOW (PDF: 1 / zoom; image: picture px per CSS px) */
  perCss(): number;
  /** run fn once on the next frame (coalesced) — PDF env.frame */
  frame(fn: () => void): void;
  /** this key is not the draft's, whatever it is (default: none is ignored) */
  ignoreKey?(e: KeyboardEvent): boolean;
}

/** What is drawn while a cut is made, local units. Both strings in the
 *  marquee look (dashed accent line, non-scaling). */
export interface CutPreview {
  /** the outline as it stands: closed for rect / ellipse / a finished lasso;
   *  the line so far for a lasso being drawn; the corners joined for a polygon */
  path: string;
  /** lasso: pointer → start; polygon: last corner → pointer → first corner; else null */
  guide: string | null;
  /** polygon: the first corner, and whether a release there closes it */
  first: { x: number; y: number; hot: boolean } | null;
}

/** One press, for the editor's press plumbing (structurally the PDF
 *  editor's `Gesture`, env.ts). After Escape or cancel() its calls do nothing. */
export interface CutPress {
  move(e: PointerEvent): void;
  up(e: PointerEvent): void;
  cancel(): void;
}

export interface CutGesture {
  /** A button-0 press with Cut out that the editor did not give to something
   *  else. While a polygon is open, `kind` and `target` are ignored and the
   *  press continues it. Null = nothing starts (no target area). */
  press(e: PointerEvent, kind: CutShapeKind, target: CutTarget): CutPress | null;
  /** a polygon is open between presses: route every press here first */
  open(): boolean;
  /** drop what is being made, nothing cut (tool, shape, mode or page changed) */
  cancel(): void;
  /** cancel() and never start again */
  dispose(): void;
}

export function createCutGesture(_host: CutGestureHost): CutGesture {
  return {
    press: (_e: PointerEvent, _kind: CutShapeKind, _target: CutTarget): CutPress | null => null,
    open: (): boolean => false,
    cancel: (): void => {},
    dispose: (): void => {},
  };
}

export type CutStep = "drawing" | "open" | "done" | "dropped";

/** The pure machine, for tests and for anyone who needs it without the DOM. */
export class CutDraft {
  readonly kind: CutShapeKind;

  constructor(kind: CutShapeKind, _w: number, _h: number) {
    this.kind = kind;
  }

  /** a press at local (x, y); t = event timeStamp ms; touch widens the radii */
  down(_x: number, _y: number, _t: number, _perCss: number, _touch: boolean): CutStep {
    return "dropped";
  }

  /** a move while pressed; shift as on the event */
  move(_x: number, _y: number, _shift: boolean, _perCss: number): void {}

  /** a hover move between polygon presses */
  hover(_x: number, _y: number, _perCss: number): void {}

  up(_x: number, _y: number, _t: number, _shift: boolean, _perCss: number): CutStep {
    return "dropped";
  }

  /** the press was cancelled by the pointer (not the person) */
  pressCancelled(): CutStep {
    return "dropped";
  }

  /** a key; null = not the draft's key (let it through) */
  key(_key: string, _ctrl: boolean): CutStep | null {
    return null;
  }

  preview(_perCss: number): CutPreview {
    return { path: "", guide: null, first: null };
  }

  /** after "done": the outline, or null when it does not enclose enough */
  result(_perCss: number): CutOutline | null {
    return null;
  }
}
