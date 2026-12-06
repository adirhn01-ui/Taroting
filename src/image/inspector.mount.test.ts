import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clip, ClipTransform, ProjectFile } from "../core/types";
import { Store } from "../core/store";
import { createPhotoImageProject } from "../core/image-project";
import { updateMedia } from "../core/project";
import {
  addDrawingLayer,
  addGeneratorLayer,
  insertLayer,
  layersOf,
  pieceFillOf,
  removeLayer,
  setLayerAdjust,
  setLayerHidden,
  setLayerTransform,
  findLayer,
} from "./layers";

// The inspector mounted against a small fake DOM (vitest runs in node): the
// Canvas panel with nothing selected, one value per slider row, and the layer
// crop's button and fields. A 1000×500 photo on its own 1000×500 canvas; a
// rotate swaps those, so a no-op cannot pass for one.

const spies = vi.hoisted(() => ({
  crops: 0,
  resizes: 0,
  toastInfo: [] as string[],
  toastError: [] as string[],
  toastRefuse: [] as string[],
  /** Stands in for the text/solid section when set (null: no section). */
  genSection: null as null | ((
    ctx: unknown,
    target: { clip: unknown; media: { id: string } },
    opts?: GenOpts,
  ) => unknown),
  /** Stands in for a text layer's section when set (else the real one). */
  textSection: null as null | ((ctx: unknown, trackId: string, hooks: TextHooks) => unknown),
}));
type Held = { close(): void; dropPreview(): void };
type GenOpts = {
  sharedNote?: boolean;
  onCleanup?: (fn: () => void) => void;
  closed?: () => boolean;
  holdRebuild?: (picker: Held) => () => void;
};
type TextHooks = {
  watch(read: () => unknown, write: (v: unknown) => void): void;
  onCleanup(fn: () => void): void;
  closed?: () => boolean;
  gesture?: () => { write(apply: () => void): void; commit(): void };
  pickerOpen?: (picker: Held) => () => void;
};
vi.mock("./text/text-section", async (orig) => {
  const real = await orig<typeof import("./text/text-section")>();
  return {
    ...real,
    buildTextSection: (ctx: unknown, trackId: string, hooks: TextHooks) =>
      spies.textSection ? spies.textSection(ctx, trackId, hooks) : real.buildTextSection(ctx as never, trackId, hooks as never),
  };
});
vi.mock("./crop-image", () => ({
  startImageCrop: () => {
    spies.crops++;
    return () => {};
  },
}));
vi.mock("./canvas-size-dialog", () => ({
  openCanvasSizeDialog: () => {
    spies.resizes++;
  },
}));
vi.mock("../editor/inspector/generated", () => ({
  buildGeneratedSection: (
    ctx: unknown,
    target: { clip: unknown; media: { id: string } },
    opts?: GenOpts,
  ) => (spies.genSection ? spies.genSection(ctx, target, opts) : null),
}));
vi.mock("../ui/menu", () => ({ showMenu: () => {}, closeMenu: () => {} }));
vi.mock("../ui/toast", () => ({
  toast: {
    info: (m: string) => void spies.toastInfo.push(m),
    error: (m: string) => void spies.toastError.push(m),
    refuse: (m: string) => void spies.toastRefuse.push(m),
  },
}));
vi.mock("./icons", () => ({ imgIcon: (n: string) => `<svg data-i="${n}"></svg>` }));

// The Fill behind colour button of a cut-out, as a stand-in that keeps the
// real button's contract (src/ui/color-button.ts): onOpen, onPreview per
// frame, onCommit per finished pick and once on close (Escape: the value it
// opened on, after onCancel), dropPreview closing on the last finished pick.
// Every other colour button is the real one.
type FillOpts = {
  read(): string | null;
  onOpen?(): void;
  onPreview(hex: string): void;
  onCommit(hex: string): void;
  onCancel?(): void;
  onClose?(): void;
};
const fill = vi.hoisted(() => {
  const state = {
    opts: null as null | FillOpts,
    el: null as unknown,
    open: false,
    opened: "",
    current: "",
    committed: "",
    refreshes: 0,
  };
  const make = (o: FillOpts) => {
    state.opts = o;
    const el = (document as { createElement(t: string): { className: string } }).createElement("button");
    el.className = "btn btn--sm colorbtn";
    state.el = el;
    const shut = (hex: string): void => {
      if (!state.open) return;
      state.open = false;
      o.onCommit(hex);
      o.onClose?.();
    };
    return {
      el,
      refresh: () => void state.refreshes++,
      setDisabled: () => {},
      isOpen: () => state.open,
      close: () => shut(state.current),
      dropPreview: () => shut(state.committed),
      dispose: () => shut(state.current),
    };
  };
  const drive = {
    open(): void {
      const o = state.opts!;
      state.opened = state.current = state.committed = o.read() ?? "#ffffff";
      o.onOpen?.();
      state.open = true;
    },
    preview(hex: string): void {
      state.current = hex;
      state.opts!.onPreview(hex);
    },
    pick(hex: string): void {
      drive.preview(hex);
      state.committed = hex;
      state.opts!.onCommit(hex);
    },
    escape(): void {
      state.opts!.onCancel?.();
      state.current = state.opened;
      if (!state.open) return;
      state.open = false;
      state.opts!.onCommit(state.opened);
      state.opts!.onClose?.();
    },
  };
  return { state, make, drive };
});
vi.mock("../ui/color-button", async (orig) => {
  const real = await orig<typeof import("../ui/color-button")>();
  return {
    ...real,
    mountColorButton: (o: Parameters<typeof real.mountColorButton>[0]) =>
      o.label === "Fill behind" ? fill.make(o) : real.mountColorButton(o),
  };
});

const { mountImageInspector, fitScale } = await import("./inspector");

type Handler = (e: unknown) => void;

