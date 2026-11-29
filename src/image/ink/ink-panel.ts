// The Brush, Eraser and Shapes option panels, shared by the image editor (in
// its tool-row pop-up) and the PDF editor (in its right panel), so both show
// the same controls, in the same order, with the same names. In SHARED_WITH_PDF.
//
// Pure DOM: no stores, no session, no settings. A host hands `read()` (the
// state to show) and `write(patch)` (a change the user made); the panel calls
// its own `sync()` after each write, and the host calls `sync()` again when its
// state changes from elsewhere (a shortcut, an undo). `sync()` writes the DOM
// only where a value moved and never touches the field being typed into, so it
// is cheap enough to run on every store notification.
//
// Built with createElement and the CSSOM only: the packaged app's CSP refuses
// style="…" attributes. The controls reuse the inspector's own classes
// (.field.insp-field, .insp-slider, .slider, .insp-num--twin, .select--sm,
// .switch, .insp-note), which both editors already load; ink-panel.css holds
// only what is new here.
//
// Nothing runs at rest: a panel exists only while its host shows it, and its
// three sample strokes are painted when it is built and when that preset's
// look changes.

import "./ink-panel.css";
import type { InkEraseMode, InkKind, PressureMode, ShapeKind, SmoothingLevel } from "../../core/types";
import { icon } from "../../ui/icons";
import { BRUSH_PRESETS, PRESSURE_LABEL, SMOOTHING_CHOICES, pressureChoices, pressureFor } from "./brush";
import { paintBrushSample, SAMPLE_H, SAMPLE_W } from "./brush-sample";
import { createScratch } from "./paint";
import { INK_SIZE_MAX, INK_SIZE_MIN, INK_SLIDER_MAX, clampInkSize, formatInkSize, inkSizeToSlider, inkSliderToSize } from "./sizes";

export type InkUnit = "px" | "pt";

export interface InkControl {
  readonly el: HTMLElement;
  /** re-read the host's state; writes only what moved */
  sync(): void;
  /** every listener off, samples released, the element out of the page */
  dispose(): void;
}

export interface SizeControlOptions {
  unit: InkUnit;
  read(): number;
  /** live; the value is already clampInkSize'd */
  write(v: number): void;
  /** once per finished gesture (range change/pointerup/focusout, box change/blur) */
  done?(): void;
  /** pointerdown on the range (the PDF marks panel's autosave hold) */
  hold?(): void;
}

export interface OpacityControlOptions {
  /** the lowest percent the control offers */
  min: number;
  /** percent, 0..100 */
  read(): number;
  /** live, percent (whole, in [min, 100]) */
  write(v: number): void;
  done?(): void;
  hold?(): void;
}

export interface BrushPanelState {
  preset: InkKind;
  colors: Record<InkKind, string>;
  sizes: Record<InkKind, number>;
  opacity: Record<InkKind, number>;
  pressure: Record<InkKind, PressureMode>;
  smoothing: SmoothingLevel;
}

export type BrushPanelPatch =
  | { preset: InkKind }
  | { size: number }
  | { opacity: number }
  | { pressure: PressureMode }
  | { smoothing: SmoothingLevel };

export interface BrushPanelHost {
  unit: InkUnit;
  /** pencil sample with paper grain (image editor) */
  grain: boolean;
  /** the Marker title's Highlight text sentence (PDF editor) */
  pdf: boolean;
  read(): BrushPanelState;
  write(p: BrushPanelPatch): void;
  /** the live chord of a preset's shortcut, "" or undefined when unbound */
  chord(kind: InkKind): string | undefined;
  /** host rows placed between Opacity and More (the PDF Color row) */
  slot?: HTMLElement;
}

export interface EraserPanelHost {
  unit: InkUnit;
  /** false in the image editor (its Whole/Part stay on the tool row) */
  withMode: boolean;
  read(): { size: number; mode: InkEraseMode };
  write(p: { size: number } | { mode: InkEraseMode }): void;
  /** the note under the mode, or null */
  note(): string | null;
}

