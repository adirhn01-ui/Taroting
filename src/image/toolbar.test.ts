import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectFile } from "../core/types";
import { Store } from "../core/store";
import { DEFAULT_SETTINGS } from "../core/types";
import { settingsStore } from "../core/session";
import { createToolStore } from "./tool-state";
import { blockShortcuts, shortcutsBlocked } from "../core/shortcuts";

const target = vi.hoisted(() => ({ create: true }));
vi.mock("./layers", () => ({
  drawingTarget: () => (target.create ? { create: { above: null } } : { trackId: "t-draw" }),
}));
vi.mock("./icons", () => ({ imgIcon: (n: string) => `<svg data-i="${n}"></svg>` }));

/** Cut out's shape writes to Settings (the real one goes through ipc). */
const settingsWrites = vi.hoisted(() => [] as unknown[]);
vi.mock("../core/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../core/session")>()),
  updateSettings: async (patch: unknown) => {
    settingsWrites.push(patch);
  },
}));
/** How many shape choosers were built: none until the pop-up opens for Cut out. */
const chooser = vi.hoisted(() => ({ mounts: 0 }));
vi.mock("./ink/cut-shape-panel", async (importOriginal) => {
  const real = await importOriginal<typeof import("./ink/cut-shape-panel")>();
  return {
    ...real,
    mountCutShapeChooser: (...a: Parameters<typeof real.mountCutShapeChooser>) => {
      chooser.mounts++;
      return real.mountCutShapeChooser(...a);
    },
  };
});

/** Every picker opened, with the options it was opened on and its close count. */
type PickerOpts = { label: string; onPreview(h: string): void; onCommit(h: string): void; onClose(): void };
const pickers = vi.hoisted(() => [] as { opts: PickerOpts; closes: number }[]);
/** Colours handed to the recent-colour shelf (the real one writes settings). */
const recents = vi.hoisted(() => [] as string[]);
vi.mock("../ui/color-button", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/color-button")>()),
  pushRecentColor: (hex: string) => {
    recents.push(hex);
  },
}));
vi.mock("../ui/color-picker", () => ({
  openColorPicker: (opts: PickerOpts) => {
    const rec = { opts, closes: 0 };
    pickers.push(rec);
    let open = true;
    return {
      close: () => {
        rec.closes++;
        if (!open) return;
        open = false;
        opts.onClose();
      },
    };
  },
}));

const {
  mountToolbar,
  inkPresets,
  withRecent,
  sliderToSize,
  sizeToSlider,
  dotDiameter,
  BASE_INK_COLORS,
  HINT_NOTHING_TO_ERASE,
  presetOf,
  applyBrushPatch,
  applyShapePatch,
} = await import("./toolbar");
const { inkDotDiameter } = await import("./ink/sizes");

/* ---------------- a fake DOM that counts every write ---------------- */

let writes: string[] = [];
type Handler = (e: unknown) => void;

class El {
  children: El[] = [];
  parentNode: El | null = null;
  dataset: Record<string, string> = {};
  private _hidden = false;
  private _title = "";
  private _value = "";
  private _text = "";
  private cls = new Set<string>();
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<Handler>>();
  type = "";
  min = "";
  max = "";
  step = "";
  innerHTML = "";
  style: Record<string, unknown>;
  constructor(readonly tagName: string) {
    const style: Record<string, unknown> = {};
    this.style = new Proxy(style, {
      set: (o, k, v) => {
        writes.push(`style.${String(k)}`);
        o[k as string] = v;
        return true;
      },
    });
  }
  set className(v: string) {
    this.cls = new Set(v.split(" ").filter(Boolean));
  }
  get className(): string {
    return [...this.cls].join(" ");
  }
  classList = {
    toggle: (c: string, on?: boolean): boolean => {
      const want = on ?? !this.cls.has(c);
      if (want !== this.cls.has(c)) writes.push(`class.${c}`);
      if (want) this.cls.add(c);
      else this.cls.delete(c);
      return want;
    },
    contains: (c: string) => this.cls.has(c),
  };
  get hidden(): boolean {
    return this._hidden;
  }
  set hidden(v: boolean) {
    writes.push("hidden");
    this._hidden = v;
  }
  get title(): string {
    return this._title;
  }
  set title(v: string) {
    writes.push("title");
    this._title = v;
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    writes.push("value");
    this._value = v;
  }
  get textContent(): string {
    return this._text;
  }
  set textContent(v: string) {
    this._text = v;
  }
  setAttribute(k: string, v: string): void {
    writes.push(`attr.${k}`);
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(c: El): El {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs: El[]): void {
    for (const c of cs) this.appendChild(c);
  }
  remove(): void {
    if (!this.parentNode) return;
    const s = this.parentNode.children;
    s.splice(s.indexOf(this), 1);
    this.parentNode = null;
  }
  contains(n: unknown): boolean {
    if (n === this) return true;
    return this.children.some((c) => c.contains(n));
  }
  addEventListener(t: string, fn: Handler): void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.listeners.get(t)?.delete(fn);
  }
  fire(t: string, e: unknown = {}): void {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e);
  }
  blur(): void {}
  focus(): void {}
  tabIndex = 0;
  /** only a ".class" selector */
  closest(sel: string): El | null {
    const c = sel.startsWith(".") ? sel.slice(1) : null;
    if (c === null) throw new Error(`unsupported selector ${sel}`);
    let e: El | null = this;
    while (e) {
      if (e.classList.contains(c)) return e;
      e = e.parentNode;
    }
    return null;
  }
  /** canvas: no 2D context here (the sample painter then paints nothing) */
  getContext(): null {
    return null;
  }
  get firstChild(): El | null {
    return this.children[0] ?? null;
  }
  removeChild(c: El): El {
    c.remove();
    return c;
  }
  /** only the selectors the pop-up asks for */
  querySelector(sel: string): El | null {
    if (sel === '[aria-checked="true"]') return this.find((e) => e.getAttribute("aria-checked") === "true") ?? null;
    if (sel !== 'input[type="range"]') throw new Error(`unsupported selector ${sel}`);
    return this.find((e) => e.tagName === "input" && e.type === "range") ?? null;
  }
  /** depth-first find */
  find(pred: (e: El) => boolean): El | undefined {
    for (const c of this.children) {
      if (pred(c)) return c;
      const d = c.find(pred);
      if (d) return d;
    }
    return undefined;
  }
}