class El {
  readonly tagName: string;
  children: El[] = [];
  parentNode: El | null = null;
  style: Record<string, string> = {};
  cls = new Set<string>();
  attrs = new Map<string, string>();
  innerHTML = "";
  textContent = "";
  title = "";
  type = "";
  min = "";
  max = "";
  step = "";
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  inert = false;
  private listeners = new Map<string, Set<Handler>>();
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  set className(v: string) {
    this.cls = new Set(v.split(" ").filter(Boolean));
  }
  get className(): string {
    return [...this.cls].join(" ");
  }
  classList = {
    add: (...c: string[]) => void c.forEach((x) => this.cls.add(x)),
    remove: (...c: string[]) => void c.forEach((x) => this.cls.delete(x)),
    toggle: (c: string, on?: boolean) => {
      const want = on ?? !this.cls.has(c);
      if (want) this.cls.add(c);
      else this.cls.delete(c);
      return want;
    },
    contains: (c: string) => this.cls.has(c),
  };
  addEventListener(t: string, fn: Handler): void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.listeners.get(t)?.delete(fn);
  }
  fire(t: string, e: Record<string, unknown> = {}): void {
    const ev = { target: this, detail: 0, preventDefault() {}, ...e };
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(ev);
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(c: El): El {
    c.remove();
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs: El[]): void {
    for (const c of cs) this.appendChild(c);
  }
  prepend(c: El): void {
    c.remove();
    c.parentNode = this;
    this.children.unshift(c);
  }
  replaceChildren(...cs: El[]): void {
    for (const c of [...this.children]) c.remove();
    this.append(...cs);
  }
  remove(): void {
    if (!this.parentNode) return;
    const s = this.parentNode.children;
    s.splice(s.indexOf(this), 1);
    this.parentNode = null;
  }
  contains(n: unknown): boolean {
    return n === this || this.children.some((c) => c.contains(n));
  }
  get isConnected(): boolean {
    return true;
  }
  blur(): void {}
  all(pred: (e: El) => boolean, out: El[] = []): El[] {
    for (const c of this.children) {
      if (pred(c)) out.push(c);
      c.all(pred, out);
    }
    return out;
  }
  find(pred: (e: El) => boolean): El | undefined {
    return this.all(pred)[0];
  }
}

let docPress: Handler[] = [];
// What the fake document reports for focus: a real blur moves activeElement
// to <body> with the document still focused; a window deactivation (alt-tab)
// leaves the field active and the document unfocused.
const focus = { active: null as unknown, has: true };
let mounted: { dispose(): void }[] = [];

