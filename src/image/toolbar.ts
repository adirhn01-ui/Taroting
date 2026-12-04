// The image editor's tool row: the tools, their colour and size controls, and
// the ruler toggle. Writes `ctx.tools` (and the recent ink colours in
// Settings); never touches the project.
//
// Built from the video editor's own pieces so it reads as the same app: the
// transport row's `btn btn--ghost btn--icon btn--sm` buttons with `btn--on`,
// the monitor-volume flyout for the size pop-up, the Settings colour swatch
// ring, `select--sm`, and the shared colour picker (with its screen eyedropper).
//
// ONE BRUSH. Pen, Pencil and Marker are presets of one Brush button: it shows
// the preset in hand (its icon and title) and is pressed while any of them is
// the tool. P / B / H pick a preset straight away; a click on the Brush picks
// the last one used, and a second click opens its pop-up. The pop-up (also
// behind the size button) holds the shared Brush, Eraser or Shapes panel
// (ink/ink-panel.ts), built when it opens and gone when it closes; the Text
// tool keeps its plain size slider there.
//
// IDEMPOTENT PAINT. Every store notification funnels into `paint()`, which
// compares against what it last wrote and touches the DOM only where a value
// actually flipped — a colour-picker drag re-notifies the tool store every
// frame, and that must not rewrite six buttons' attributes each time. The
// titles carry the LIVE chord ("Brush: Pen (P)"), re-read when Settings change.
//
// CUT OUT (0.9.7). The last button. A click picks the tool AND opens the
// pop-up with the four shapes (Rectangle, Ellipse, Lasso, Polygon); a second
// click closes it. C picks the tool with the remembered shape and opens
// nothing. Cut out has no size: the size button hides while it is the tool,
// and the pop-up opens on its own. The chooser is imported the first time the
// pop-up opens for it, never at start-up.

import type { ActionId, CutShapeKind, InkKind, ShapeKind } from "../core/types";
import { describeError } from "../core/ipc";
import { blockShortcuts } from "../core/shortcuts";
import { normalizeHexColor, settingsStore, updateSettings } from "../core/session";
import { fillable } from "../core/shape-look";
import { BASE_INK_COLORS, inkPresets, pushRecentColor, withRecent } from "../ui/color-button";
import type { ColorPickerHandle } from "../ui/color-picker";
import { toast } from "../ui/toast";
import type { ImageEditorCtx } from "./context";
import { imgIcon, type ImgIconName } from "./icons";
import { clampBrushOpacity, isInkKind, isSmoothingLevel, pressureFor } from "./ink/brush";
import {
  PART_TITLE,
  WHOLE_TITLE,
  mountBrushPanel,
  mountEraserPanel,
  mountShapePanel,
  type BrushPanelPatch,
  type BrushPanelState,
  type InkControl,
  type ShapePanelHost,
} from "./ink/ink-panel";
import { toggleRuler } from "./ink/ruler";
import { clampInkSize, inkDotDiameter } from "./ink/sizes";
import { mountFontPicker } from "../fonts";
import { drawingTarget } from "./layers";
import { DEFAULT_TOOL_STATE, SIZE_MAX, SIZE_MIN, withTool, type ToolId, type ToolState } from "./tool-state";
import "./toolbar.css";

// The shelf lives with the shared colour button: every editor offers the same.
export { BASE_INK_COLORS, inkPresets, withRecent };

type ColorKey = keyof ToolState["colors"];
type SizeKey = keyof ToolState["sizes"];
/** What a picker edits: a tool's colour, or the next shape's fill. */
type PickKey = ColorKey | "fill";
/** A button on the row: a tool, or the Brush that stands for the presets. */
type RowTool = ToolId | "brush";
/** Which panel the size pop-up shows. */
type Family = "brush" | "eraser" | "shape" | "text" | "cutout";
type ChooserModule = typeof import("./ink/cut-shape-panel");

const TOOLS: readonly { id: RowTool; action: ActionId | null; label: string; icon: ImgIconName }[] = [
  { id: "select", action: "imgSelect", label: "Select", icon: "select" },
  // its title and icon follow the preset in hand (paint)
  { id: "brush", action: null, label: "Brush", icon: "pen" },
  { id: "eraser", action: "imgEraser", label: "Eraser", icon: "eraser" },
  { id: "shape", action: "imgShape", label: "Shapes", icon: "shapes" },
  { id: "text", action: "imgText", label: "Text", icon: "text" },
  // last, as in the PDF editor's row; C is the one Cut out key of both editors
  { id: "cutout", action: "pdfCutOut", label: "Cut out", icon: "cutout" },
];

const PRESET_LABEL: Readonly<Record<InkKind, string>> = { pen: "Pen", pencil: "Pencil", marker: "Marker" };
const PRESET_ACTION: Readonly<Record<InkKind, ActionId>> = { pen: "imgPen", pencil: "imgPencil", marker: "imgMarker" };

const COLOR_LABELS: Record<ColorKey, string> = { pen: "Pen", pencil: "Pencil", marker: "Marker", shape: "Line", text: "Text" };
export const FILL_LABEL = "Fill color";
/** The no-fill choice, named as the PDF editor names it beside Fill. */
export const FILL_NONE_LABEL = "None";
/** What the fill picker opens on while there is no fill. */
const FILL_DEFAULT = "#ffffff";