beforeEach(() => {
  writes = [];
  target.create = true;
  vi.stubGlobal("document", {
    createElement: (t: string) => new El(t),
    addEventListener: () => {},
    removeEventListener: () => {},
    activeElement: null,
  });
  settingsStore.set({
    ...DEFAULT_SETTINGS,
    shortcuts: { ...DEFAULT_SETTINGS.shortcuts, imgPen: "Shift+P", imgMarker: "" },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  settingsStore.set(DEFAULT_SETTINGS);
});

function mount() {
  const host = new El("div");
  const tools = createToolStore();
  const session = { store: new Store<ProjectFile>({ timeline: {} } as ProjectFile), get project() {
    return this.store.get();
  } };
  const ctx = {
    tools,
    session,
    selection: new Store<string | null>(null),
    registerOverlay: () => () => {},
    stage: new El("div"),
    view: { clientToCanvas: (x: number, y: number) => ({ x, y }) },
  };
  const handle = mountToolbar(host as never, ctx as never);
  const tool = (id: string) => host.find((e) => e.dataset.tool === id)!;
  const byClass = (c: string) => host.find((e) => e.classList.contains(c))!;
  return { host, tools, ctx, handle, tool, byClass };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("toolbar paint", () => {
  it("writes nothing when a notification changes nothing it shows", async () => {
    const t = mount();
    await flush();
    writes = [];
    // A colour drag re-notifies the tool store with a new object every frame;
    // with the tool on select, nothing the row shows depends on it.
    t.tools.set({ ...t.tools.get(), colors: { ...t.tools.get().colors, pen: "#101010" } });
    t.tools.set({ ...t.tools.get() });
    t.ctx.selection.set("t-photo");
    settingsStore.set({ ...settingsStore.get() });
    await flush();
    expect(writes).toEqual([]);
    t.handle.dispose();
  });

  it("flips only the two tool buttons that changed, and shows the tool's controls", async () => {
    const t = mount();
    await flush();
    writes = [];
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    expect(writes.filter((w) => w === "class.btn--on")).toHaveLength(2);
    expect(writes.filter((w) => w === "attr.aria-pressed")).toHaveLength(2);
    expect(t.tool("brush").classList.contains("btn--on")).toBe(true);
    expect(t.tool("brush").getAttribute("aria-pressed")).toBe("true");
    expect(t.tool("select").getAttribute("aria-pressed")).toBe("false");
    expect(t.byClass("imged-swatch-btn").hidden).toBe(false);
    expect(t.byClass("imged-brush").hidden).toBe(false);
    expect(t.byClass("imged-seg").hidden).toBe(true);
    expect(t.byClass("imged-shape").hidden).toBe(true);
    // the same notification again writes nothing
    writes = [];
    t.tools.set({ ...t.tools.get() });
    await flush();
    expect(writes).toEqual([]);
    t.handle.dispose();
  });

  it("titles carry the LIVE chord, and none when unbound", async () => {
    const t = mount();
    // the Brush is titled for the preset in hand, with that preset's chord
    expect(t.tool("brush").title).toBe("Brush: Pen (Shift+P)");
    expect(t.tool("eraser").title).toBe(`Eraser (${DEFAULT_SETTINGS.shortcuts.imgEraser})`);
    t.tools.set({ ...t.tools.get(), brush: "pencil" });
    await flush();
    expect(t.tool("brush").title).toBe(`Brush: Pencil (${DEFAULT_SETTINGS.shortcuts.imgPencil})`);
    t.tools.set({ ...t.tools.get(), tool: "marker" });
    await flush();
    expect(t.tool("brush").title).toBe("Brush: Marker");
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    settingsStore.set({ ...settingsStore.get(), shortcuts: { ...settingsStore.get().shortcuts, imgPen: "Q" } });
    await flush();
    expect(t.tool("brush").title).toBe("Brush: Pen (Q)");
    t.handle.dispose();
  });

  it("eraser: no colour, the Whole | Part pair, and the hint only with nothing to cut", async () => {
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "eraser" });
    await flush();
    expect(t.byClass("imged-swatch-btn").hidden).toBe(true);
    const seg = t.byClass("imged-seg");
    expect(seg.hidden).toBe(false);
    expect(seg.getAttribute("aria-label")).toBe("Erase");
    expect(seg.children.map((b) => b.textContent)).toEqual(["Whole", "Part"]);
    expect(seg.children.map((b) => b.title)).toEqual(["Remove each mark the eraser touches", "Rub out only the part the eraser touches"]);
    seg.children[1]!.fire("click");
    expect(t.tools.get().eraserMode).toBe("pixel");
    seg.children[0]!.fire("click");
    expect(t.tools.get().eraserMode).toBe("stroke");
    const hint = t.byClass("imged-hint");
    expect(hint.textContent).toBe(HINT_NOTHING_TO_ERASE);
    // stroke mode never shows it
    expect(hint.hidden).toBe(true);
    t.tools.set({ ...t.tools.get(), eraserMode: "pixel" });
    await flush();
    expect(hint.hidden).toBe(false);
    target.create = false;
    t.ctx.selection.set("t-draw");
    await flush();
    expect(hint.hidden).toBe(true);
    t.handle.dispose();
  });

  it("the size dot follows the ACTIVE tool's size: the ink scale for brushes, the text scale for Text", async () => {
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "marker" });
    await flush();
    const dot = t.byClass("imged-brush__dot");
    // 18 picture px on the 0.5..1000 ink scale (not the text 1..200 one)
    expect(inkDotDiameter(18)).not.toBe(dotDiameter(18));
    expect(dot.style.width).toBe(`${inkDotDiameter(18)}px`);
    t.tools.set({ ...t.tools.get(), tool: "text" });
    await flush();
    expect(dot.style.width).toBe(`${dotDiameter(32)}px`);
    expect(t.byClass("imged-brush__slider").value).toBe(String(sizeToSlider(32)));
    // the Text slider writes the text size only
    const slider = t.byClass("imged-brush__slider");
    slider.value = String(sizeToSlider(40));
    slider.fire("input");
    await flush();
    expect(t.tools.get().sizes.text).toBe(40);
    expect(t.tools.get().sizes.marker).toBe(18);
    t.handle.dispose();
  });

  it("the colour picker closes when the tool it edits changes, not when its own colour does", async () => {
    pickers.length = 0;
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    t.byClass("imged-swatch-btn").fire("click");
    await flush();
    expect(pickers).toHaveLength(1);
    expect(pickers[0]!.opts.label).toBe("Pen color");
    // its own previews re-notify the tool store: the picker stays open
    pickers[0]!.opts.onPreview("#224466");
    await flush();
    expect(t.tools.get().colors.pen).toBe("#224466");
    expect(pickers[0]!.closes).toBe(0);
    // a shortcut switches to the marker (a tool that HAS a colour): closed
    t.tools.set({ ...t.tools.get(), tool: "marker" });
    await flush();
    expect(pickers[0]!.closes).toBe(1);
    // and the next click opens one for the marker
    t.byClass("imged-swatch-btn").fire("click");
    await flush();
    expect(pickers).toHaveLength(2);
    expect(pickers[1]!.opts.label).toBe("Marker color");
    t.handle.dispose();
  });

  it("clicking a tool selects it", async () => {
    const t = mount();
    t.tool("shape").fire("click");
    expect(t.tools.get().tool).toBe("shape");
    await flush();
    expect(t.byClass("imged-shape").hidden).toBe(false);
    t.handle.dispose();
  });
});