beforeEach(() => {
  spies.crops = 0;
  spies.resizes = 0;
  spies.toastInfo = [];
  spies.toastError = [];
  spies.toastRefuse = [];
  spies.genSection = null;
  spies.textSection = null;
  docPress = [];
  focus.active = null;
  focus.has = true;
  vi.stubGlobal("Node", El);
  vi.stubGlobal("Element", El);
  vi.stubGlobal("HTMLElement", El);
  vi.stubGlobal("document", {
    createElement: (t: string) => new El(t),
    querySelector: () => null,
    get activeElement() {
      return focus.active;
    },
    hasFocus: () => focus.has,
    addEventListener: (t: string, fn: Handler) => {
      if (t === "pointerdown") docPress.push(fn);
    },
    removeEventListener: (t: string, fn: Handler) => {
      if (t === "pointerdown") docPress = docPress.filter((f) => f !== fn);
    },
  });
});
afterEach(() => {
  for (const m of mounted) m.dispose();
  mounted = [];
  vi.unstubAllGlobals();
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function mount(selected: boolean, drawing = false) {
  let base = createPhotoImageProject("p", {
    path: "C:/p.png", size: 1, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: 1000, height: 500,
  });
  const photoId = layersOf(base)[0]!.trackId;
  const withDrawing = drawing ? addDrawingLayer(base) : null;
  const id = withDrawing ? withDrawing.trackId : photoId;
  if (withDrawing) base = withDrawing.project;
  const store = new Store<ProjectFile>(base);
  const commits: ProjectFile[] = [];
  const session = {
    store,
    get project() {
      return store.get();
    },
    replace(p: ProjectFile) {
      store.set(p);
    },
    commit(fn: (p: ProjectFile) => ProjectFile) {
      const next = fn(store.get());
      if (next === store.get()) return;
      commits.push(store.get());
      store.set(next);
    },
    commitFrom(before: ProjectFile) {
      commits.push(before);
    },
  };
  const cropAsks: string[] = [];
  let cropAnswer = true;
  const ctx = {
    session,
    selection: new Store<string | null>(selected ? id : null),
    mode: new Store<"idle" | "crop-image" | "crop-layer">("idle"),
    holdAutosave: () => () => {},
    registerOverlay: () => () => {},
    requestRender: () => {},
  };
  const host = new El("aside");
  const handle = mountImageInspector(host as never, ctx as never, {
    cropLayer: (trackId) => {
      cropAsks.push(trackId);
      return cropAnswer;
    },
  });
  mounted.push(handle);
  const buttonTitled = (t: string) => host.find((e) => e.tagName === "BUTTON" && e.title === t);
  const buttonReading = (t: string) =>
    host.find((e) => e.tagName === "BUTTON" && e.innerHTML.replace(/<svg[^>]*><\/svg>/g, "") === t);
  const fieldOf = (label: string) =>
    host.find((e) => e.cls.has("insp-field") && e.children[0]?.tagName === "LABEL" && e.children[0].textContent === label);
  const cropInput = (k: "X" | "Y" | "W" | "H") => host.find((e) => e.getAttribute("aria-label") === `Crop ${k}`)!;
  const layer = () => findLayer(store.get(), id)!;
  return {
    id, base, store, commits, ctx, host, handle, cropAsks, buttonTitled, buttonReading, fieldOf, cropInput, layer,
    refuseCrop: () => {
      cropAnswer = false;
    },
  };
}

const ADJUST_LABELS = [
  "Exposure", "Brightness", "Contrast", "Highlights", "Shadows", "Saturation", "Warmth", "Tint", "Hue",
];

describe("inspector: nothing selected is the Canvas panel", () => {
  it("is headed Canvas and says how to reach a layer", () => {
    const t = mount(false);
    const header = t.host.find((e) => e.cls.has("insp-header__name"))!;
    expect(header.textContent).toBe("Canvas");
    expect(t.host.find((e) => e.cls.has("imged-insp-hint"))?.textContent).toBe("Select a layer to edit just that layer.");
    expect(t.host.find((e) => e.textContent === "Image")).toBeUndefined();
  });

  it("offers the whole-canvas operations, each one commit (or the crop / the dialog)", () => {
    const t = mount(false);
    expect(t.buttonReading("Change size")).toBeUndefined();
    t.buttonReading("Resize canvas")!.fire("click");
    expect(spies.resizes).toBe(1);
    t.buttonReading("Crop canvas")!.fire("click");
    expect(spies.crops).toBe(1);
    expect(t.commits).toHaveLength(0);

    t.buttonTitled("Rotate canvas left")!.fire("click");
    expect(t.commits).toHaveLength(1);
    expect([t.store.get().timeline.width, t.store.get().timeline.height]).toEqual([500, 1000]);
    t.buttonTitled("Rotate canvas right")!.fire("click");
    expect([t.store.get().timeline.width, t.store.get().timeline.height]).toEqual([1000, 500]);
    t.buttonTitled("Flip canvas horizontally")!.fire("click");
    expect(t.layer().transform.flipH).toBe(true);
    t.buttonTitled("Flip canvas vertically")!.fire("click");
    expect(t.layer().transform.flipV).toBe(true);
    // Actions, not toggles: nothing reads as pressed.
    expect(t.buttonTitled("Flip canvas horizontally")!.cls.has("btn--on")).toBe(false);
    expect(t.commits).toHaveLength(4);
  });

  it("keeps canvas and layer controls apart", async () => {
    const t = mount(false);
    expect(t.fieldOf("Opacity")).toBeUndefined();
    expect(t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")).toBeUndefined();
    t.ctx.selection.set(t.id);
    await flush();
    expect(t.host.find((e) => e.cls.has("insp-header__name"))!.textContent).toBe("p");
    expect(t.buttonTitled("Rotate canvas left")).toBeUndefined();
    expect(t.buttonReading("Crop canvas")).toBeUndefined();
    expect(t.fieldOf("Opacity")).toBeDefined();
  });
});

describe("inspector: one value per slider row", () => {
  it("each slider row shows its value once, in the number field, with its unit", async () => {
    const t = mount(true);
    // Values that differ per row, so a field wired to the wrong row fails.
    t.store.set(
      setLayerTransform(
        setLayerAdjust(t.store.get(), t.id, {
          exposure: 11, brightness: -22, contrast: 33, highlights: -44, shadows: 55,
          saturation: -66, warmth: 77, tint: -88, hue: -171,
        }),
        t.id,
        { opacity: 0.37 },
      ),
    );
    await flush();
    const want: Record<string, [string, string]> = {
      Exposure: ["11", ""], Brightness: ["-22", ""], Contrast: ["33", ""], Highlights: ["-44", ""],
      Shadows: ["55", ""], Saturation: ["-66", ""], Warmth: ["77", ""], Tint: ["-88", ""],
      Hue: ["-171", "°"], Opacity: ["37", "%"],
    };
    for (const label of [...ADJUST_LABELS, "Opacity"]) {
      const row = t.fieldOf(label)!.find((e) => e.cls.has("insp-slider"))!;
      expect(row, label).toBeDefined();
      // No mono readout beside the field any more.
      expect(row.all((e) => e.cls.has("insp-slider__value")), label).toHaveLength(0);
      const nums = row.all((e) => e.tagName === "INPUT" && e.type === "number");
      expect(nums, label).toHaveLength(1);
      const unit = row.all((e) => e.cls.has("imged-insp-unit"));
      expect(unit, label).toHaveLength(1);
      expect([nums[0]!.value, unit[0]!.textContent], label).toEqual(want[label]);
    }
  });
});

describe("inspector: Adjust is for photos only", () => {
  const adjustSection = (host: El) =>
    host.find((e) => e.cls.has("insp-section") && e.children[0]?.textContent === "Adjust")!;

  it("a drawing layer's Adjust section is the one-line note, with no sliders", () => {
    const t = mount(true, true);
    expect(t.layer().media.generator?.type).toBe("drawing");
    const adjust = adjustSection(t.host);
    expect(adjust).toBeDefined();
    expect(adjust.all((e) => e.cls.has("insp-note")).map((e) => e.textContent)).toEqual([
      "Select a photo layer to adjust it.",
    ]);
    expect(adjust.all((e) => e.cls.has("insp-slider"))).toHaveLength(0);
    expect(adjust.all((e) => e.tagName === "INPUT")).toHaveLength(0);
    for (const label of ADJUST_LABELS) expect(t.fieldOf(label), label).toBeUndefined();
    expect(t.buttonReading("Reset adjustments")).toBeUndefined();
    // The layer's own sliders are still there: the panel is not simply empty.
    expect(t.fieldOf("Opacity")!.find((e) => e.cls.has("insp-slider"))).toBeDefined();
  });

  it("a photo layer keeps every slider and Reset, with no note", () => {
    const t = mount(true);
    const adjust = adjustSection(t.host);
    expect(adjust.all((e) => e.cls.has("insp-note"))).toHaveLength(0);
    expect(adjust.all((e) => e.cls.has("insp-slider"))).toHaveLength(ADJUST_LABELS.length);
    expect(t.buttonReading("Reset adjustments")).toBeDefined();
  });
});

describe("inspector: the layer's Crop", () => {
  it("the Crop button asks for the on-canvas crop of THIS layer", () => {
    const t = mount(true);
    const btn = t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")!;
    expect(btn.innerHTML).toContain('data-i="crop"');
    expect(btn.title).toMatch(/double-click/);
    btn.fire("click");
    expect(t.cropAsks).toEqual([t.id]);
    expect(spies.toastInfo).toEqual([]);
  });

  it("says why when the crop is refused for a hidden layer", () => {
    const t = mount(true);
    t.store.set(setLayerHidden(t.store.get(), t.id, true));
    t.refuseCrop();
    t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")!.fire("click");
    expect(spies.toastInfo).toEqual(["Show this layer to crop it."]);
  });

  it("Reset is off while uncropped, and puts the whole layer back", async () => {
    const t = mount(true);
    const reset = t.host.find((e) => e.getAttribute("aria-label") === "Reset crop")!;
    expect(reset.innerHTML).toBe("Reset");
    expect(reset.disabled).toBe(true);
    expect(t.buttonReading("Apply")).toBeUndefined();
    expect(t.buttonReading("Clear")).toBeUndefined();
    t.cropInput("W").value = "600";
    t.cropInput("W").fire("input");
    t.cropInput("W").fire("keydown", { key: "Enter" });
    expect(t.layer().transform.crop).toEqual({ x: 0, y: 0, w: 600, h: 500 });
    await flush();
    expect(reset.disabled).toBe(false);
    reset.fire("click");
    expect(t.layer().transform.crop).toBeUndefined();
    await flush();
    expect(reset.disabled).toBe(true);
    expect(t.commits).toHaveLength(2);
  });

  it("the fields commit on Enter, once, with no Apply button", () => {
    const t = mount(true);
    const x = t.cropInput("X");
    x.value = "100";
    x.fire("input");
    t.cropInput("W").value = "300";
    // Enter in one field judges all four together.
    x.fire("keydown", { key: "Enter" });
    expect(t.layer().transform.crop).toEqual({ x: 100, y: 0, w: 300, h: 500 });
    expect(t.commits).toHaveLength(1);
    // Focus leaving afterwards finds nothing new: no empty second step.
    x.fire("focusout", { relatedTarget: null });
    expect(t.commits).toHaveLength(1);
  });

  it("a fraction typed over the stored whole pixel reads the stored value again", () => {
    const t = mount(true);
    const y = t.cropInput("Y");
    y.value = "0.4";
    y.fire("input");
    y.fire("keydown", { key: "Enter" });
    // Rounds to the crop the layer already has: nothing to record, and the
    // field must not keep showing a number that is not the crop.
    expect(t.commits).toHaveLength(0);
    expect(y.value).toBe("0");
  });

  it("tabbing between the fields does not judge the rect; leaving them does", () => {
    const t = mount(true);
    // x=600 alone would not fit a 1000 px source with w still 1000.
    t.cropInput("X").value = "600";
    t.cropInput("X").fire("input");
    t.cropInput("X").fire("focusout", { relatedTarget: t.cropInput("W") });
    expect(spies.toastError).toEqual([]);
    expect(spies.toastRefuse).toEqual([]);
    expect(t.commits).toHaveLength(0);
    t.cropInput("W").value = "400";
    t.cropInput("W").fire("input");
    t.cropInput("W").fire("focusout", { relatedTarget: null });
    expect(t.layer().transform.crop).toEqual({ x: 600, y: 0, w: 400, h: 500 });
    expect(t.commits).toHaveLength(1);
  });

  it("a rect that does not fit is refused out loud, and the fields show the layer again", () => {
    const t = mount(true);
    const w = t.cropInput("W");
    w.value = "5000";
    w.fire("input");
    w.fire("keydown", { key: "Enter" });
    // A refusal, not a failure: said in error styling, never recorded.
    expect(spies.toastRefuse).toEqual(["Crop must fit inside 1000×500."]);
    expect(spies.toastError).toEqual([]);
    expect(w.value).toBe("1000");
    expect(t.layer().transform.crop).toBeUndefined();
    expect(t.commits).toHaveLength(0);
  });

  it("a press outside the panel lands the typed rect first", () => {
    const t = mount(true);
    const h = t.cropInput("H");
    h.value = "250";
    h.fire("input");
    // The field still has focus (the canvas tools preventDefault the press),
    // and the press blurs it after landing the rect: a real blur's focusout
    // must then find nothing new to record.
    focus.active = h;
    let blurred = 0;
    h.blur = () => {
      blurred++;
      focus.active = null;
      h.fire("focusout", { relatedTarget: null });
    };
    const canvas = new El("canvas");
    for (const fn of docPress) fn({ target: canvas });
    expect(t.layer().transform.crop).toEqual({ x: 0, y: 0, w: 1000, h: 250 });
    expect(blurred).toBe(1);
    expect(t.commits).toHaveLength(1);
    expect([spies.toastError, spies.toastRefuse]).toEqual([[], []]);
  });

  it("Escape in a field drops the typed numbers: a later press outside records nothing", () => {
    const t = mount(true);
    const x = t.cropInput("X");
    x.value = "100";
    x.fire("input");
    t.cropInput("W").value = "300";
    x.fire("keydown", { key: "Escape" });
    // Back to what the layer really has, straight away.
    expect([x.value, t.cropInput("W").value]).toEqual(["0", "1000"]);
    // The blur that follows (focus now on <body>) finds nothing to record.
    focus.active = null;
    x.fire("focusout", { relatedTarget: null });
    for (const fn of docPress) fn({ target: new El("canvas") });
    expect(t.layer().transform.crop).toBeUndefined();
    expect(t.commits).toHaveLength(0);
    expect(spies.toastError).toEqual([]);
    expect(spies.toastRefuse).toEqual([]);
  });

  it("switching windows mid-edit does not judge the half-typed rect", () => {
    const t = mount(true);
    // x=600 alone would not fit a 1000 px source with w still 1000.
    const x = t.cropInput("X");
    x.value = "600";
    x.fire("input");
    // Alt-tab: the field loses focus with no relatedTarget but stays active.
    focus.active = x;
    focus.has = false;
    x.fire("focusout", { relatedTarget: null });
    expect(spies.toastError).toEqual([]);
    expect(spies.toastRefuse).toEqual([]);
    expect(x.value).toBe("600");
    expect(t.commits).toHaveLength(0);
    // Either signal alone is enough (engines differ on which they report).
    focus.has = true;
    x.fire("focusout", { relatedTarget: null });
    focus.active = null;
    focus.has = false;
    x.fire("focusout", { relatedTarget: null });
    expect(spies.toastError).toEqual([]);
    expect(spies.toastRefuse).toEqual([]);
    expect(t.commits).toHaveLength(0);
    // Back in the window, the user finishes the rect and it lands whole.
    focus.has = true;
    t.cropInput("W").value = "400";
    t.cropInput("W").fire("keydown", { key: "Enter" });
    expect(t.layer().transform.crop).toEqual({ x: 600, y: 0, w: 400, h: 500 });
    expect(t.commits).toHaveLength(1);
  });

  it("the half-typed rect still lands on a press outside after switching back", () => {
    const t = mount(true);
    t.cropInput("H").value = "250";
    t.cropInput("H").fire("input");
    focus.active = t.cropInput("H");
    focus.has = false;
    t.cropInput("H").fire("focusout", { relatedTarget: null });
    expect(t.commits).toHaveLength(0);
    focus.has = true;
    for (const fn of docPress) fn({ target: new El("canvas") });
    expect(t.layer().transform.crop).toEqual({ x: 0, y: 0, w: 1000, h: 250 });
    expect(t.commits).toHaveLength(1);
  });

  it("typed numbers are dropped, not committed, once a crop mode has begun", () => {
    const t = mount(true);
    t.cropInput("H").value = "250";
    t.cropInput("H").fire("input");
    t.ctx.mode.set("crop-layer");
    // The panel going inert takes focus out of the field.
    t.cropInput("H").fire("focusout", { relatedTarget: null });
    expect(t.commits).toHaveLength(0);
    expect(t.cropInput("H").value).toBe("500");
    expect(t.store.get()).toBe(t.base);
  });
});

describe("inspector: the header names the kind in words", () => {
  it("a photo says Photo and a drawing says Drawing (never the raw kind)", () => {
    const badge = (host: El) => host.find((e) => e.cls.has("badge"))!.textContent;
    expect(badge(mount(true).host)).toBe("Photo");
    expect(badge(mount(true, true).host)).toBe("Drawing");
  });

  it("a solid colour layer says Solid color", async () => {
    const t = mount(false);
    const s = addGeneratorLayer(t.store.get(), { type: "solid", color: "#123456" }, 40, 30, "Solid");
    t.store.set(s.project);
    t.ctx.selection.set(s.trackId);
    await flush();
    expect(t.host.find((e) => e.cls.has("badge"))!.textContent).toBe("Solid color");
  });
});

describe("inspector: the layer's flips say they are the layer's own", () => {
  it("labels them as layer flips, explains rotation, and each switch sets its own flag", async () => {
    const t = mount(true);
    const flip = t.fieldOf("Flip layer")!;
    expect(flip).toBeDefined();
    expect(flip.title).toMatch(/own sides, before its rotation/);
    const h = t.host.find((e) => e.getAttribute("aria-label") === "Flip layer horizontally")!;
    const v = t.host.find((e) => e.getAttribute("aria-label") === "Flip layer vertically")!;
    expect(h.title).toBe(flip.title);
    expect(v.title).toBe(flip.title);
    expect(t.fieldOf("Flip H")).toBeUndefined();
    // On a quarter-turned layer the switch still means the layer's own axis:
    // Horizontal sets flipH (and leaves the rotation alone).
    t.store.set(setLayerTransform(t.store.get(), t.id, { rotate: 90 }));
    await flush();
    h.checked = true;
    h.fire("change");
    expect(t.layer().transform).toMatchObject({ flipH: true, flipV: false, rotate: 90 });
    v.checked = true;
    v.fire("change");
    expect(t.layer().transform).toMatchObject({ flipH: true, flipV: true, rotate: 90 });
  });
});

describe("inspector: Actual size and Fit land on whole pixels", () => {
  it("Actual size puts an odd-parity layer on the nearest whole-pixel offset", () => {
    // A 1000×500 photo on a 1001×500 canvas: centred, its left edge is at 0.5.
    const t = mount(true);
    t.store.set({ ...t.store.get(), timeline: { ...t.store.get().timeline, width: 1001 } });
    t.store.set(setLayerTransform(t.store.get(), t.id, { scale: 0.4, x: 0, y: 3 }));
    t.buttonReading("Actual size")!.fire("click");
    expect(t.layer().transform).toMatchObject({ scale: 1, x: 0.5, y: 3 });
    expect(t.commits).toHaveLength(1);
  });

  it("Fit to canvas centres exactly when it scales, and on whole pixels when the fit is 100%", () => {
    const t = mount(true);
    // 1000×500 on 1001×500: the fit is min(1.001, 1) = 1 — actual size.
    t.store.set({ ...t.store.get(), timeline: { ...t.store.get().timeline, width: 1001 } });
    t.store.set(setLayerTransform(t.store.get(), t.id, { scale: 0.4, x: 20, y: 7 }));
    t.buttonReading("Fit to canvas")!.fire("click");
    expect(t.layer().transform).toMatchObject({ scale: 1, x: 0.5, y: 0 });
    // 1000×500 on 2001×1500: fit 2.001 — resampled anyway, exactly centred.
    t.store.set({ ...t.store.get(), timeline: { ...t.store.get().timeline, width: 2001, height: 1500 } });
    t.buttonReading("Fit to canvas")!.fire("click");
    expect(t.layer().transform).toMatchObject({ x: 0, y: 0 });
    expect(t.layer().transform.scale).toBeCloseTo(2.001, 9);
  });
});

describe("inspector: a typed generator edit survives a click on another layer", () => {
  // The real solid section commits its fields on `change`, which a browser
  // fires when the field blurs. The canvas tools preventDefault their
  // pointerdown, so a click on another layer never blurs it; a field removed
  // while focused fires nothing. (A text layer has its own section since the
  // Text tool: its text is typed on the canvas, text/text-section.ts.)
  async function withText() {
    const t = mount(false);
    const photoId = t.id;
    const gen = { type: "solid", color: "#ffffff" } as const;
    const made = addGeneratorLayer(t.store.get(), gen, 94, 50, "Solid");
    t.store.set(made.project);
    const areas: El[] = [];
    spies.genSection = (ctx, target) => {
      const sec = new El("div");
      const area = new El("textarea");
      area.value = "Old";
      const session = (ctx as { session: { commit(fn: (p: ProjectFile) => ProjectFile): void } }).session;
      area.addEventListener("change", () =>
        session.commit((p) => updateMedia(p, target.media.id, { generator: { ...gen, color: area.value } })),
      );
      // A real blur: focus moves to <body>, and a changed value fires change.
      area.blur = () => {
        if (focus.active !== area) return;
        focus.active = null;
        if (area.value !== "Old") area.fire("change");
      };
      sec.appendChild(area);
      areas.push(area);
      return sec;
    };
    t.ctx.selection.set(made.trackId);
    await flush();
    const area = areas.at(-1)!;
    focus.active = area;
    area.value = "New";
    const textOf = () => {
      const g = findLayer(t.store.get(), made.trackId)!.media.generator;
      return g?.type === "solid" ? g.color : null;
    };
    return { ...t, photoId, textId: made.trackId, area, textOf };
  }

  it("a press on the canvas lands the text BEFORE the tool acts", async () => {
    const t = await withText();
    for (const fn of docPress) fn({ target: new El("canvas") });
    // Already committed, before the select tool would read the project.
    expect(t.textOf()).toBe("New");
    t.ctx.selection.set(t.photoId);
    await flush();
    expect(t.textOf()).toBe("New");
    expect(t.commits).toHaveLength(1);
    expect(t.host.find((e) => e.cls.has("insp-header__name"))!.textContent).toBe("p");
  });

  it("a selection change with the field still focused commits it to ITS layer first", async () => {
    const t = await withText();
    // No press at all (the selection moved some other way).
    t.ctx.selection.set(t.photoId);
    await flush();
    expect(t.textOf()).toBe("New");
    expect(t.commits).toHaveLength(1);
    // The panel now shows the photo, built once.
    expect(t.host.all((e) => e.cls.has("insp-header"))).toHaveLength(1);
    expect(t.host.find((e) => e.cls.has("insp-header__name"))!.textContent).toBe("p");
    expect(t.host.find((e) => e.cls.has("badge"))!.textContent).toBe("Photo");
  });
});

describe("inspector: the generator section's cleanup (0.9.4 fonts)", () => {
  // The real section hands back a cleanup that disposes its font picker, and
  // drops a commit still waiting for a font only once `closed()` reads true
  // (generated.fonts.test.ts): here, that the image inspector runs the cleanup
  // when it replaces the section and when it is disposed, and that `closed`
  // reads true only after dispose.
  async function withText() {
    const t = mount(false);
    const photoId = t.id;
    const gen = { type: "solid", color: "#ffffff" } as const;
    const made = addGeneratorLayer(t.store.get(), gen, 94, 50, "Solid");
    t.store.set(made.project);
    const cleaned: number[] = [];
    const closed: (() => boolean)[] = [];
    let built = 0;
    spies.genSection = (_ctx, _target, opts) => {
      const n = built++;
      cleaned[n] = 0;
      closed[n] = opts?.closed ?? (() => true);
      opts?.onCleanup?.(() => void cleaned[n]!++);
      return new El("div");
    };
    t.ctx.selection.set(made.trackId);
    await flush();
    return { ...t, photoId, cleaned, closed, built: () => built };
  }

  it("runs the section's cleanup when another layer replaces it", async () => {
    const t = await withText();
    expect(t.built()).toBe(1);
    expect(t.cleaned).toEqual([0]);
    t.ctx.selection.set(t.photoId);
    await flush();
    expect(t.cleaned).toEqual([1]);
    // Replaced, not closed: a commit still waiting for its font will land.
    expect(t.closed[0]!()).toBe(false);
  });

  it("runs the section's cleanup when the inspector is disposed", async () => {
    const t = await withText();
    expect(t.cleaned).toEqual([0]);
    expect(t.closed[0]!()).toBe(false);
    for (const m of mounted) m.dispose();
    mounted = [];
    expect(t.cleaned).toEqual([1]);
    // Closed: a commit still waiting for its font is dropped.
    expect(t.closed[0]!()).toBe(true);
  });
});

describe("inspector: a layer section's colour picker holds the panel (0.9.6)", () => {
  /** A solid layer selected, its section the spy: how many times it was
   *  built, and the options of the newest build. */
  async function withSolid() {
    const t = mount(false);
    const photoId = t.id;
    const made = addGeneratorLayer(t.store.get(), { type: "solid", color: "#123456" }, 40, 30, "Solid");
    t.store.set(made.project);
    let built = 0;
    let opts: GenOpts | undefined;
    spies.genSection = (_ctx, _target, o) => {
      built++;
      opts = o;
      return new El("div");
    };
    t.ctx.selection.set(made.trackId);
    await flush();
    const recolour = (c: string) => {
      const l = findLayer(t.store.get(), made.trackId)!;
      t.store.set(updateMedia(t.store.get(), l.media.id, { generator: { type: "solid", color: c } }));
    };
    const fake = () => {
      const calls = { close: 0, drop: 0 };
      return { calls, picker: { close: () => void calls.close++, dropPreview: () => void calls.drop++ } };
    };
    return { ...t, photoId, solidId: made.trackId, built: () => built, opts: () => opts!, recolour, fake };
  }

  it("a solid's live colour rebuilds the panel when no picker is open (the case the hold is for)", async () => {
    const t = await withSolid();
    expect(t.built()).toBe(1);
    t.recolour("#654321");
    await flush();
    expect(t.built()).toBe(2);
  });

  it("while the solid's picker is open its live colours rebuild nothing; the release rebuilds once", async () => {
    const t = await withSolid();
    const f = t.fake();
    const release = t.opts().holdRebuild!(f.picker);
    t.recolour("#654321");
    await flush();
    t.recolour("#abcdef");
    await flush();
    expect(t.built()).toBe(1);
    release();
    await flush();
    expect(t.built()).toBe(2);
    // a second release is no second hold given back
    release();
    const again = t.opts().holdRebuild!(f.picker);
    t.recolour("#010203");
    await flush();
    expect(t.built()).toBe(2);
    again();
    await flush();
    expect(t.built()).toBe(3);
    expect(f.calls).toEqual({ close: 0, drop: 0 });
  });

  it("selecting another layer while held still rebuilds", async () => {
    const t = await withSolid();
    t.opts().holdRebuild!(t.fake().picker);
    t.ctx.selection.set(t.photoId);
    await flush();
    expect(t.host.find((e) => e.cls.has("insp-header__name"))!.textContent).toBe("p");
    expect(t.host.find((e) => e.cls.has("badge"))!.textContent).toBe("Photo");
  });

  it("a crop starting closes the held picker", async () => {
    const t = await withSolid();
    const f = t.fake();
    t.opts().holdRebuild!(f.picker);
    t.ctx.mode.set("crop-layer");
    await flush();
    expect(f.calls.close).toBe(1);
  });

  it("the window-close drop reaches the held picker, and nothing once it is released", async () => {
    const t = await withSolid();
    const f = t.fake();
    const release = t.opts().holdRebuild!(f.picker);
    t.handle.dropPreview();
    expect(f.calls.drop).toBe(1);
    release();
    t.handle.dropPreview();
    expect(f.calls.drop).toBe(1);
  });

  it("a text layer's section gets the live gesture and the same hold", async () => {
    const t = mount(false);
    const g = { type: "text", text: "Hi", fontFamily: "Arial", sizePx: 20, color: "#102030", bold: false, italic: false } as const;
    const made = addGeneratorLayer(t.store.get(), g, 30, 25, "Text");
    t.store.set(made.project);
    let hooks: TextHooks | undefined;
    spies.textSection = (_ctx, _id, h) => {
      hooks = h;
      return new El("div");
    };
    t.ctx.selection.set(made.trackId);
    await flush();
    expect(hooks?.gesture).toBeTypeOf("function");
    expect(hooks?.pickerOpen).toBeTypeOf("function");
    // the gesture is the panel's own: live writes, one step on commit
    const before = t.store.get();
    const gs = hooks!.gesture!();
    const l = findLayer(before, made.trackId)!;
    gs.write(() => t.store.set(updateMedia(t.store.get(), l.media.id, { generator: { ...g, color: "#405060" } })));
    expect(t.commits).toHaveLength(0);
    gs.commit();
    expect(t.commits).toEqual([before]);
    // the hold: a crop closes the picker, the window-close drop reaches it
    const calls = { close: 0, drop: 0 };
    hooks!.pickerOpen!({ close: () => void calls.close++, dropPreview: () => void calls.drop++ });
    t.handle.dropPreview();
    t.ctx.mode.set("crop-layer");
    await flush();
    expect(calls).toEqual({ close: 1, drop: 1 });
  });
});

describe("inspector: a cut-out (0.9.7)", () => {
  // The photo (1000×500) with one cut-out above it: its own MediaRef of the
  // same file, windowed to the cut, and the spot on the photo. The box is not
  // square, not at 0 and not whole px, so a size read from the photo, from
  // the crop or unrounded would show.
  const BOX: [number, number, number, number] = [120.4, 40, 411.6, 299.7];

  function withClip(p: ProjectFile, trackId: string, fn: (c: Clip) => Clip): ProjectFile {
    const tracks = p.timeline.tracks.map((t) => (t.id === trackId ? { ...t, clips: [fn(t.clips[0]!), ...t.clips.slice(1)] } : t));
    return { ...p, timeline: { ...p.timeline, tracks } };
  }

  async function withPiece(transform: Partial<ClipTransform> = {}) {
    const t = mount(false);
    const photo = findLayer(t.store.get(), t.id)!;
    const made = insertLayer(
      t.store.get(),
      "Cut-out 1",
      { ...photo.media, id: "piece-media" },
      { ...photo.transform, x: 13, y: -7, crop: { x: 120, y: 40, w: 412, h: 300 }, ...transform },
      t.id,
      { piece: { box: BOX } },
    );
    t.store.set(withClip(made.project, t.id, (c) => ({ ...c, holes: [{ of: made.trackId, box: BOX }] })));
    t.ctx.selection.set(made.trackId);
    await flush();
    const cutSection = () =>
      t.host.find((e) => e.cls.has("insp-section") && e.children[0]?.textContent === "Cut-out");
    const fillButtons = () => t.fieldOf("Fill behind")!.find((e) => e.getAttribute("role") === "group")!.children;
    return { ...t, pieceId: made.trackId, cutSection, fillButtons, fillNow: () => pieceFillOf(t.store.get(), made.trackId) };
  }

  it("a piece shows Fill behind with None, Transparent and a colour, and no Crop", async () => {
    const t = await withPiece();
    expect(t.cutSection()).toBeDefined();
    expect(t.cutSection()!.style.display ?? "").toBe("");
    const [none, clear, color] = t.fillButtons();
    expect([none!.innerHTML, clear!.innerHTML]).toEqual(["None", "Transparent"]);
    expect(color!.cls.has("colorbtn")).toBe(true);
    // a new cut's spot is Transparent: that one reads as pressed
    expect([none, clear, color].map((b) => b!.getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
    expect(t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")).toBeUndefined();
    expect(t.host.find((e) => e.getAttribute("aria-label") === "Crop X")).toBeUndefined();
    // the photo it was cut from keeps its Crop and gets no Cut-out section
    t.ctx.selection.set(t.id);
    await flush();
    expect(t.cutSection()).toBeUndefined();
    expect(t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")).toBeDefined();
  });

  it("the header of a piece reads Cut-out and its box size", async () => {
    const t = await withPiece();
    const meta = t.host.find((e) => e.cls.has("insp-header__meta"))!;
    expect(meta.children.map((e) => e.textContent)).toEqual(["Cut-out", "412 × 300"]);
    t.ctx.selection.set(t.id);
    await flush();
    const photoMeta = t.host.find((e) => e.cls.has("insp-header__meta"))!;
    expect(photoMeta.children.map((e) => e.textContent)).toEqual(["Photo", "1000 × 500"]);
  });

  it("the section hides when the photo is deleted while the piece stays selected, without a rebuild", async () => {
    const t = await withPiece();
    const section = t.cutSection()!;
    t.store.set(removeLayer(t.store.get(), t.id));
    await flush();
    expect(t.fillNow()).toBeNull();
    expect(t.cutSection()).toBe(section);
    expect(section.style.display).toBe("none");
  });

  it("an undo that turns the piece back into a plain photo rebuilds the panel", async () => {
    const t = await withPiece();
    t.store.set(withClip(t.store.get(), t.pieceId, (c) => {
      const { piece: _piece, ...rest } = c;
      return rest;
    }));
    await flush();
    expect(t.cutSection()).toBeUndefined();
    expect(t.host.find((e) => e.cls.has("insp-header__meta"))!.children[0]!.textContent).toBe("Photo");
    expect(t.host.find((e) => e.getAttribute("aria-label") === "Crop layer")).toBeDefined();
  });

  it("None and Transparent are one undo step each", async () => {
    const t = await withPiece();
    const [none, clear] = t.fillButtons();
    none!.fire("click");
    expect(t.fillNow()).toBe("none");
    expect(t.commits).toHaveLength(1);
    await flush();
    expect(t.fillButtons()[0]!.getAttribute("aria-pressed")).toBe("true");
    clear!.fire("click");
    expect(t.fillNow()).toBe("transparent");
    expect(t.commits).toHaveLength(2);
    // the same choice again is no step
    clear!.fire("click");
    expect(t.commits).toHaveLength(2);
  });

  it("a colour previews live and lands as one undo step per pick", async () => {
    const t = await withPiece();
    const before = t.store.get();
    fill.drive.open();
    fill.drive.preview("#00ff00");
    fill.drive.preview("#ff0000");
    expect(t.fillNow()).toBe("#ff0000");
    expect(t.commits).toHaveLength(0);
    fill.drive.pick("#3366cc");
    expect(t.fillNow()).toBe("#3366cc");
    expect(t.commits).toEqual([before]);
    // the picker's closing commit on that pick adds nothing
    fill.state.opts!.onCommit("#3366cc");
    fill.state.opts!.onClose?.();
    expect(t.commits).toEqual([before]);
    await flush();
    expect(t.fillButtons()[2]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("Escape goes back to Transparent, with no step", async () => {
    const t = await withPiece();
    const before = t.store.get();
    fill.drive.open();
    fill.drive.preview("#123456");
    expect(t.fillNow()).toBe("#123456");
    fill.drive.escape();
    expect(t.fillNow()).toBe("transparent");
    expect(t.store.get()).toBe(before);
    expect(t.commits).toHaveLength(0);
  });

  it("Escape after a landed pick takes it off again, as its own step", async () => {
    const t = await withPiece();
    fill.drive.open();
    fill.drive.pick("#123456");
    expect(t.commits).toHaveLength(1);
    fill.drive.escape();
    expect(t.fillNow()).toBe("transparent");
    expect(t.commits).toHaveLength(2);
  });

  it("closing the picker with nothing tried picks nothing (it opened on white)", async () => {
    const t = await withPiece();
    const before = t.store.get();
    fill.drive.open();
    fill.state.opts!.onCommit("#ffffff");
    fill.state.opts!.onClose?.();
    expect(t.fillNow()).toBe("transparent");
    expect(t.store.get()).toBe(before);
    expect(t.commits).toHaveLength(0);
  });

  it("the window closing mid-preview keeps only a finished pick", async () => {
    const t = await withPiece();
    t.fillButtons()[0]!.fire("click"); // None
    await flush();
    const atNone = t.store.get();
    fill.drive.open();
    fill.drive.preview("#abcdef");
    t.handle.dropPreview();
    expect(t.fillNow()).toBe("none");
    expect(t.store.get()).toBe(atNone);

    fill.drive.open();
    fill.drive.pick("#102030");
    fill.drive.preview("#405060");
    t.handle.dropPreview();
    expect(t.fillNow()).toBe("#102030");
  });

  it("Fit to canvas fits a squished piece and keeps the squish; Actual size removes it", async () => {
    const t = await withPiece({ scale: 0.5, sy: 2 });
    // 412 × 300 shown at sy 2 is 412 × 600 tall: the 500 px height decides.
    t.buttonReading("Fit to canvas")!.fire("click");
    expect(t.layer().transform.scale).toBe(1); // (the photo is unchanged)
    const piece = () => findLayer(t.store.get(), t.pieceId)!.transform;
    expect(piece().scale).toBeCloseTo(500 / 600, 12);
    expect(piece().sy).toBe(2);
    t.buttonReading("Actual size")!.fire("click");
    expect(piece().scale).toBe(1);
    expect("sy" in piece()).toBe(false);
  });

  describe("the size fields", () => {
    const shown = (e: { style: Record<string, string> } | undefined): boolean => e !== undefined && (e.style.display ?? "") !== "none";
    const input = (f: El): El => f.find((e) => e.tagName === "INPUT")!;

    async function fields(transform: Partial<ClipTransform>) {
      const t = await withPiece(transform);
      const scale = () => t.fieldOf("Scale (%)")!;
      // the row that holds the two sides
      const sides = () => t.fieldOf("Width (%)")!.parentNode!;
      const width = () => input(t.fieldOf("Width (%)")!);
      const height = () => input(t.fieldOf("Height (%)")!);
      const piece = () => findLayer(t.store.get(), t.pieceId)!.transform;
      return { ...t, scale, sides, width, height, piece };
    }

    it("a piece without a squish shows the one Scale (%)", async () => {
      const t = await fields({ scale: 0.8 });
      expect(shown(t.scale())).toBe(true);
      expect(shown(t.sides())).toBe(false);
      expect(input(t.scale()).value).toBe("80");
    });

    it("a squished piece shows its width and its height instead, each as it looks", async () => {
      const t = await fields({ scale: 0.8, sy: 0.625 });
      expect(shown(t.scale())).toBe(false);
      expect(shown(t.sides())).toBe(true);
      expect([t.width().value, t.height().value]).toEqual(["80", "50"]);
      // turned a quarter, the piece looks 50 % wide and 80 % tall
      t.store.set(setLayerTransform(t.store.get(), t.pieceId, { rotate: 90 }));
      await flush();
      expect([t.width().value, t.height().value]).toEqual(["50", "80"]);
    });

    it("a typed height changes the height alone, in one step", async () => {
      const t = await fields({ scale: 0.8, sy: 0.625 });
      const steps = t.commits.length;
      t.height().value = "30";
      t.height().fire("input");
      expect(t.piece().scale).toBe(0.8);
      expect(t.piece().scale * t.piece().sy!).toBeCloseTo(0.3, 12);
      t.height().fire("change");
      expect(t.commits.length).toBe(steps + 1);
      expect(t.width().value).toBe("80");
      // and a typed width leaves that height where it is
      t.width().value = "120";
      t.width().fire("input");
      t.width().fire("change");
      expect(t.piece().scale).toBe(1.2);
      expect(t.piece().scale * t.piece().sy!).toBeCloseTo(0.3, 12);
      expect(t.commits.length).toBe(steps + 2);
    });

    it("the fields follow the squish as it comes and goes, without a rebuild", async () => {
      const t = await fields({ scale: 0.8 });
      const scale = t.scale();
      const sides = t.sides();
      // a pull on a side handle
      t.store.set(setLayerTransform(t.store.get(), t.pieceId, { scale: 1, sy: 0.8 }));
      await flush();
      expect(t.scale()).toBe(scale);
      expect([shown(scale), shown(sides)]).toEqual([false, true]);
      expect([t.width().value, t.height().value]).toEqual(["100", "80"]);
      t.buttonReading("Actual size")!.fire("click");
      await flush();
      expect([shown(scale), shown(sides)]).toEqual([true, false]);
      expect(input(scale).value).toBe("100");
    });

    it("a photo keeps the one Scale (%)", async () => {
      const t = await fields({ scale: 0.8, sy: 0.625 });
      t.ctx.selection.set(t.id);
      await flush();
      expect(shown(t.scale())).toBe(true);
      expect(shown(t.sides())).toBe(false);
    });
  });

  it("fitScale counts sy before a quarter turn swaps the sides", () => {
    const t = { rotate: 90, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1, sy: 2, crop: { x: 0, y: 0, w: 412, h: 300 } } as const;
    // turned: 600 wide, 412 tall on a 1000 × 500 canvas
    expect(fitScale(t, 1000, 500, 1000, 500)).toBeCloseTo(Math.min(1000 / 600, 500 / 412), 12);
    expect(fitScale({ ...t, rotate: 0 }, 1000, 500, 1000, 500)).toBeCloseTo(Math.min(1000 / 412, 500 / 600), 12);
  });
});