export interface ShapePanelHost {
  unit: InkUnit;
  read(): { kind: ShapeKind; size: number; opacity: number; dashed: boolean; rounded: boolean };
  write(p: { size: number } | { opacity: number } | { dashed: boolean } | { rounded: boolean }): void;
  /** host rows between Opacity and More (the PDF Color and Fill rows) */
  slot?: HTMLElement;
}

/* ---------------- strings ---------------- */

export const PRESETS_LABEL = "Brush presets";
export const PRESSURE_TITLE = "How pen pressure changes the line. A mouse always draws at full pressure.";
export const SMOOTHING_TITLE = "Steadies a shaky hand. The same for every preset. More smoothing makes the line trail the pointer a little.";
export const WHOLE_TITLE = "Remove each mark the eraser touches";
export const PART_TITLE = "Rub out only the part the eraser touches";

// The look only: what pressure does is each preset's own choice (and a mouse
// never varies it), so a fixed tooltip cannot promise it.
const PRESET_TIP: Readonly<Record<InkKind, string>> = {
  pen: "a solid line",
  pencil: "a soft line",
  marker: "a wide see-through line you draw by hand",
};
const MARKER_PDF_TIP = ". To mark printed text, use Highlight text.";

/** A preset row's title: "Pen (P): a solid line", the chord left out when
 *  the shortcut is unbound. */
export function presetTitle(kind: InkKind, chord: string | undefined, pdf: boolean): string {
  const label = BRUSH_PRESETS.find((p) => p.id === kind)?.label ?? kind;
  const head = chord ? `${label} (${chord})` : label;
  return `${head}: ${PRESET_TIP[kind]}${kind === "marker" && pdf ? MARKER_PDF_TIP : ""}`;
}

const sizeAria = (unit: InkUnit): string => (unit === "pt" ? "Size in points" : "Size in pixels");

/* ---------------- small DOM helpers ---------------- */

type Off = () => void;