const FAMILY_TITLE: Readonly<Record<Exclude<Family, "text" | "cutout">, string>> = {
  brush: "Brush settings",
  eraser: "Eraser settings",
  shape: "Shape settings",
};

const SHAPES: readonly { id: ShapeKind; label: string }[] = [
  { id: "line", label: "Line" },
  { id: "rect", label: "Rectangle" },
  { id: "ellipse", label: "Ellipse" },
  { id: "arrow", label: "Arrow" },
];

export const HINT_NOTHING_TO_ERASE = "Nothing to erase on this layer.";

/** The Brush preset in hand: the tool while it is one, else the one the
 *  Brush button picks next. A state written with `tool: "pencil"` and no
 *  `brush` still reads as the Pencil. */
export function presetOf(s: ToolState): InkKind {
  if (isInkKind(s.tool)) return s.tool;
  return isInkKind(s.brush) ? s.brush : "pen";
}

/** `s` with a Brush panel change applied to the preset in hand (Smoothing is
 *  one value for the whole Brush). `s` itself when nothing changes. */
export function applyBrushPatch(s: ToolState, p: BrushPanelPatch): ToolState {
  if ("preset" in p) return isInkKind(p.preset) ? withTool(s, p.preset) : s;
  const k = presetOf(s);
  if ("size" in p) {
    const v = clampInkSize(p.size);
    return s.sizes[k] === v ? s : { ...s, sizes: { ...s.sizes, [k]: v } };
  }
  if ("opacity" in p) {
    const v = clampBrushOpacity(p.opacity);
    return s.opacity[k] === v ? s : { ...s, opacity: { ...s.opacity, [k]: v } };
  }
  if ("pressure" in p) {
    const v = pressureFor(k, p.pressure);
    return s.pressure[k] === v ? s : { ...s, pressure: { ...s.pressure, [k]: v } };
  }
  if (!isSmoothingLevel(p.smoothing) || s.smoothing === p.smoothing) return s;
  return { ...s, smoothing: p.smoothing };
}

/** `s` with a Shapes panel change applied. `s` itself when nothing changes. */
export function applyShapePatch(s: ToolState, p: Parameters<ShapePanelHost["write"]>[0]): ToolState {
  if ("size" in p) {
    const v = clampInkSize(p.size);
    return s.sizes.shape === v ? s : { ...s, sizes: { ...s.sizes, shape: v } };
  }
  if ("opacity" in p) {
    const v = Number.isFinite(p.opacity) ? Math.min(Math.max(p.opacity, 0), 1) : 1;
    return s.opacity.shape === v ? s : { ...s, opacity: { ...s.opacity, shape: v } };
  }
  if ("dashed" in p) return s.shapeDashed === p.dashed ? s : { ...s, shapeDashed: p.dashed === true };
  return s.shapeRounded === p.rounded ? s : { ...s, shapeRounded: p.rounded === true };
}

/** The Text tool's size slider is log-mapped (0..1000 → 1..200): the small
 *  sizes text lives at get most of the travel. */
const SLIDER_MAX = 1000;
export function sliderToSize(v: number): number {
  const t = Math.min(Math.max(v / SLIDER_MAX, 0), 1);
  return clampSize(Math.round(Math.exp(Math.log(SIZE_MIN) + t * (Math.log(SIZE_MAX) - Math.log(SIZE_MIN)))));
}
export function sizeToSlider(size: number): number {
  const s = clampSize(size);
  return Math.round(((Math.log(s) - Math.log(SIZE_MIN)) / (Math.log(SIZE_MAX) - Math.log(SIZE_MIN))) * SLIDER_MAX);
}
export function clampSize(v: number): number {
  return Number.isFinite(v) ? Math.min(Math.max(Math.round(v), SIZE_MIN), SIZE_MAX) : SIZE_MIN;
}
/** The Text tool's size dot: 3..16 css px, log-scaled like the slider. */
export function dotDiameter(size: number): number {
  return Math.round(3 + (13 * sizeToSlider(size)) / SLIDER_MAX);
}

function colorKeyOf(tool: ToolId): ColorKey | null {
  return tool === "pen" || tool === "pencil" || tool === "marker" || tool === "shape" || tool === "text" ? tool : null;
}
function sizeKeyOf(tool: ToolId): SizeKey | null {
  return tool === "select" || tool === "cutout" ? null : tool;
}
function familyOf(tool: ToolId): Family | null {
  if (isInkKind(tool)) return "brush";
  return tool === "eraser" || tool === "shape" || tool === "text" || tool === "cutout" ? tool : null;
}
/** Does the next shape take a fill? Rectangles and ellipses do. */
const fillShown = (s: ToolState): boolean => s.tool === "shape" && fillable(s.shape);

