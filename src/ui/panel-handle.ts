// The side-panel handles (0.9.6): a zero-width slot beside each side panel
// holding one slim button, in all three editors. See panel-handle.css.
import "./panel-handle.css";

export type PanelSide = "left" | "right";

export interface PanelEdgeSpec {
  side: PanelSide;
  /** the handle's element id, a constant of the calling editor */
  id: string;
  /** the id of the panel it shows and hides (aria-controls) */
  controls: string;
}

const ID_RE = /^[a-z][a-z0-9-]*$/;

function checked(spec: PanelEdgeSpec): PanelEdgeSpec {
  // the ids reach markup: only the editors' own constants are accepted
  if ((spec.side !== "left" && spec.side !== "right") || !ID_RE.test(spec.id) || !ID_RE.test(spec.controls)) {
    throw new Error(`Bad panel handle: ${spec.id}`);
  }
  return spec;
}

/** The slot and its handle as markup, for editors that build their frame from
 *  an innerHTML template (video, image). No style attribute (the packaged CSP
 *  refuses inline styles). Painted by paintPanelHandle. */
export function panelEdgeHtml(spec: PanelEdgeSpec): string {
  const { side, id, controls } = checked(spec);
  return (
    `<div class="panel-edge panel-edge--${side}">` +
    `<button type="button" class="panel-handle panel-handle--${side}" id="${id}" aria-controls="${controls}" aria-pressed="true"></button>` +
    `</div>`
  );
}

/** The same, built as nodes (the PDF shell builds its frame with el()). */
export function panelEdge(spec: PanelEdgeSpec): { slot: HTMLElement; handle: HTMLButtonElement } {
  const { side, id, controls } = checked(spec);
  const slot = document.createElement("div");
  slot.className = `panel-edge panel-edge--${side}`;
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = `panel-handle panel-handle--${side}`;
  handle.id = id;
  handle.setAttribute("aria-controls", controls);
  handle.setAttribute("aria-pressed", "true");
  slot.appendChild(handle);
  return { slot, handle };
}

/** Paint a handle for its panel's state. `chord` is the live binding already
 *  through normalizeChord ("" when unbound). */
export function paintPanelHandle(btn: HTMLButtonElement, open: boolean, what: string, chord: string): void {
  const label = `${open ? "Hide" : "Show"} ${what}`;
  btn.setAttribute("aria-pressed", open ? "true" : "false");
  btn.setAttribute("aria-label", label);
  btn.title = chord ? `${label} (${chord})` : label;
  btn.classList.toggle("panel-handle--closed", !open);
}

/** A press never takes focus (a field being typed into keeps its caret); a
 *  pointer click leaves the handle unfocused (a focused button would take the
 *  next Space, hold to pan), even when focus was inside the panel it closes:
 *  the toggle hands focus to the handle as the panel goes, so the blur comes
 *  after it. A keyboard press keeps focus. The listeners die with the
 *  element. */
export function bindPanelHandle(btn: HTMLButtonElement, toggle: () => void): void {
  btn.addEventListener("mousedown", (e) => e.preventDefault());
  btn.addEventListener("click", (e) => {
    toggle();
    if (e.detail > 0) btn.blur();
  });
}