/** Listeners of one control, all taken off together. */
class Listeners {
  private offs: Off[] = [];
  on(t: EventTarget, type: string, fn: (e: Event) => void): void {
    t.addEventListener(type, fn);
    this.offs.push(() => t.removeEventListener(type, fn));
  }
  off(): void {
    for (const f of this.offs.splice(0)) f();
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const f = el("div", "field insp-field");
  f.appendChild(el("label", undefined, label));
  f.appendChild(control);
  return f;
}

const focused = (e: Element): boolean => typeof document !== "undefined" && document.activeElement === e;

/** Writes a string property only when it differs from what this control last
 *  wrote (one compare per sync, no DOM write at rest). */
class Shown {
  private last = new Map<string, string>();
  set(key: string, v: string, write: (v: string) => void): void {
    if (this.last.get(key) === v) return;
    this.last.set(key, v);
    write(v);
  }
  forget(key: string): void {
    this.last.delete(key);
  }
}

/* ---------------- Size ---------------- */

/** Size: a log range (0..INK_SLIDER_MAX), a number box (0.5..1000, any step)
 *  and the unit. The range and the box write live; the box writes only a
 *  finite number and settles to the stored value on change and blur. */
export function mountSizeControl(o: SizeControlOptions): InkControl {
  const L = new Listeners();
  const shown = new Shown();
  const wrap = el("div", "insp-slider ink-size");
  const aria = sizeAria(o.unit);
  const range = el("input", "slider");
  range.type = "range";
  range.min = "0";
  range.max = String(INK_SLIDER_MAX);
  range.step = "1";
  range.setAttribute("aria-label", aria);
  const num = el("input", "input insp-num insp-num--twin");
  num.type = "number";
  num.min = String(INK_SIZE_MIN);
  num.max = String(INK_SIZE_MAX);
  num.step = "any";
  num.setAttribute("aria-label", aria);
  const unit = el("span", "ink-unit", o.unit);
  unit.setAttribute("aria-hidden", "true");
  wrap.append(range, num, unit);

  // The range is moved only when its knob does not already stand for the size.
  // Many knob positions round to one size (sizes under 10 keep one decimal),
  // so writing the size's own position back would pull the knob under the
  // pointer, or hold an arrow key at 0.5; but a size changed elsewhere (`]`, a
  // preset switch) must move it even while it has focus.
  const showRange = (size: number): void => {
    if (range.value !== "" && inkSliderToSize(Number(range.value)) === size) return;
    range.value = String(inkSizeToSlider(size));
  };
  const showNum = (size: number): void => shown.set("num", formatInkSize(size), (v) => (num.value = v));
  const sync = (): void => {
    const v = clampInkSize(o.read());
    showRange(v);
    if (!focused(num)) showNum(v);
  };
  const settle = (): void => {
    // the box shows the stored value again even while it keeps focus
    shown.forget("num");
    showNum(clampInkSize(o.read()));
  };

  L.on(range, "input", () => {
    const v = inkSliderToSize(Number(range.value));
    showNum(v);
    o.write(v);
  });
  L.on(num, "input", () => {
    if (num.value === "") return;
    const raw = Number(num.value);
    if (!Number.isFinite(raw)) return;
    const v = clampInkSize(raw);
    shown.set("num", num.value, () => {});
    showRange(v);
    o.write(v);
  });
  const done = (): void => {
    o.done?.();
    sync();
  };
  if (o.hold) {
    const hold = o.hold;
    L.on(range, "pointerdown", () => hold());
  }
  L.on(range, "change", done);
  L.on(range, "pointerup", done);
  L.on(range, "focusout", done);
  const numDone = (): void => {
    o.done?.();
    settle();
    sync();
  };
  L.on(num, "change", numDone);
  L.on(num, "focusout", numDone);
  sync();
  return {
    el: wrap,
    sync,
    dispose(): void {
      L.off();
      wrap.remove();
    },
  };
}

/* ---------------- Opacity ---------------- */

/** Opacity: a range and a box in whole percent from `min` to 100. */
export function mountOpacityControl(o: OpacityControlOptions): InkControl {
  const L = new Listeners();
  const shown = new Shown();
  const lo = Math.min(Math.max(Math.round(o.min), 0), 100);
  const clamp = (v: number): number => Math.min(Math.max(Math.round(v), lo), 100);
  const wrap = el("div", "insp-slider ink-opacity");
  const range = el("input", "slider");
  range.type = "range";
  range.min = String(lo);
  range.max = "100";
  range.step = "1";
  range.setAttribute("aria-label", "Opacity");
  const num = el("input", "input insp-num insp-num--twin");
  num.type = "number";
  num.min = String(lo);
  num.max = "100";
  num.step = "1";
  num.setAttribute("aria-label", "Opacity");
  const unit = el("span", "ink-unit", "%");
  unit.setAttribute("aria-hidden", "true");
  wrap.append(range, num, unit);

  const show = (key: "range" | "num", v: number): void => {
    // the range follows a change made elsewhere even while it has focus
    if (key === "range") {
      if (range.value !== String(v)) range.value = String(v);
      return;
    }
    shown.set(key, String(v), (s) => (num.value = s));
  };
  const read = (): number => {
    const v = o.read();
    return clamp(Number.isFinite(v) ? v : 100);
  };
  const sync = (): void => {
    const v = read();
    show("range", v);
    if (!focused(num)) show("num", v);
  };
  L.on(range, "input", () => {
    const v = clamp(Number(range.value));
    show("num", v);
    o.write(v);
  });
  L.on(num, "input", () => {
    if (num.value === "") return;
    const raw = Number(num.value);
    if (!Number.isFinite(raw)) return;
    const v = clamp(raw);
    shown.set("num", num.value, () => {});
    show("range", v);
    o.write(v);
  });
  const done = (): void => {
    o.done?.();
    sync();
  };
  if (o.hold) {
    const hold = o.hold;
    L.on(range, "pointerdown", () => hold());
  }
  L.on(range, "change", done);
  L.on(range, "pointerup", done);
  L.on(range, "focusout", done);
  const numDone = (): void => {
    o.done?.();
    shown.forget("num");
    show("num", read());
    sync();
  };
  L.on(num, "change", numDone);
  L.on(num, "focusout", numDone);
  sync();
  return {
    el: wrap,
    sync,
    dispose(): void {
      L.off();
      wrap.remove();
    },
  };
}

/* ---------------- More ---------------- */

/** The closed "More" section: a small button that shows and hides its body.
 *  It starts closed on every build; nothing remembers it. */
export function mountMore(): { el: HTMLElement; body: HTMLElement; close(): void; dispose(): void } {
  const L = new Listeners();
  const wrap = el("div", "ink-more-wrap");
  const btn = el("button", "btn btn--ghost btn--sm ink-more");
  btn.type = "button";
  const chevron = el("span", "ink-more__icon");
  chevron.innerHTML = icon("chevronRight", 14);
  btn.append(el("span", undefined, "More"), chevron);
  btn.setAttribute("aria-expanded", "false");
  const body = el("div", "ink-more__body");
  body.hidden = true;
  wrap.append(btn, body);
  const set = (open: boolean): void => {
    if (body.hidden === !open) return;
    body.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  };
  L.on(btn, "click", (e) => {
    if ((e as MouseEvent).detail > 0) btn.blur();
    set(body.hidden === true);
  });
  return {
    el: wrap,
    body,
    close: () => set(false),
    dispose(): void {
      L.off();
      wrap.remove();
    },
  };
}

/** A small select over fixed choices; its options are rebuilt only when the
 *  choice list itself changes (the Marker offers fewer pressure modes). */
function choiceSelect<T extends string>(
  L: Listeners,
  label: string,
  title: string,
  onPick: (v: T) => void,
): { el: HTMLSelectElement; show(choices: readonly (readonly [T, string])[], value: T): void } {
  const sel = el("select", "select select--sm ink-select");
  sel.setAttribute("aria-label", label);
  sel.title = title;
  let key = "";
  let value = "";
  L.on(sel, "change", () => {
    value = sel.value;
    onPick(sel.value as T);
  });
  return {
    el: sel,
    show(choices, v): void {
      const k = choices.map((c) => c[0]).join("|");
      let rebuilt = false;
      if (k !== key) {
        key = k;
        while (sel.firstChild) sel.removeChild(sel.firstChild);
        for (const [id, text] of choices) {
          const opt = el("option", undefined, text);
          opt.value = id;
          sel.appendChild(opt);
        }
        value = "";
        rebuilt = true;
      }
      // new options show the first one: set the value then even under focus
      if (value !== v && (rebuilt || !focused(sel))) {
        value = v;
        sel.value = v;
      }
    },
  };
}

/** A labelled switch row; `display` is driven through the CSSOM because
 *  `.field` is a flex box, which `hidden` alone would not hide. */
function switchField(L: Listeners, label: string, onFlip: (on: boolean) => void): { row: HTMLElement; show(on: boolean, visible: boolean): void } {
  const input = el("input", "switch");
  input.type = "checkbox";
  input.setAttribute("aria-label", label);
  const row = field(label, input);
  let shownOn: boolean | null = null;
  let shownVisible: boolean | null = null;
  L.on(input, "change", () => {
    shownOn = input.checked;
    onFlip(input.checked);
  });
  return {
    row,
    show(on, visible): void {
      if (shownOn !== on) {
        shownOn = on;
        input.checked = on;
      }
      if (shownVisible !== visible) {
        shownVisible = visible;
        row.style.display = visible ? "" : "none";
      }
    },
  };
}

/* ---------------- Brush ---------------- */

interface PresetRow {
  kind: InkKind;
  btn: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  size: HTMLElement;
  /** the look its sample was last painted with */
  painted: string;
}

/** The Brush panel: the preset list, Size, Opacity, the host's rows (PDF
 *  Color), then More with Pressure and Smoothing. Size, Opacity and Pressure
 *  act on the preset in hand; Smoothing is one value for the whole Brush. */
export function mountBrushPanel(host: BrushPanelHost): InkControl & { closeMore(): void } {
  const L = new Listeners();
  const shown = new Shown();
  const scratch = createScratch();
  const root = el("div", "ink-panel ink-panel--brush");

  const list = el("div", "ink-presets");
  list.setAttribute("role", "radiogroup");
  list.setAttribute("aria-label", PRESETS_LABEL);
  const rows: PresetRow[] = [];
  for (const p of BRUSH_PRESETS) {
    const btn = el("button", "ink-preset");
    btn.type = "button";
    btn.setAttribute("role", "radio");
    btn.setAttribute("data-preset", p.id);
    const canvas = el("canvas", "ink-preset__sample");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.width = `${SAMPLE_W}px`;
    canvas.style.height = `${SAMPLE_H}px`;
    const size = el("span", "ink-preset__size");
    btn.append(canvas, el("span", "ink-preset__name", p.label), size);
    list.appendChild(btn);
    rows.push({ kind: p.id, btn, canvas, size, painted: "" });
    L.on(btn, "click", (e) => {
      if ((e as MouseEvent).detail > 0) btn.blur();
      pick(p.id);
    });
  }
  L.on(list, "keydown", (e) => {
    const k = (e as KeyboardEvent).key;
    const dir = k === "ArrowDown" || k === "ArrowRight" ? 1 : k === "ArrowUp" || k === "ArrowLeft" ? -1 : 0;
    if (dir === 0) return;
    e.preventDefault();
    const i = rows.findIndex((r) => r.kind === host.read().preset);
    const next = rows[(i + dir + rows.length) % rows.length]!;
    pick(next.kind);
    next.btn.focus();
  });

  const preset = (): InkKind => host.read().preset;
  const write = (p: BrushPanelPatch): void => {
    host.write(p);
    sync();
  };
  const pick = (kind: InkKind): void => {
    if (preset() !== kind) write({ preset: kind });
  };

  const size = mountSizeControl({
    unit: host.unit,
    read: () => host.read().sizes[preset()],
    write: (v) => write({ size: v }),
  });
  const opacity = mountOpacityControl({
    min: 1,
    read: () => Math.round(host.read().opacity[preset()] * 100),
    write: (v) => write({ opacity: v / 100 }),
  });
  root.append(list, field("Size", size.el), field("Opacity", opacity.el));
  if (host.slot) root.appendChild(host.slot);

  const more = mountMore();
  const pressure = choiceSelect<PressureMode>(L, "Pressure", PRESSURE_TITLE, (v) => write({ pressure: v }));
  const smoothing = choiceSelect<SmoothingLevel>(L, "Smoothing", SMOOTHING_TITLE, (v) => write({ smoothing: v }));
  more.body.append(field("Pressure", pressure.el), field("Smoothing", smoothing.el));
  root.appendChild(more.el);

  const dprOf = (): number => {
    const d = typeof window !== "undefined" ? window.devicePixelRatio : 1;
    return Number.isFinite(d) && d > 0 ? d : 1;
  };

  function sync(): void {
    const st = host.read();
    const dpr = dprOf();
    for (const r of rows) {
      const on = r.kind === st.preset;
      shown.set(`on:${r.kind}`, String(on), (v) => {
        r.btn.setAttribute("aria-checked", v);
        r.btn.tabIndex = on ? 0 : -1;
        r.btn.classList.toggle("ink-preset--on", on);
      });
      shown.set(`title:${r.kind}`, presetTitle(r.kind, host.chord(r.kind), host.pdf), (v) => (r.btn.title = v));
      const sz = st.sizes[r.kind];
      shown.set(`size:${r.kind}`, `${formatInkSize(sz)} ${host.unit}`, (v) => (r.size.textContent = v));
      const look = {
        kind: r.kind,
        color: st.colors[r.kind],
        size: clampInkSize(sz),
        opacity: st.opacity[r.kind],
        pressure: pressureFor(r.kind, st.pressure[r.kind]),
        grain: host.grain,
      };
      const key = `${look.color}|${look.size}|${look.opacity}|${look.pressure}|${dpr}`;
      if (key !== r.painted) {
        r.painted = key;
        paintBrushSample(r.canvas, look, dpr, scratch);
      }
    }
    size.sync();
    opacity.sync();
    const kind = st.preset;
    pressure.show(
      pressureChoices(kind).map((m) => [m, PRESSURE_LABEL[m]] as const),
      pressureFor(kind, st.pressure[kind]),
    );
    smoothing.show(SMOOTHING_CHOICES, st.smoothing);
  }
  sync();

  return {
    el: root,
    sync,
    closeMore: () => more.close(),
    dispose(): void {
      L.off();
      size.dispose();
      opacity.dispose();
      more.dispose();
      for (const r of rows) {
        r.canvas.width = 0;
        r.canvas.height = 0;
      }
      scratch.release();
      root.remove();
    },
  };
}

/* ---------------- Eraser ---------------- */

/** The Eraser panel: Size, then (PDF) Whole / Part and the note. */
export function mountEraserPanel(host: EraserPanelHost): InkControl {
  const L = new Listeners();
  const root = el("div", "ink-panel ink-panel--eraser");
  const size = mountSizeControl({
    unit: host.unit,
    read: () => host.read().size,
    write: (v) => {
      host.write({ size: v });
      sync();
    },
  });
  root.appendChild(field("Size", size.el));

  let seg: { whole: HTMLButtonElement; part: HTMLButtonElement } | null = null;
  let note: HTMLElement | null = null;
  let shownMode: InkEraseMode | null = null;
  let shownNote: string | null | undefined = undefined;
  if (host.withMode) {
    const group = el("div", "ink-seg");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Erase");
    const mk = (text: string, title: string, mode: InkEraseMode): HTMLButtonElement => {
      const b = el("button", "btn btn--sm", text);
      b.type = "button";
      b.title = title;
      L.on(b, "click", (e) => {
        if ((e as MouseEvent).detail > 0) b.blur();
        if (host.read().mode !== mode) host.write({ mode });
        sync();
      });
      group.appendChild(b);
      return b;
    };
    seg = { whole: mk("Whole", WHOLE_TITLE, "stroke"), part: mk("Part", PART_TITLE, "pixel") };
    root.appendChild(field("Erase", group));
    note = el("div", "insp-note");
    root.appendChild(note);
  }

  function sync(): void {
    size.sync();
    if (!seg || !note) return;
    const mode = host.read().mode;
    if (mode !== shownMode) {
      shownMode = mode;
      for (const [b, m] of [
        [seg.whole, "stroke"],
        [seg.part, "pixel"],
      ] as const) {
        b.classList.toggle("btn--on", mode === m);
        b.setAttribute("aria-pressed", String(mode === m));
      }
    }
    const n = host.note();
    if (n !== shownNote) {
      shownNote = n;
      note.textContent = n ?? "";
      note.style.display = n ? "" : "none";
    }
  }
  sync();

  return {
    el: root,
    sync,
    dispose(): void {
      L.off();
      size.dispose();
      root.remove();
    },
  };
}

/* ---------------- Shapes ---------------- */

/** The Shapes panel: Size, Opacity, the host's rows (PDF Color and Fill), then
 *  More with Dashed line and (rectangles only) Rounded corners. */
export function mountShapePanel(host: ShapePanelHost): InkControl & { closeMore(): void } {
  const L = new Listeners();
  const root = el("div", "ink-panel ink-panel--shape");
  const write = (p: Parameters<ShapePanelHost["write"]>[0]): void => {
    host.write(p);
    sync();
  };
  const size = mountSizeControl({ unit: host.unit, read: () => host.read().size, write: (v) => write({ size: v }) });
  const opacity = mountOpacityControl({
    min: 1,
    read: () => Math.round(host.read().opacity * 100),
    write: (v) => write({ opacity: v / 100 }),
  });
  root.append(field("Size", size.el), field("Opacity", opacity.el));
  if (host.slot) root.appendChild(host.slot);
  const more = mountMore();
  const dashed = switchField(L, "Dashed line", (on) => write({ dashed: on }));
  const rounded = switchField(L, "Rounded corners", (on) => write({ rounded: on }));
  more.body.append(dashed.row, rounded.row);
  root.appendChild(more.el);

  function sync(): void {
    const st = host.read();
    size.sync();
    opacity.sync();
    dashed.show(st.dashed, true);
    rounded.show(st.rounded, st.kind === "rect");
  }
  sync();

  return {
    el: root,
    sync,
    closeMore: () => more.close(),
    dispose(): void {
      L.off();
      size.dispose();
      opacity.dispose();
      more.dispose();
      root.remove();
    },
  };
}
