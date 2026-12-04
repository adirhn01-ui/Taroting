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

/** The field label over the list: the word the Shapes tool uses for its kind. */
export const CUT_SHAPE_LABEL = "Shape";

// Line icons in the cut-out icon's style (dashed outlines), kept here rather
// than in the editors' icon modules: those load with every editor, these only
// once Cut out is picked.
const DASH = 'stroke-dasharray="2 2.5"';
const ICON_PATHS: Readonly<Record<CutShapeKind, string>> = {
  rect: `<rect x="4" y="4" width="16" height="16" rx="1" ${DASH}/>`,
  ellipse: `<ellipse cx="12" cy="12" rx="9" ry="7" ${DASH}/>`,
  lasso: `<path d="M5 12c-1-4 3-8 8-8s7 3 6 7-5 7-9 7-4-3-5-6z" ${DASH}/>`,
  polygon: `<path d="M12 3l8.5 6.2-3.2 10.3H6.7L3.5 9.2z" ${DASH}/>`,
};
const iconSvg = (k: CutShapeKind): string =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[k]}</svg>`;

/** A row's tooltip: "Lasso: draw around what you want. It closes when you let go." */
export function cutShapeTitle(c: { label: string; how: string }): string {
  return `${c.label}: ${c.how.charAt(0).toLowerCase()}${c.how.slice(1)}`;
}

interface Row {
  id: CutShapeKind;
  btn: HTMLButtonElement;
}

/** The chooser: the four shapes as the Brush preset list, then one note on
 *  how to use the chosen one. Arrows move and pick (wrapping); Space or Enter
 *  on a row picks it; a mouse click picks and lets go of focus, so Space
 *  stays the pan key. */
export function mountCutShapeChooser(host: CutShapeChooserHost): InkControl {
  const offs: (() => void)[] = [];
  const on = (t: EventTarget, type: string, fn: (e: Event) => void): void => {
    t.addEventListener(type, fn);
    offs.push(() => t.removeEventListener(type, fn));
  };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const root = el("div", "ink-panel cut-shape");
  const field = el("div", "field insp-field");
  field.appendChild(el("label", undefined, CUT_SHAPE_LABEL));
  const list = el("div", "ink-presets");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", CUT_SHAPE_LABEL);
  const rows: Row[] = [];
  for (const c of CUT_SHAPE_CHOICES) {
    const btn = el("button", "ink-preset");
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.setAttribute("data-shape", c.id);
    btn.setAttribute("aria-label", c.label);
    btn.title = cutShapeTitle(c);
    const ico = el("span", "cut-shape__icon");
    ico.innerHTML = iconSvg(c.id); // fixed markup from this file, never user text
    btn.append(ico, el("span", "ink-preset__name", c.label));
    list.appendChild(btn);
    rows.push({ id: c.id, btn });
    on(btn, "click", (e) => {
      if ((e as MouseEvent).detail > 0) btn.blur();
      pick(c.id);
    });
  }
  on(list, "keydown", (e) => {
    const k = (e as KeyboardEvent).key;
    const dir = k === "ArrowDown" || k === "ArrowRight" ? 1 : k === "ArrowUp" || k === "ArrowLeft" ? -1 : 0;
    if (dir === 0) return;
    e.preventDefault();
    const i = rows.findIndex((r) => r.id === host.read());
    const next = rows[(i + dir + rows.length) % rows.length]!;
    pick(next.id);
    next.btn.focus();
  });
  field.appendChild(list);
  const note = el("div", "insp-note");
  root.append(field, note);

  const pick = (k: CutShapeKind): void => {
    if (host.read() !== k) host.write(k);
    sync();
  };

  // What the DOM shows now, so sync() writes only what moved.
  let shown: CutShapeKind | null = null;
  function sync(): void {
    const k = host.read();
    if (k === shown) return;
    shown = k;
    for (const r of rows) {
      const isOn = r.id === k;
      r.btn.setAttribute("aria-checked", String(isOn));
      r.btn.tabIndex = isOn ? 0 : -1;
      r.btn.classList.toggle("ink-preset--on", isOn);
    }
    note.textContent = CUT_SHAPE_CHOICES.find((c) => c.id === k)?.how ?? "";
  }
  sync();

  return {
    el: root,
    sync,
    dispose(): void {
      for (const f of offs.splice(0)) f();
      root.remove();
    },
  };
}