describe("the Brush button (0.9.6)", () => {
  it("is the one button for the three presets", () => {
    const t = mount();
    const tools = (e: El): El[] => [...(e.dataset.tool ? [e] : []), ...e.children.flatMap(tools)];
    expect(tools(t.host).map((e) => e.dataset.tool)).toEqual(["select", "brush", "eraser", "shape", "text", "cutout"]);
    expect(t.tool("brush").getAttribute("aria-label")).toBe("Brush");
    t.handle.dispose();
  });

  it("is pressed for every preset and wears the preset's own icon", async () => {
    const t = mount();
    for (const kind of ["pen", "pencil", "marker"] as const) {
      t.tools.set({ ...t.tools.get(), tool: kind });
      await flush();
      expect(t.tool("brush").classList.contains("btn--on"), kind).toBe(true);
      expect(t.tool("brush").innerHTML, kind).toBe(`<svg data-i="${kind}"></svg>`);
    }
    t.tools.set({ ...t.tools.get(), tool: "eraser" });
    await flush();
    expect(t.tool("brush").classList.contains("btn--on")).toBe(false);
    // off the brush, it still shows the preset it will pick: the last one,
    // or (a state written with `tool` only) the one `brush` names
    expect(t.tool("brush").innerHTML).toBe(`<svg data-i="pen"></svg>`);
    t.handle.dispose();
  });

  it("from another tool picks the preset in hand; a second click opens its pop-up", async () => {
    const t = mount();
    t.tools.set({ ...t.tools.get(), brush: "marker" });
    t.tool("brush").fire("click");
    expect(t.tools.get().tool).toBe("marker");
    expect(t.tools.get().brush).toBe("marker");
    await flush();
    const flyout = t.byClass("imged-brush__flyout");
    expect(flyout.hidden).toBe(true);
    t.tool("brush").fire("click");
    expect(flyout.hidden).toBe(false);
    expect(t.byClass("imged-brush__btn").getAttribute("aria-expanded")).toBe("true");
    t.tool("brush").fire("click");
    expect(flyout.hidden).toBe(true);
    t.handle.dispose();
  });

  it("the size button is named for the family it opens", async () => {
    const t = mount();
    const btn = t.byClass("imged-brush__btn");
    for (const [tool, title] of [
      ["pencil", "Brush settings"],
      ["eraser", "Eraser settings"],
      ["shape", "Shape settings"],
      ["text", "Size: 32 px"],
    ] as const) {
      t.tools.set({ ...t.tools.get(), tool });
      await flush();
      expect(btn.title, tool).toBe(title);
      expect(btn.getAttribute("aria-label"), tool).toBe(title);
    }
    t.handle.dispose();
  });

  it("the pop-up holds the preset list for a preset, and a preset switch keeps the same panel", async () => {
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "pencil" });
    await flush();
    t.byClass("imged-brush__btn").fire("click");
    const flyout = t.byClass("imged-brush__flyout");
    expect(flyout.classList.contains("imged-brush__flyout--panel")).toBe(true);
    const rows = flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
    expect(rows.children.map((r) => r.getAttribute("data-preset"))).toEqual(["pen", "pencil", "marker"]);
    expect(rows.children.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    // the Text row is out of the way
    expect(t.byClass("imged-brush__text").hidden).toBe(true);
    const panel = flyout.find((e) => e.classList.contains("ink-panel--brush"))!;
    // a row click picks that preset; the pop-up keeps its panel
    rows.children[2]!.fire("click", { detail: 1 });
    expect(t.tools.get().tool).toBe("marker");
    expect(t.tools.get().brush).toBe("marker");
    await flush();
    expect(flyout.find((e) => e.classList.contains("ink-panel--brush"))).toBe(panel);
    expect(rows.children.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
    // the panel's Size acts on the preset in hand, in picture px
    const range = panel.find((e) => e.tagName === "input" && e.type === "range" && e.getAttribute("aria-label") === "Size in pixels")!;
    range.value = "1000";
    range.fire("input");
    expect(t.tools.get().sizes.marker).toBe(1000);
    expect(t.tools.get().sizes.pen).toBe(4);
    // Eraser: the panel family changes, so the panel is rebuilt
    t.tools.set({ ...t.tools.get(), tool: "eraser" });
    await flush();
    expect(flyout.find((e) => e.classList.contains("ink-panel--brush"))).toBeUndefined();
    expect(flyout.find((e) => e.classList.contains("ink-panel--eraser"))).toBeDefined();
    // closing the pop-up leaves no panel behind
    t.byClass("imged-brush__btn").fire("click");
    expect(flyout.hidden).toBe(true);
    expect(flyout.find((e) => e.classList.contains("ink-panel"))).toBeUndefined();
    t.handle.dispose();
  });

  it("Enter on More (or a select) is its own; Enter on the size field and Escape close the pop-up", async () => {
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    t.byClass("imged-brush__btn").fire("click");
    const flyout = t.byClass("imged-brush__flyout");
    const key = (k: string, target: El) => ({ key: k, target, preventDefault() {}, stopPropagation() {} });
    const more = flyout.find((e) => e.classList.contains("ink-more"))!;
    const body = flyout.find((e) => e.classList.contains("ink-more__body"))!;
    // More starts closed
    expect(body.hidden).toBe(true);
    flyout.fire("keydown", key("Enter", more));
    expect(flyout.hidden).toBe(false);
    more.fire("click", { detail: 0 });
    expect(body.hidden).toBe(false);
    const select = flyout.find((e) => e.tagName === "select")!;
    flyout.fire("keydown", key("Enter", select));
    expect(flyout.hidden).toBe(false);
    const num = flyout.find((e) => e.tagName === "input" && e.type === "number")!;
    flyout.fire("keydown", key("Enter", num));
    expect(flyout.hidden).toBe(true);
    // reopened, More is closed again (a fresh panel), and Escape closes it all
    t.byClass("imged-brush__btn").fire("click");
    expect(flyout.find((e) => e.classList.contains("ink-more__body"))!.hidden).toBe(true);
    flyout.fire("keydown", key("Escape", more));
    expect(flyout.hidden).toBe(true);
    t.handle.dispose();
  });

  describe("Escape after a mouse click blurred a pop-up control", () => {
    /** A document that keeps its keydown listeners by phase and delivers a
     *  key the way a browser does: capture first, then (unless stopped) the
     *  bubble listeners. Focus is on the page itself (activeElement = body). */
    const docWithKeys = () => {
      const body = new El("body");
      const capture = new Set<Handler>();
      const bubble = new Set<Handler>();
      const doc = {
        createElement: (t: string) => new El(t),
        body,
        activeElement: body as El | null,
        addEventListener: (t: string, fn: Handler, cap?: boolean) => {
          if (t === "keydown") (cap ? capture : bubble).add(fn);
        },
        removeEventListener: (t: string, fn: Handler, cap?: boolean) => {
          if (t === "keydown") (cap ? capture : bubble).delete(fn);
        },
      };
      vi.stubGlobal("document", doc);
      const press = (k: string) => {
        let stopped = false;
        let prevented = false;
        const e = {
          key: k,
          target: body,
          repeat: false,
          get defaultPrevented() {
            return prevented;
          },
          preventDefault() {
            prevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
        };
        for (const fn of [...capture]) fn(e);
        if (!stopped) for (const fn of [...bubble]) fn(e);
        return e;
      };
      return { doc, body, capture, bubble, press };
    };

    const openOnPen = async () => {
      const d = docWithKeys();
      const t = mount();
      t.tools.set({ ...t.tools.get(), tool: "pen" });
      await flush();
      const sizeBtn = t.byClass("imged-brush__btn");
      let focused = 0;
      sizeBtn.focus = () => {
        focused++;
        d.doc.activeElement = sizeBtn;
      };
      sizeBtn.fire("click");
      const flyout = t.byClass("imged-brush__flyout");
      expect(flyout.hidden).toBe(false);
      expect(shortcutsBlocked()).toBe(true);
      return { ...d, t, sizeBtn, flyout, focused: () => focused };
    };

    it("a preset row clicked with the mouse, then Escape: the pop-up closes and gives the keys back", async () => {
      const o = await openOnPen();
      const rows = o.flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
      // Pencil: the same family, so the panel only syncs and focus stays on the page
      rows.children[1]!.fire("click", { detail: 1 });
      expect(o.t.tools.get().tool).toBe("pencil");
      await flush();
      expect(o.flyout.hidden).toBe(false);
      const e = o.press("Escape");
      expect(o.flyout.hidden).toBe(true);
      expect(o.sizeBtn.getAttribute("aria-expanded")).toBe("false");
      expect(shortcutsBlocked()).toBe(false);
      expect(e.defaultPrevented).toBe(true);
      expect(o.focused()).toBe(1);
      // nothing of the pop-up keeps listening once it is closed
      expect(o.bubble.size).toBe(0);
      o.t.handle.dispose();
    });

    it("More clicked with the mouse, then Escape: the same", async () => {
      const o = await openOnPen();
      const more = o.flyout.find((e) => e.classList.contains("ink-more"))!;
      more.fire("click", { detail: 1 });
      expect(o.flyout.find((e) => e.classList.contains("ink-more__body"))!.hidden).toBe(false);
      o.press("Escape");
      expect(o.flyout.hidden).toBe(true);
      expect(shortcutsBlocked()).toBe(false);
      expect(o.focused()).toBe(1);
      o.t.handle.dispose();
    });

    it("a surface opened over the pop-up takes its Escape first, and the pop-up stays", async () => {
      const o = await openOnPen();
      // what the colour picker does: a capture listener that claims Escape
      const releaseOver = blockShortcuts();
      const over: Handler = (e) => {
        const k = e as { key: string; preventDefault(): void; stopPropagation(): void };
        if (k.key !== "Escape") return;
        k.preventDefault();
        k.stopPropagation();
      };
      o.capture.add(over);
      o.press("Escape");
      expect(o.flyout.hidden).toBe(false);
      o.capture.delete(over);
      releaseOver();
      // a key someone already handled is not taken again either
      o.bubble.forEach((fn) => fn({ key: "Escape", defaultPrevented: true, preventDefault() {} }));
      expect(o.flyout.hidden).toBe(false);
      // other keys pass through untouched
      o.press("b");
      expect(o.flyout.hidden).toBe(false);
      o.press("Escape");
      expect(o.flyout.hidden).toBe(true);
      expect(shortcutsBlocked()).toBe(false);
      o.t.handle.dispose();
    });

    it("dispose while open removes the document listener and gives the keys back", async () => {
      const o = await openOnPen();
      o.t.handle.dispose();
      expect(o.bubble.size).toBe(0);
      expect(shortcutsBlocked()).toBe(false);
    });
  });

  it("Shapes: the Fill pair shows for rectangles and ellipses only; None clears the fill", async () => {
    pickers.length = 0;
    const t = mount();
    t.tools.set({ ...t.tools.get(), tool: "shape", shape: "arrow", shapeFill: "#ff0000" });
    await flush();
    const none = t.byClass("imged-fill-none");
    const fill = t.byClass("imged-fill-btn");
    expect(none.hidden).toBe(true);
    expect(fill.hidden).toBe(true);
    // the same word the PDF editor uses for this choice
    expect(none.title).toBe("None");
    expect(none.getAttribute("aria-label")).toBe("None");
    expect(t.byClass("imged-swatch-btn").title).toBe("Line color");
    for (const [shape, shown] of [
      ["rect", true],
      ["ellipse", true],
      ["line", false],
    ] as const) {
      t.tools.set({ ...t.tools.get(), shape });
      await flush();
      expect(none.hidden, shape).toBe(!shown);
      expect(fill.hidden, shape).toBe(!shown);
    }
    // the fill is kept while a line is chosen
    expect(t.tools.get().shapeFill).toBe("#ff0000");
    t.tools.set({ ...t.tools.get(), shape: "rect" });
    await flush();
    expect(none.getAttribute("aria-pressed")).toBe("false");
    none.fire("click");
    expect(t.tools.get().shapeFill).toBeNull();
    await flush();
    expect(none.getAttribute("aria-pressed")).toBe("true");
    // the fill colour opens the shared picker as "Fill color"
    fill.fire("click");
    await flush();
    expect(pickers).toHaveLength(1);
    expect(pickers[0]!.opts.label).toBe("Fill color");
    pickers[0]!.opts.onPreview("#00AA00");
    expect(t.tools.get().shapeFill).toBe("#00aa00");
    // switching to a line closes the fill picker (its previews would land nowhere)
    t.tools.set({ ...t.tools.get(), shape: "line" });
    await flush();
    expect(pickers[0]!.closes).toBe(1);
    t.handle.dispose();
  });

  it("Shapes: closing the Fill color without a pick leaves None on", async () => {
    // The picker reports Escape, a click outside and the button again as a
    // commit of the colour it opened on, which is white from None.
    const cases: { previews: string[]; commit: string; fill: string | null; recent: string[] }[] = [
      { previews: [], commit: "#ffffff", fill: null, recent: [] },
      { previews: ["#00aa00"], commit: "#ffffff", fill: null, recent: [] },
      { previews: ["#00aa00", "#FFFFFF"], commit: "#ffffff", fill: "#ffffff", recent: [] },
      { previews: ["#00aa00"], commit: "#00aa00", fill: "#00aa00", recent: ["#00aa00"] },
    ];
    for (const c of cases) {
      const label = `${c.previews.join(",")} → ${c.commit}`;
      pickers.length = 0;
      recents.length = 0;
      const t = mount();
      t.tools.set({ ...t.tools.get(), tool: "shape", shape: "rect", shapeFill: null });
      await flush();
      t.byClass("imged-fill-btn").fire("click");
      await flush();
      expect(pickers, label).toHaveLength(1);
      const p = pickers[0]!.opts;
      for (const h of c.previews) p.onPreview(h);
      p.onCommit(c.commit);
      p.onClose();
      await flush();
      expect(t.tools.get().shapeFill, label).toBe(c.fill);
      expect(t.byClass("imged-fill-none").getAttribute("aria-pressed"), label).toBe(String(c.fill === null));
      expect(recents, label).toEqual(c.recent);
      t.handle.dispose();
    }
  });
});

describe("panel patches (0.9.6)", () => {
  it("act on the preset in hand, the `presetOf` rule: a state with `tool` only still reads its preset", () => {
    const base = createToolStore().get();
    expect(presetOf({ ...base, tool: "pencil" })).toBe("pencil");
    expect(presetOf({ ...base, tool: "eraser", brush: "marker" })).toBe("marker");
    const s = { ...base, tool: "pencil" as const };
    const a = applyBrushPatch(s, { size: 2.26 });
    expect(a.sizes.pencil).toBe(2.3);
    expect(a.sizes.pen).toBe(base.sizes.pen);
    expect(applyBrushPatch(s, { opacity: 0.4 }).opacity.pencil).toBe(0.4);
    expect(applyBrushPatch({ ...base, tool: "marker" }, { pressure: "size" }).pressure.marker).toBe("off");
    expect(applyBrushPatch(s, { smoothing: "high" }).smoothing).toBe("high");
    const p = applyBrushPatch(s, { preset: "marker" });
    expect([p.tool, p.brush]).toEqual(["marker", "marker"]);
    // nothing moves → the same object (no store notification)
    expect(applyBrushPatch(s, { size: base.sizes.pencil })).toBe(s);
    expect(applyBrushPatch(s, { smoothing: "medium" })).toBe(s);
  });

  it("shape patches land on the Shapes tool's own keys", () => {
    const s = createToolStore().get();
    expect(applyShapePatch(s, { size: 5000 }).sizes.shape).toBe(1000);
    expect(applyShapePatch(s, { opacity: 0.25 }).opacity.shape).toBe(0.25);
    expect(applyShapePatch(s, { dashed: true }).shapeDashed).toBe(true);
    expect(applyShapePatch(s, { rounded: true }).shapeRounded).toBe(true);
    expect(applyShapePatch(s, { dashed: false })).toBe(s);
  });
});

describe("size mapping", () => {
  it("is log-scaled over 1..200 and round-trips", () => {
    expect(sliderToSize(0)).toBe(1);
    expect(sliderToSize(1000)).toBe(200);
    expect(sliderToSize(500)).toBe(14);
    for (const s of [1, 2, 4, 7, 18, 64, 200]) expect(sliderToSize(sizeToSlider(s))).toBe(s);
    expect(dotDiameter(1)).toBe(3);
    expect(dotDiameter(200)).toBe(16);
  });
});

describe("recent ink colours", () => {
  it("pushes a new pick to the front, deduped, six at most", () => {
    const six = ["#111111", "#222222", "#333333", "#444444", "#555555", "#666666"];
    expect(withRecent(six, "#333333")).toEqual(["#333333", "#111111", "#222222", "#444444", "#555555", "#666666"]);
    expect(withRecent(six, "#ABCDEF")).toEqual(["#abcdef", ...six.slice(0, 5)]);
    // already first → no write at all
    expect(withRecent(six, "#111111")).toBeNull();
    expect(withRecent(six, "nope")).toBeNull();
  });

  it("offers recents first, then the base shelf, twelve in all", () => {
    const p = inkPresets(["#123456", "#000000"]);
    expect(p).toHaveLength(12);
    expect(p.slice(0, 2)).toEqual(["#123456", "#000000"]);
    // #000000 is not offered twice
    expect(p.filter((c) => c === "#000000")).toHaveLength(1);
    expect(inkPresets([])).toEqual(BASE_INK_COLORS);
  });
});

/** A click the way a browser delivers it: the element's own listeners, then
 *  each parent's, every one seeing the element as the target. */
function bubbleClick(e: El, detail: number): void {
  const ev = { detail, target: e, preventDefault() {}, stopPropagation() {} };
  for (let n: El | null = e; n; n = n.parentNode) n.fire("click", ev);
}

/** The first open waits for the chooser's chunk: a few turns, not one. */
async function opened(flyout: El): Promise<void> {
  for (let i = 0; i < 50 && flyout.hidden; i++) await flush();
  expect(flyout.hidden).toBe(false);
}

describe("Cut out on the tool row (0.9.7)", () => {
  beforeEach(() => {
    settingsWrites.length = 0;
    chooser.mounts = 0;
  });

  it("is the last button, titled with its live key, and has no size", async () => {
    const t = mount();
    const b = t.tool("cutout");
    expect(t.host.find((e) => e.classList.contains("imged-toolbar"))!.children.filter((e) => e.dataset.tool).at(-1)).toBe(b);
    expect(b.getAttribute("aria-label")).toBe("Cut out");
    expect(b.innerHTML).toBe(`<svg data-i="cutout"></svg>`);
    expect(b.title).toBe(`Cut out (${DEFAULT_SETTINGS.shortcuts.pdfCutOut})`);
    settingsStore.set({ ...settingsStore.get(), shortcuts: { ...settingsStore.get().shortcuts, pdfCutOut: "Shift+X" } });
    await flush();
    expect(b.title).toBe("Cut out (Shift+X)");
    // picked (the C key writes the store): pressed, no colour, no size button
    t.tools.set({ ...t.tools.get(), tool: "cutout" });
    await flush();
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(t.tool("select").getAttribute("aria-pressed")).toBe("false");
    expect(t.byClass("imged-swatch-btn").hidden).toBe(true);
    expect(t.byClass("imged-brush__btn").style.display).toBe("none");
    // the key opens nothing, and nothing of the chooser was built
    expect(t.byClass("imged-brush__flyout").hidden).toBe(true);
    expect(chooser.mounts).toBe(0);
    // back to a tool with a size: its button shows again
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    expect(t.byClass("imged-brush__btn").style.display).toBe("");
    t.handle.dispose();
  });

  it("a click picks the tool AND opens the four shapes; a second click closes, a third opens", async () => {
    const t = mount();
    const b = t.tool("cutout");
    const flyout = t.byClass("imged-brush__flyout");
    b.fire("click", { detail: 1 });
    expect(t.tools.get().tool).toBe("cutout");
    // the chooser arrives with the pop-up
    await opened(flyout);
    expect(flyout.hidden).toBe(false);
    expect(chooser.mounts).toBe(1);
    expect(shortcutsBlocked()).toBe(true);
    const rows = flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
    expect(rows.children.map((r) => r.getAttribute("data-shape"))).toEqual(["rect", "ellipse", "lasso", "polygon"]);
    expect(rows.children.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    // the Text row stays out of the way
    expect(t.byClass("imged-brush__text").hidden).toBe(true);
    b.fire("click", { detail: 1 });
    expect(flyout.hidden).toBe(true);
    expect(flyout.find((e) => e.getAttribute("role") === "radiogroup")).toBeUndefined();
    expect(shortcutsBlocked()).toBe(false);
    expect(t.tools.get().tool).toBe("cutout");
    b.fire("click", { detail: 1 });
    expect(flyout.hidden).toBe(false);
    t.handle.dispose();
    expect(shortcutsBlocked()).toBe(false);
  });

  it("picking a shape stores it, remembers it in Settings and closes the pop-up", async () => {
    const t = mount();
    t.tool("cutout").fire("click", { detail: 1 });
    const flyout = t.byClass("imged-brush__flyout");
    await opened(flyout);
    const rows = flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
    bubbleClick(rows.children[2]!, 1);
    expect(t.tools.get().cutShape).toBe("lasso");
    expect(settingsWrites).toEqual([{ cutShape: "lasso" }]);
    expect(flyout.hidden).toBe(true);
    expect(t.tools.get().tool).toBe("cutout");
    // reopened on the shape in hand; the same shape again writes nothing new
    t.tool("cutout").fire("click", { detail: 1 });
    const rows2 = flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
    expect(rows2.children.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "false", "true", "false"]);
    bubbleClick(rows2.children[2]!, 1);
    expect(settingsWrites).toHaveLength(1);
    expect(flyout.hidden).toBe(true);
    t.handle.dispose();
  });

  it("arrow keys pick without closing; Escape closes and gives focus back to the Cut out button", async () => {
    const t = mount();
    const b = t.tool("cutout");
    let focused = 0;
    b.focus = () => {
      focused++;
    };
    t.tool("cutout").fire("click", { detail: 0 });
    const flyout = t.byClass("imged-brush__flyout");
    await opened(flyout);
    const rows = flyout.find((e) => e.getAttribute("role") === "radiogroup")!;
    rows.fire("keydown", { key: "ArrowDown", preventDefault() {} });
    expect(t.tools.get().cutShape).toBe("ellipse");
    expect(flyout.hidden).toBe(false);
    flyout.fire("keydown", { key: "Escape", target: rows.children[1], preventDefault() {}, stopPropagation() {} });
    expect(flyout.hidden).toBe(true);
    expect(focused).toBe(1);
    t.handle.dispose();
  });

  it("a close (or another tool) while the chooser loads wins: nothing opens", async () => {
    const t = mount();
    const flyout = t.byClass("imged-brush__flyout");
    t.tool("cutout").fire("click", { detail: 1 });
    t.tool("cutout").fire("click", { detail: 1 });
    // long enough for the chooser to have arrived
    for (let i = 0; i < 20; i++) await flush();
    expect(flyout.hidden).toBe(true);
    // a fresh toolbar: the tool changes before the chooser arrives
    t.handle.dispose();
    const u = mount();
    u.tool("cutout").fire("click", { detail: 1 });
    u.tools.set({ ...u.tools.get(), tool: "select" });
    for (let i = 0; i < 20; i++) await flush();
    expect(u.byClass("imged-brush__flyout").hidden).toBe(true);
    expect(shortcutsBlocked()).toBe(false);
    u.handle.dispose();
  });

  it("leaving Cut out with its pop-up open closes it: a size panel never shows in its place", async () => {
    const t = mount();
    t.tool("cutout").fire("click", { detail: 1 });
    const flyout = t.byClass("imged-brush__flyout");
    await opened(flyout);
    t.tools.set({ ...t.tools.get(), tool: "eraser" });
    await flush();
    expect(flyout.hidden).toBe(true);
    expect(flyout.find((e) => e.classList.contains("ink-panel"))).toBeUndefined();
    expect(shortcutsBlocked()).toBe(false);
    // and a Brush pop-up does not turn into the shapes either
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    t.tool("brush").fire("click");
    expect(flyout.hidden).toBe(false);
    t.tools.set({ ...t.tools.get(), tool: "cutout" });
    await flush();
    expect(flyout.hidden).toBe(true);
    expect(chooser.mounts).toBe(1);
    t.handle.dispose();
  });

  it("a click on Cut out while another tool's pop-up is open swaps it for the shapes", async () => {
    const t = mount();
    const flyout = t.byClass("imged-brush__flyout");
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await flush();
    t.tool("brush").fire("click");
    expect(flyout.hidden).toBe(false);
    // the press on the Cut out button is not "outside": the Brush pop-up is
    // still open when the click arrives
    t.tool("cutout").fire("click", { detail: 1 });
    expect(t.tools.get().tool).toBe("cutout");
    await opened(flyout);
    for (let i = 0; i < 5; i++) await flush();
    expect(flyout.hidden).toBe(false);
    expect(flyout.find((e) => e.getAttribute("role") === "radiogroup")).toBeDefined();
    expect(chooser.mounts).toBe(1);
    t.handle.dispose();
  });
});