/** "Pen (P)", or just "Pen" when the action has no chord. */
function titled(label: string, chord: string | undefined): string {
  return chord ? `${label} (${chord})` : label;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

function iconButton(icon: ImgIconName, label: string): HTMLButtonElement {
  const b = el("button", "btn btn--ghost btn--icon btn--sm");
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.innerHTML = imgIcon(icon);
  return b;
}

export function mountToolbar(host: HTMLElement, ctx: ImageEditorCtx): { dispose(): void } {
  let disposed = false;
  const cleanup: (() => void)[] = [];
  const on = <T extends EventTarget>(t: T, type: string, fn: (e: Event) => void, opts?: boolean | AddEventListenerOptions): void => {
    t.addEventListener(type, fn, opts);
    cleanup.push(() => t.removeEventListener(type, fn, opts));
  };

  const row = el("div", "imged-toolbar");
  row.setAttribute("role", "toolbar");
  row.setAttribute("aria-label", "Drawing tools");

  /* ---------- tools ---------- */

  const toolBtns = new Map<RowTool, HTMLButtonElement>();
  for (const t of TOOLS) {
    const b = iconButton(t.icon, t.label);
    b.dataset.tool = t.id;
    toolBtns.set(t.id, b);
    row.appendChild(b);
    if (t.id === "brush" || t.id === "cutout") continue;
    const id = t.id;
    on(b, "click", () => {
      ctx.tools.update((s) => withTool(s, id));
      // A focused button treats Space as a click; Space is the pan key here.
      b.blur();
    });
  }
  const brushBtn = toolBtns.get("brush")!;
  on(brushBtn, "click", () => {
    brushBtn.blur();
    const s = ctx.tools.get();
    // Already drawing: a second click opens (or closes) the Brush pop-up.
    if (isInkKind(s.tool)) {
      if (flyoutOpen) closeFlyout();
      else openFlyout();
      return;
    }
    ctx.tools.update((st) => withTool(st, presetOf(st)));
  });
  const cutBtn = toolBtns.get("cutout")!;
  on(cutBtn, "click", (e) => {
    // detail 0: Enter or Space on the button, so the pop-up takes the focus
    const keyboard = (e as MouseEvent).detail === 0;
    cutBtn.blur();
    // Already cutting: the click opens (or closes) the shapes.
    if (ctx.tools.get().tool === "cutout") {
      if (flyoutOpen || wantChooser) closeFlyout();
      else openFlyout(keyboard);
      return;
    }
    ctx.tools.update((st) => withTool(st, "cutout"));
    // Another tool's pop-up may still be open (a press on this button is not
    // "outside"): the shapes take its place.
    closeFlyout();
    openFlyout(keyboard);
  });
  row.appendChild(separator());

  const rulerBtn = iconButton("ruler", "Ruler");
  row.appendChild(rulerBtn);
  on(rulerBtn, "click", () => {
    toggleRuler(ctx);
    rulerBtn.blur();
  });
  row.appendChild(separator());

  /* ---------- colour ---------- */

  const swatchBtn = el("button", "btn btn--ghost btn--icon btn--sm imged-swatch-btn");
  swatchBtn.type = "button";
  swatchBtn.setAttribute("aria-haspopup", "dialog");
  const swatch = el("span", "imged-swatch");
  swatchBtn.appendChild(swatch);
  row.appendChild(swatchBtn);

  // The next shape's fill: "None", then the fill colour (rect and ellipse).
  const fillNone = el("button", "btn btn--ghost btn--icon btn--sm imged-fill-none");
  fillNone.type = "button";
  fillNone.title = FILL_NONE_LABEL;
  fillNone.setAttribute("aria-label", FILL_NONE_LABEL);
  fillNone.appendChild(el("span", "imged-swatch imged-swatch--none"));
  const fillBtn = el("button", "btn btn--ghost btn--icon btn--sm imged-swatch-btn imged-fill-btn");
  fillBtn.type = "button";
  fillBtn.title = FILL_LABEL;
  fillBtn.setAttribute("aria-label", FILL_LABEL);
  fillBtn.setAttribute("aria-haspopup", "dialog");
  const fillFace = el("span", "imged-swatch");
  fillBtn.appendChild(fillFace);
  row.append(fillNone, fillBtn);
  on(fillNone, "click", () => {
    fillNone.blur();
    ctx.tools.update((s) => (s.shapeFill === null ? s : { ...s, shapeFill: null }));
  });

  let picker: ColorPickerHandle | null = null;
  /** What the open picker edits: its previews write THAT key, so the picker
   *  closes the moment the row stops showing it. */
  let pickerKey: PickKey | null = null;
  let unregisterPicker: (() => void) | null = null;
  let pickerLoading = false;

  const setPick = (key: PickKey, hex: string): void => {
    const c = normalizeHexColor(hex, "");
    if (c === "") return;
    if (key === "fill") ctx.tools.update((s) => (s.shapeFill === c ? s : { ...s, shapeFill: c }));
    else ctx.tools.update((s) => (s.colors[key] === c ? s : { ...s, colors: { ...s.colors, [key]: c } }));
  };
  /** Is `key` still what the row shows for `s`? */
  const pickValid = (key: PickKey | null, s: ToolState): boolean =>
    key === "fill" ? fillShown(s) : key !== null && colorKeyOf(s.tool) === key;

  const openPicker = (anchor: HTMLElement, key: PickKey): void => {
    if (picker) {
      picker.close();
      return;
    }
    if (pickerLoading) return;
    const s0 = ctx.tools.get();
    const opened = key === "fill" ? (s0.shapeFill ?? FILL_DEFAULT) : s0.colors[key];
    // With None on, the picker opens on white but nothing is filled yet:
    // closing it without a pick must leave None on.
    const openedNone = key === "fill" && s0.shapeFill === null;
    let lastPreview: string | null = null;
    pickerLoading = true;
    import("../ui/color-picker")
      .then(({ openColorPicker }) => {
        pickerLoading = false;
        // The tool changed while the chunk loaded: the click was for a colour
        // the row no longer shows.
        if (disposed || picker || !pickValid(key, ctx.tools.get())) return;
        const handle = openColorPicker({
          anchor,
          value: opened,
          defaultValue: key === "fill" ? FILL_DEFAULT : DEFAULT_TOOL_STATE.colors[key],
          label: key === "fill" ? FILL_LABEL : `${COLOR_LABELS[key]} color`,
          presets: inkPresets(settingsStore.get().inkColors),
          onPreview: (hex) => {
            lastPreview = normalizeHexColor(hex, "");
            setPick(key, hex);
          },
          onCommit: (hex) => {
            // The picker reports a cancel (Escape, a click outside, the button
            // again) as the colour it opened on. Opened from None, that is
            // white with no white preview before it: go back to None.
            if (openedNone && normalizeHexColor(hex, "") === FILL_DEFAULT && lastPreview !== FILL_DEFAULT) {
              ctx.tools.update((s) => (s.shapeFill === null ? s : { ...s, shapeFill: null }));
              return;
            }
            setPick(key, hex);
            // Escape commits the colour the picker opened on: not a new pick.
            if (normalizeHexColor(hex, "") !== normalizeHexColor(opened, "")) pushRecentColor(hex);
          },
          onClose: () => {
            if (picker === handle) {
              picker = null;
              pickerKey = null;
            }
            unregisterPicker?.();
            unregisterPicker = null;
          },
        });
        picker = handle;
        pickerKey = key;
        unregisterPicker = ctx.registerOverlay(() => handle.close());
      })
      .catch((e: unknown) => {
        pickerLoading = false;
        toast.error("Couldn't open the color picker.", { detail: describeError(e), op: "Image editor" });
      });
  };

  on(swatchBtn, "click", () => {
    swatchBtn.blur();
    if (picker) {
      picker.close();
      return;
    }
    const key = colorKeyOf(ctx.tools.get().tool);
    if (key) openPicker(swatchBtn, key);
  });
  on(fillBtn, "click", () => {
    fillBtn.blur();
    if (picker) {
      picker.close();
      return;
    }
    if (fillShown(ctx.tools.get())) openPicker(fillBtn, "fill");
  });

  /* ---------- size and the tool pop-up ---------- */

  const sizeWrap = el("div", "imged-brush");
  const sizeBtn = el("button", "btn btn--ghost btn--icon btn--sm imged-brush__btn");
  sizeBtn.type = "button";
  sizeBtn.setAttribute("aria-haspopup", "true");
  sizeBtn.setAttribute("aria-expanded", "false");
  const dot = el("span", "imged-brush__dot");
  sizeBtn.appendChild(dot);
  const flyout = el("div", "imged-brush__flyout");
  flyout.hidden = true;
  // The Text tool's own row: its size is screen px, 1..200, as before.
  const textRow = el("div", "imged-brush__text");
  const slider = el("input", "slider imged-brush__slider");
  slider.type = "range";
  slider.min = "0";
  slider.max = String(SLIDER_MAX);
  slider.step = "1";
  slider.setAttribute("aria-label", "Text size");
  const num = el("input", "input imged-brush__num mono");
  num.type = "number";
  num.min = String(SIZE_MIN);
  num.max = String(SIZE_MAX);
  num.step = "1";
  num.setAttribute("aria-label", "Text size in pixels");
  const unit = el("span", "imged-brush__unit");
  unit.textContent = "px";
  textRow.append(slider, num, unit);
  flyout.appendChild(textRow);
  sizeWrap.append(sizeBtn, flyout);
  row.appendChild(sizeWrap);

  const setTextSize = (v: number): void => {
    const s = clampSize(v);
    ctx.tools.update((st) => (st.sizes.text === s ? st : { ...st, sizes: { ...st.sizes, text: s } }));
  };

  let flyoutOpen = false;
  /** the family the open pop-up shows */
  let flyoutFam: Family | null = null;
  let panel: InkControl | null = null;
  let releaseKeys: (() => void) | null = null;
  let unregisterFlyout: (() => void) | null = null;

  /** The Brush panel reads one object per tool state: its sync calls read()
   *  several times, and a state that did not change needs no new one. */
  let brushReadOf: ToolState | null = null;
  let brushRead: BrushPanelState | null = null;
  const readBrush = (): BrushPanelState => {
    const s = ctx.tools.get();
    if (s !== brushReadOf || !brushRead) {
      brushReadOf = s;
      brushRead = {
        preset: presetOf(s),
        colors: { pen: s.colors.pen, pencil: s.colors.pencil, marker: s.colors.marker },
        sizes: { pen: s.sizes.pen, pencil: s.sizes.pencil, marker: s.sizes.marker },
        opacity: s.opacity,
        pressure: s.pressure,
        smoothing: s.smoothing,
      };
    }
    return brushRead;
  };

  /* Cut out's shapes: the shared chooser, loaded on the first open. */
  let chooserMod: ChooserModule | null = null;
  let chooserLoading = false;
  /** an open was asked for while the chooser loads; a close clears it */
  let wantChooser = false;
  let wantFocus = false;

  const writeCutShape = (k: CutShapeKind): void => {
    ctx.tools.update((s) => (s.cutShape === k ? s : { ...s, cutShape: k }));
    // one shape for both editors, remembered across restarts
    void updateSettings({ cutShape: k }).catch((e: unknown) =>
      toast.error("Couldn't remember the tool settings.", { detail: describeError(e), op: "Settings", title: "Save" }),
    );
  };

  const buildChooser = (m: ChooserModule): InkControl => {
    const c = m.mountCutShapeChooser({ read: () => ctx.tools.get().cutShape, write: writeCutShape });
    // A pick closes the pop-up: a click on a row (the row has picked by the
    // time the click reaches here). Arrow keys pick without closing.
    const onClick = (e: Event): void => {
      const t = e.target as Element | null;
      if (!t || typeof t.closest !== "function" || !t.closest(".ink-preset")) return;
      const keyboard = (e as MouseEvent).detail === 0;
      closeFlyout();
      if (keyboard) cutBtn.focus();
    };
    c.el.addEventListener("click", onClick);
    return {
      el: c.el,
      sync: c.sync,
      dispose: () => {
        c.el.removeEventListener("click", onClick);
        c.dispose();
      },
    };
  };

  const buildPanel = (fam: Exclude<Family, "text">): InkControl => {
    if (fam === "cutout") return buildChooser(chooserMod!);
    if (fam === "brush") {
      return mountBrushPanel({
        unit: "px",
        grain: true,
        pdf: false,
        read: readBrush,
        write: (p) => ctx.tools.update((s) => applyBrushPatch(s, p)),
        chord: (k) => settingsStore.get().shortcuts[PRESET_ACTION[k]],
      });
    }
    if (fam === "eraser") {
      // Whole / Part stay on the row, beside the hint they explain.
      return mountEraserPanel({
        unit: "px",
        withMode: false,
        read: () => ({ size: ctx.tools.get().sizes.eraser, mode: ctx.tools.get().eraserMode }),
        write: (p) => {
          if ("size" in p) {
            const v = clampInkSize(p.size);
            ctx.tools.update((s) => (s.sizes.eraser === v ? s : { ...s, sizes: { ...s.sizes, eraser: v } }));
          } else ctx.tools.update((s) => (s.eraserMode === p.mode ? s : { ...s, eraserMode: p.mode === "pixel" ? "pixel" : "stroke" }));
        },
        note: () => null,
      });
    }
    return mountShapePanel({
      unit: "px",
      read: () => {
        const s = ctx.tools.get();
        return { kind: s.shape, size: s.sizes.shape, opacity: s.opacity.shape, dashed: s.shapeDashed, rounded: s.shapeRounded };
      },
      write: (p) => ctx.tools.update((s) => applyShapePatch(s, p)),
    });
  };

  const disposePanel = (): void => {
    panel?.dispose();
    panel = null;
  };

  /** Show `fam`'s content in the pop-up: the Text row, or that family's panel
   *  (built when the family changes; a preset switch only syncs it). */
  const showContent = (fam: Family): void => {
    const isText = fam === "text";
    if (textRow.hidden === isText) textRow.hidden = !isText;
    flyout.classList.toggle("imged-brush__flyout--panel", !isText);
    if (isText) disposePanel();
    else if (panel && flyoutFam === fam) panel.sync();
    else {
      disposePanel();
      panel = buildPanel(fam);
      flyout.appendChild(panel.el);
    }
    flyoutFam = fam;
  };

  const onDocPointerDown = (e: Event): void => {
    const t = e.target as Node;
    // The Brush and Cut out buttons toggle the pop-up themselves: a press on
    // one is not "outside".
    if (!sizeWrap.contains(t) && !brushBtn.contains(t) && !cutBtn.contains(t)) closeFlyout();
  };
  /** Close by a key inside the pop-up; focus goes back to the button it
   *  opened from (the size button is hidden under Cut out). */
  const closeFromKey = (): void => {
    const cut = flyoutFam === "cutout";
    closeFlyout();
    (cut ? cutBtn : sizeBtn).focus();
  };
  // A mouse click on a preset or on More blurs that button, so focus lands on
  // the page and the pop-up's own Escape never hears the key, while the
  // shortcuts it holds stay off. The document hears it instead. Bubble phase:
  // a picker opened from the pop-up takes its Escape first and stops it.
  const onDocKeyDown = (e: Event): void => {
    const k = e as KeyboardEvent;
    if (k.key !== "Escape" || k.defaultPrevented) return;
    k.preventDefault();
    const a = document.activeElement;
    const refocus = !a || a === document.body || sizeWrap.contains(a);
    const cut = flyoutFam === "cutout";
    closeFlyout();
    // Cut out's button is never where focus was: only a key inside the
    // pop-up sends it back there.
    if (cut) {
      if (a && sizeWrap.contains(a)) cutBtn.focus();
    } else if (refocus) sizeBtn.focus();
  };
  const openFlyout = (focusChoice = false): void => {
    if (flyoutOpen) return;
    const fam = familyOf(ctx.tools.get().tool);
    if (!fam) return;
    if (fam === "cutout" && !chooserMod) {
      // Opens when the chooser arrives, if nothing closed it meanwhile.
      wantChooser = true;
      wantFocus = focusChoice;
      if (chooserLoading) return;
      chooserLoading = true;
      import("./ink/cut-shape-panel").then(
        (m) => {
          chooserLoading = false;
          chooserMod = m;
          if (!wantChooser || disposed || ctx.tools.get().tool !== "cutout") return;
          wantChooser = false;
          openFlyout(wantFocus);
        },
        () => {
          // the tool still cuts with the remembered shape
          chooserLoading = false;
          wantChooser = false;
        },
      );
      return;
    }
    flyoutOpen = true;
    showContent(fam);
    flyout.hidden = false;
    sizeBtn.setAttribute("aria-expanded", "true");
    // The flyout owns the keyboard while open: its range input answers arrows,
    // and no tool chord fires behind it.
    releaseKeys = blockShortcuts();
    unregisterFlyout = ctx.registerOverlay(closeFlyout);
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onDocKeyDown);
    if (fam === "cutout") {
      // a mouse click leaves focus alone (Space stays the pan key); a key
      // press on the button lands on the shape in hand
      if (focusChoice) panel?.el.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
      return;
    }
    // Straight to the size: arrows adjust it at once.
    const range = panel ? panel.el.querySelector<HTMLElement>('input[type="range"]') : slider;
    range?.focus();
  };
  const closeFlyout = (): void => {
    wantChooser = false;
    if (!flyoutOpen) return;
    flyoutOpen = false;
    flyout.hidden = true;
    sizeBtn.setAttribute("aria-expanded", "false");
    // Nothing of the panel outlives the pop-up (its sample canvases included).
    disposePanel();
    flyoutFam = null;
    releaseKeys?.();
    releaseKeys = null;
    const un = unregisterFlyout;
    unregisterFlyout = null;
    un?.();
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onDocKeyDown);
  };
  cleanup.push(closeFlyout);

  on(sizeBtn, "click", () => {
    if (flyoutOpen) {
      closeFlyout();
      sizeBtn.blur();
    } else openFlyout();
  });
  on(flyout, "keydown", (e) => {
    const k = e as KeyboardEvent;
    const t = k.target as HTMLInputElement | null;
    // Enter finishes a typed or slid size; on "More", a select or a preset it
    // is that control's own key.
    const field = !!t && String(t.tagName).toUpperCase() === "INPUT" && (t.type === "range" || t.type === "number");
    if (k.key === "Escape" || (k.key === "Enter" && field)) {
      k.preventDefault();
      k.stopPropagation();
      closeFromKey();
    }
  });
  on(sizeWrap, "focusout", (e) => {
    const next = (e as FocusEvent).relatedTarget as Node | null;
    // null = focus went nowhere in particular (a click on the stage, a blur()):
    // the outside-pointer rule closes those. Only focus moving to another
    // control closes it here (the Brush and Cut out buttons toggle it on their
    // own click).
    if (next && !sizeWrap.contains(next) && next !== brushBtn && next !== cutBtn) closeFlyout();
  });
  on(slider, "input", () => {
    const v = sliderToSize(Number(slider.value));
    num.value = String(v);
    setTextSize(v);
  });
  on(num, "input", () => {
    const raw = Number(num.value);
    if (num.value === "" || !Number.isFinite(raw)) return;
    const v = clampSize(raw);
    slider.value = String(sizeToSlider(v));
    setTextSize(v);
  });
  const settleNum = (): void => {
    num.value = String(ctx.tools.get().sizes.text);
  };
  on(num, "change", settleNum);
  on(num, "blur", settleNum);

  /* ---------- eraser mode, shape kind, hint ---------- */

  const seg = el("div", "imged-seg");
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "Erase");
  const strokeBtn = el("button", "btn btn--sm");
  strokeBtn.type = "button";
  strokeBtn.textContent = "Whole";
  strokeBtn.title = WHOLE_TITLE;
  const pixelBtn = el("button", "btn btn--sm");
  pixelBtn.type = "button";
  pixelBtn.textContent = "Part";
  pixelBtn.title = PART_TITLE;
  seg.append(strokeBtn, pixelBtn);
  row.appendChild(seg);
  on(strokeBtn, "click", () => {
    ctx.tools.update((s) => (s.eraserMode === "stroke" ? s : { ...s, eraserMode: "stroke" }));
    strokeBtn.blur();
  });
  on(pixelBtn, "click", () => {
    ctx.tools.update((s) => (s.eraserMode === "pixel" ? s : { ...s, eraserMode: "pixel" }));
    pixelBtn.blur();
  });

  const shapeSel = el("select", "select select--sm imged-shape");
  shapeSel.setAttribute("aria-label", "Shape");
  shapeSel.title = "Shape";
  for (const s of SHAPES) {
    const o = el("option");
    o.value = s.id;
    o.textContent = s.label;
    shapeSel.appendChild(o);
  }
  row.appendChild(shapeSel);
  on(shapeSel, "change", () => {
    const v = shapeSel.value as ShapeKind;
    if (!SHAPES.some((s) => s.id === v)) return;
    ctx.tools.update((s) => (s.shape === v ? s : { ...s, shape: v }));
  });

  // The Text tool's font, for the next text placed. A press on it keeps an
  // open text open (the picker is a styling surface), and a pick restyles
  // that text too: the font the row shows is the one being typed in.
  const fontWrap = el("div", "imged-fontpick");
  const fontPicker = mountFontPicker(fontWrap, {
    value: () => ctx.tools.get().font,
    onPick: (v) => {
      ctx.tools.update((s) => ({ ...s, font: v.fontId === undefined ? { legacy: v.legacy } : { legacy: v.legacy, fontId: v.fontId } }));
      const open = ctx.textEdit?.get() ?? null;
      if (open) {
        open.restyle({ font: v });
        open.refocus();
      }
    },
  });
  cleanup.push(() => fontPicker.dispose());
  row.appendChild(fontWrap);

  const hint = el("span", "imged-hint");
  hint.textContent = HINT_NOTHING_TO_ERASE;
  row.appendChild(hint);

  host.appendChild(row);

  /* ---------- paint (writes only what flipped) ---------- */

  const shown = {
    pressed: new Map<RowTool, boolean>(),
    preset: null as InkKind | null,
    titles: new Map<HTMLElement, string>(),
    labels: new Map<HTMLElement, string>(),
    ruler: null as boolean | null,
    colorVisible: null as boolean | null,
    color: "",
    fillVisible: null as boolean | null,
    /** undefined = never painted; null = no fill */
    fill: undefined as string | null | undefined,
    sizeVisible: null as boolean | null,
    sizeBtnHidden: null as boolean | null,
    size: "",
    eraserVisible: null as boolean | null,
    eraserMode: "",
    shapeVisible: null as boolean | null,
    shape: "",
    fontVisible: null as boolean | null,
    hint: null as boolean | null,
  };

  const setTitle = (b: HTMLElement, t: string): void => {
    if (shown.titles.get(b) === t) return;
    shown.titles.set(b, t);
    b.title = t;
  };
  const setLabel = (b: HTMLElement, t: string): void => {
    if (shown.labels.get(b) === t) return;
    shown.labels.set(b, t);
    b.setAttribute("aria-label", t);
  };
  const setHidden = (e: HTMLElement, hidden: boolean): void => {
    if (e.hidden !== hidden) e.hidden = hidden;
  };
  const setPressed = (b: HTMLElement, onState: boolean): void => {
    b.classList.toggle("btn--on", onState);
    b.setAttribute("aria-pressed", String(onState));
  };

  /** Pixel mode with no drawing layer to cut: the target would be a NEW layer. */
  const nothingToErase = (s: ToolState): boolean => {
    if (s.tool !== "eraser" || s.eraserMode !== "pixel") return false;
    try {
      return "create" in drawingTarget(ctx.session.project, ctx.selection.get());
    } catch {
      return false;
    }
  };

  const paint = (): void => {
    if (disposed) return;
    const s = ctx.tools.get();
    const chords = settingsStore.get().shortcuts;
    const preset = presetOf(s);

    for (const t of TOOLS) {
      const b = toolBtns.get(t.id)!;
      if (t.id === "brush") setTitle(b, titled(`Brush: ${PRESET_LABEL[preset]}`, chords[PRESET_ACTION[preset]]));
      else setTitle(b, titled(t.label, t.action ? chords[t.action] : undefined));
      const is = t.id === "brush" ? isInkKind(s.tool) : t.id === s.tool;
      if (shown.pressed.get(t.id) !== is) {
        shown.pressed.set(t.id, is);
        setPressed(b, is);
      }
    }
    // The Brush wears the preset in hand.
    if (shown.preset !== preset) {
      shown.preset = preset;
      brushBtn.innerHTML = imgIcon(preset);
    }
    setTitle(rulerBtn, titled("Ruler", chords.imgRuler));

    const rulerOn = s.ruler !== null;
    if (shown.ruler !== rulerOn) {
      shown.ruler = rulerOn;
      setPressed(rulerBtn, rulerOn);
    }

    const ck = colorKeyOf(s.tool);
    const colorVisible = ck !== null;
    if (shown.colorVisible !== colorVisible) {
      shown.colorVisible = colorVisible;
      setHidden(swatchBtn, !colorVisible);
    }
    if (ck) {
      const c = normalizeHexColor(s.colors[ck], "#000000");
      if (shown.color !== c) {
        shown.color = c;
        swatch.style.background = c;
      }
      setTitle(swatchBtn, `${COLOR_LABELS[ck]} color`);
    }

    const fillVisible = fillShown(s);
    if (shown.fillVisible !== fillVisible) {
      shown.fillVisible = fillVisible;
      setHidden(fillNone, !fillVisible);
      setHidden(fillBtn, !fillVisible);
    }
    if (fillVisible) {
      // the fill is kept while a line or arrow is chosen: shown again on return
      const f = s.shapeFill === null ? null : normalizeHexColor(s.shapeFill, "");
      if (shown.fill !== f) {
        shown.fill = f;
        fillFace.style.background = f ?? "";
        fillFace.classList.toggle("imged-swatch--none", f === null);
        setPressed(fillNone, f === null);
      }
    }
    // A tool switch (shortcut) with the picker open: a picker left editing the
    // pen while the swatch shows the marker would paint the wrong colour.
    if (picker && !pickValid(pickerKey, s)) picker.close();

    const sk = sizeKeyOf(s.tool);
    const fam = familyOf(s.tool);
    // Cut out has no size, but its shapes open in the same pop-up.
    const sizeVisible = fam !== null && (sk !== null || fam === "cutout");
    if (shown.sizeVisible !== sizeVisible) {
      shown.sizeVisible = sizeVisible;
      setHidden(sizeWrap, !sizeVisible);
    }
    if (!sizeVisible) closeFlyout();
    const sizeBtnHidden = fam === "cutout";
    if (shown.sizeBtnHidden !== sizeBtnHidden) {
      shown.sizeBtnHidden = sizeBtnHidden;
      // CSSOM, not `hidden`: .btn's own display would win over the attribute
      sizeBtn.style.display = sizeBtnHidden ? "none" : "";
    }
    // Into or out of Cut out with the pop-up open: its shapes and a size
    // panel are different pop-ups (each opens from its own button).
    if (flyoutOpen && (fam === "cutout") !== (flyoutFam === "cutout")) closeFlyout();
    if (sk && fam) {
      const isText = fam === "text";
      const size = isText ? clampSize(s.sizes.text) : clampInkSize(s.sizes[sk]);
      const key = `${isText ? "t" : "i"}${size}`;
      if (shown.size !== key) {
        shown.size = key;
        const d = isText ? dotDiameter(size) : inkDotDiameter(size);
        dot.style.width = `${d}px`;
        dot.style.height = `${d}px`;
        if (isText) {
          // Never fight the field the user is holding.
          if (document.activeElement !== slider) slider.value = String(sizeToSlider(size));
          if (document.activeElement !== num) num.value = String(size);
        }
      }
      const title = isText ? `Size: ${size} px` : FAMILY_TITLE[fam as Exclude<Family, "text" | "cutout">];
      setTitle(sizeBtn, title);
      setLabel(sizeBtn, title);
    }
    if (flyoutOpen && fam) {
      if (fam !== flyoutFam) showContent(fam);
      else panel?.sync();
    }

    const eraserVisible = s.tool === "eraser";
    if (shown.eraserVisible !== eraserVisible) {
      shown.eraserVisible = eraserVisible;
      setHidden(seg, !eraserVisible);
    }
    if (shown.eraserMode !== s.eraserMode) {
      shown.eraserMode = s.eraserMode;
      setPressed(strokeBtn, s.eraserMode === "stroke");
      setPressed(pixelBtn, s.eraserMode === "pixel");
    }

    const shapeVisible = s.tool === "shape";
    if (shown.shapeVisible !== shapeVisible) {
      shown.shapeVisible = shapeVisible;
      setHidden(shapeSel, !shapeVisible);
    }
    if (shown.shape !== s.shape) {
      shown.shape = s.shape;
      shapeSel.value = s.shape;
    }

    const fontVisible = s.tool === "text";
    if (shown.fontVisible !== fontVisible) {
      shown.fontVisible = fontVisible;
      setHidden(fontWrap, !fontVisible);
    }

    const showHint = nothingToErase(s);
    if (shown.hint !== showHint) {
      shown.hint = showHint;
      setHidden(hint, !showHint);
    }
  };

  // The hint depends on the project and the selection, but only matters in
  // pixel-erase mode; the project listener is a no-op otherwise.
  let lastTimeline = ctx.session.project.timeline;
  const unTools = ctx.tools.subscribe(paint);
  const unSel = ctx.selection.subscribe(paint);
  const unProject = ctx.session.store.subscribe((p) => {
    if (p.timeline === lastTimeline) return;
    lastTimeline = p.timeline;
    const s = ctx.tools.get();
    if (s.tool === "eraser" && s.eraserMode === "pixel") paint();
  });
  let lastShortcuts = settingsStore.get().shortcuts;
  const unSettings = settingsStore.subscribe((st) => {
    if (st.shortcuts === lastShortcuts) return;
    lastShortcuts = st.shortcuts;
    paint();
  });
  paint();

  return {
    dispose(): void {
      if (disposed) return;
      picker?.close();
      disposed = true;
      unTools();
      unSel();
      unProject();
      unSettings();
      for (const fn of cleanup) fn();
      row.remove();
    },
  };
}

function separator(): HTMLElement {
  const s = el("span", "imged-sep");
  s.setAttribute("aria-hidden", "true");
  return s;
}
