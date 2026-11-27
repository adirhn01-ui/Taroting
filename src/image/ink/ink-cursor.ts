// The brush-size circle under the pointer, shared by the image and PDF
// editors. The caller works out the diameter (sizes.ts imageRingCss /
// pdfRingCss: the size on the picture or page, at the current zoom) and the
// centre; this module only lays the element out, writing nothing that did not
// change. A circle too small to read shows its centre dot alone.
//
// Nothing runs on its own: no listener, no timer. The element follows the
// pointer by transform only (one write per move), and its size and class are
// written only when they change.

import "./ink-cursor.css";
import { CURSOR_MAX_CSS, CURSOR_TINY_CSS } from "./sizes";

/** The laid-out box of a tiny circle: big enough to centre the dot on. */
const TINY_BOX_CSS = 9;

export interface InkCursor {
  readonly el: HTMLElement;
  readonly shown: boolean;
  /** centre (x, y): parent-relative CSS px (absolute) or client px (fixed);
   *  d = circle diameter, CSS px. A diameter of 0 (or not a number) hides
   *  the circle: a tool with no brush size, such as Shapes. */
  place(x: number, y: number, d: number): void;
  hide(): void;
  dispose(): void;
}

/** The circle as a child of `parent`, hidden until the first `place`.
 *  `fixed`: positioned against the window (client px), above the page; else
 *  against `parent`. */
export function createInkCursor(parent: HTMLElement, fixed: boolean): InkCursor {
  const el = document.createElement("div");
  el.className = fixed ? "ink-cursor ink-cursor--fixed" : "ink-cursor";
  el.hidden = true;
  parent.appendChild(el);

  let shown = false;
  let tiny = false;
  /** the laid-out diameter; -1 = nothing written yet */
  let laid = -1;
  let disposed = false;

  const hide = (): void => {
    if (disposed || !shown) return;
    shown = false;
    el.hidden = true;
  };

  return {
    el,
    get shown() {
      return shown;
    },
    place(x: number, y: number, d: number): void {
      if (disposed) return;
      if (!(d > 0) || !Number.isFinite(x) || !Number.isFinite(y)) {
        hide();
        return;
      }
      const small = d < CURSOR_TINY_CSS;
      const D = small ? TINY_BOX_CSS : Math.min(d, CURSOR_MAX_CSS);
      if (D !== laid) {
        laid = D;
        el.style.width = `${D}px`;
        el.style.height = `${D}px`;
      }
      if (small !== tiny) {
        tiny = small;
        el.classList.toggle("ink-cursor--tiny", small);
      }
      el.style.transform = `translate(${x - D / 2}px, ${y - D / 2}px)`;
      if (!shown) {
        shown = true;
        el.hidden = false;
      }
    },
    hide,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      shown = false;
      el.remove();
    },
  };
}
