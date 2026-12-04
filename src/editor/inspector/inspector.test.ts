import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../core/store";
import { touchModified, trimClip, updateClip } from "../../core/project";
import type { Clip, MediaRef, ProjectFile } from "../../core/types";

// The video editor's inspector mounted against a small fake DOM (vitest runs
// in node). The fake focus model is the part that matters: focus() records the
// value a field had, and blur() fires change (when that value moved), then
// blur and focusout, the way a browser does — and removing a focused element
// fires nothing at all, which is what made a rebuild lose a typed edit.
//
// Fixture values differ on every axis the code could confuse: the clip starts
// at 2 s on the timeline, plays its source from 1.5 s at 2x, so timeline time,
// clip-local time and source time are three different numbers everywhere.

const spies = vi.hoisted(() => ({
  info: [] as string[],
  error: [] as string[],
  refuse: [] as string[],
  scans: [] as { path: string; srcIn: number; srcOut: number; settle: (v: unknown, fail?: boolean) => void }[],
  /** Every text-section font picker mounted, and whether it was disposed. */
  pickers: [] as { disposed: number; onPick: (v: { legacy: string; fontId?: string }) => void }[],
  /** Set: the next measure waits for its font (resolve with `fontLoaded`). */
  fontLate: false,
  fontLoaded: null as null | (() => void),
}));
vi.mock("../../ui/toast", () => ({
  toast: {
    info: (m: string) => void spies.info.push(m),
    error: (m: string) => void spies.error.push(m),
    refuse: (m: string) => void spies.refuse.push(m),
  },
}));
vi.mock("../../core/ipc", () => ({
  ipc: {
    normalizeScan: (path: string, srcIn: number, srcOut: number) =>
      new Promise((resolve, reject) => {
        spies.scans.push({ path, srcIn, srcOut, settle: (v, fail) => (fail ? reject(v) : resolve(v)) });
      }),
  },
}));
// The real measureText needs a canvas 2D context the fake DOM does not have.
vi.mock("../media/generators", () => {
  const measureText = (g: { text: string; sizePx: number }) => ({ width: g.text.length * 10, height: g.sizePx * 2 });
  return {
    TEXT_FONTS: ["Segoe UI", "Arial", "Impact"],
    measureText,
    // The 0.9.4 font seam the text section now goes through (its own tests are
    // in generated.fonts.test.ts); every font here is one of the six.
    measureTextWhenReady: (g: { text: string; sizePx: number }) => {
      if (!spies.fontLate) return { gen: g, ...measureText(g) };
      // Measured once the font is in: 30 px a character, not the fallback's 10.
      return new Promise((resolve) => {
        spies.fontLoaded = () => resolve({ gen: g, width: g.text.length * 30, height: g.sizePx * 2 });
      });
    },
    styleAvailability: (legacy: string) => ({ bold: legacy !== "Impact", italic: legacy !== "Impact" }),
    withFont: (g: object, v: { legacy: string; fontId?: string }) =>
      v.fontId === undefined ? { ...g, fontFamily: v.legacy } : { ...g, fontFamily: v.legacy, fontId: v.fontId },
  };
});
// The shared font picker needs a real DOM: a recorder stands in for it.
vi.mock("../../fonts", () => ({
  mountFontPicker: (_host: unknown, opts: { onPick: (v: { legacy: string; fontId?: string }) => void }) => {
    const p = { disposed: 0, onPick: opts.onPick };
    spies.pickers.push(p);
    return { refresh() {}, dispose: () => void p.disposed++ };
  },
}));
// The shared colour picker (opened by the generated section's colour button):
// a recorder that keeps its contract — every close commits once, then onClose.
const pickers = vi.hoisted(() => ({
  list: [] as {
    open: boolean;
    preview(h: string): void;
    commit(h: string): void;
    done(): void;
  }[],
}));
vi.mock("../../ui/color-picker", () => ({
  openColorPicker(o: {
    value: string;
    onPreview(h: string): void;
    onCommit(h: string, closing?: "done" | "cancel"): void;
    onClose?(): void;
  }) {
    let cur = o.value;
    const rec = {
      open: true,
      preview(h: string) {
        cur = h;
        o.onPreview(h);
      },
      commit(h: string) {
        cur = h;
        o.onCommit(h);
      },
      done() {
        if (!rec.open) return;
        rec.open = false;
        // as the real picker: only the closing commit says how it closed
        o.onCommit(cur, "done");
        o.onClose?.();
      },
    };
    pickers.list.push(rec);
    return { close: () => rec.done() };
  },
}));
// A pick is pushed to the recent colours: keep that in memory.
vi.mock("../../core/session", async (orig) => {
  const real = await orig<typeof import("../../core/session")>();
  return {
    ...real,
    updateSettings: async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    },
  };
});

// The window close's before-save tasks: kept here, run by the test as the
// close flow would.
const beforeClose = vi.hoisted(() => ({ tasks: new Set<() => void>() }));
vi.mock("../../core/app-close", () => ({
  registerBeforeClose(task: () => void) {
    const entry = (): void => task();
    beforeClose.tasks.add(entry);
    return () => void beforeClose.tasks.delete(entry);
  },
}));

const { mountInspector, VOLUME_SCALE } = await import("./inspector");

type Handler = (e: unknown) => void;

const focus = { active: null as El | null };

class El {
  readonly tagName: string;
  children: El[] = [];
  parentNode: El | null = null;
  cls = new Set<string>();
  private html = "";
  textContent = "";
  title = "";
  type = "";
  min = "";
  max = "";
  step = "";
  value = "";
  rows = 0;
  checked = false;
  selected = false;
  disabled = false;
  focusValue = "";
  // a text field's selection (the text section holds a selected part)
  selectionStart: number | undefined = undefined;
  selectionEnd: number | undefined = undefined;
  setSelectionRange(s: number, e: number): void {
    this.selectionStart = s;
    this.selectionEnd = e;
  }
  // the colour button writes its face through the CSSOM
  style: Record<string, string> = {};
  private listeners = new Map<string, Set<Handler>>();
  private attrs = new Map<string, string>();
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  set className(v: string) {
    this.cls = new Set(v.split(" ").filter(Boolean));
  }
  get className(): string {
    return [...this.cls].join(" ");
  }
  // innerHTML only ever receives escaped text or an svg here; setting it
  // replaces the children, as the real property does.
  set innerHTML(v: string) {
    for (const c of [...this.children]) c.remove();
    this.html = v;
  }
  get innerHTML(): string {
    return this.html;
  }
  classList = {
    add: (...c: string[]) => void c.forEach((x) => this.cls.add(x)),
    remove: (...c: string[]) => void c.forEach((x) => this.cls.delete(x)),
    contains: (c: string) => this.cls.has(c),
  };
  addEventListener(t: string, fn: Handler): void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.listeners.get(t)?.delete(fn);
  }
  fire(t: string): void {
    const ev = { target: this, preventDefault() {} };
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(ev);
  }
  appendChild(c: El): El {
    c.remove();
    c.parentNode = this;
    this.children.push(c);
    return c;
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
  focus(): void {
    if (focus.active === this) return;
    focus.active?.blur();
    focus.active = this;
    this.focusValue = this.value;
    this.fire("focusin");
  }
  blur(): void {
    if (focus.active !== this) return;
    if (this.value !== this.focusValue) this.fire("change");
    focus.active = null;
    this.fire("blur");
    this.fire("focusout");
  }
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

/** Type into a field: the value changes and `input` fires. */
function type(field: El, value: string): void {
  field.value = value;
  field.fire("input");
}

let mounted: { dispose(): void }[] = [];

/** The document's own listeners (the panel listens there for a press to end). */
const doc = new Map<string, Set<Handler>>();
/** The pointer comes up anywhere: what the document hears. */
function releasePointer(): void {
  for (const fn of [...(doc.get("pointerup") ?? [])]) fn({});
}

/** Animation frames requested and not yet run; `frame()` runs them. */
let frames = new Map<number, () => void>();
let nextFrame = 1;
function frame(): void {
  const due = [...frames.values()];
  frames = new Map();
  for (const cb of due) cb();
}

beforeEach(() => {
  spies.info = [];
  spies.error = [];
  spies.refuse = [];
  spies.scans = [];
  spies.pickers = [];
  spies.fontLate = false;
  spies.fontLoaded = null;
  focus.active = null;
  frames = new Map();
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    const id = nextFrame++;
    frames.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
  vi.stubGlobal("HTMLElement", El);
  doc.clear();
  vi.stubGlobal("document", {
    addEventListener: (t: string, fn: Handler) => {
      if (!doc.has(t)) doc.set(t, new Set());
      doc.get(t)!.add(fn);
    },
    removeEventListener: (t: string, fn: Handler) => void doc.get(t)?.delete(fn),
    createElement: (t: string) => new El(t),
    get activeElement() {
      return focus.active;
    },
  });
});
afterEach(() => {
  for (const m of mounted) m.dispose();
  mounted = [];
  vi.unstubAllGlobals();
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const VIDEO: MediaRef = {
  id: "m-video", path: "C:/clips/beach.day.mp4", size: 10, mtimeMs: 1, kind: "video",
  duration: 20, width: 1280, height: 720, hasAudio: true,
};
const TEXT: MediaRef = {
  id: "m-text", path: "Text — www.site.com", size: 0, mtimeMs: 0, kind: "image", duration: 0,
  hasAudio: false, width: 50, height: 96,
  generator: { type: "text", text: "Hello", fontFamily: "Arial", sizePx: 48, color: "#ff0000", bold: false, italic: false },
};

function clip(id: string, mediaId: string, extra: Partial<Clip> = {}): Clip {
  return {
    id, mediaId, timelineStart: 2, srcIn: 1.5, srcOut: 9.5, speed: 2,
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 40, y: -30, opacity: 0.8 },
    audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
    ...extra,
  };
}

function project(clips: Clip[]): ProjectFile {
  return {
    schema: 2, app: "taroting", id: "p", name: "P", createdAt: "", modifiedAt: "",
    media: [VIDEO, TEXT],
    timeline: {
      fps: { num: 30, den: 1 }, width: 1920, height: 1080,
      tracks: [{ id: "v1", kind: "video", name: "Video", muted: false, clips }],
    },
    export: {} as ProjectFile["export"],
  };
}

function mount(base: ProjectFile, selected: string | null, opts: { time?: number; playing?: boolean } = {}) {
  const store = new Store<ProjectFile>(base);
  const history: ProjectFile[] = [];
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
      history.push(store.get());
      store.set(next);
    },
    commitFrom(before: ProjectFile) {
      if (store.get() === before) return;
      history.push(before);
    },
  };
  const ticks = new Set<(t: number, playing: boolean) => void>();
  const engine = {
    time: opts.time ?? 3,
    playing: opts.playing ?? false,
    pauses: 0,
    onTick(fn: (t: number, playing: boolean) => void) {
      ticks.add(fn);
      return () => ticks.delete(fn);
    },
    pause() {
      if (!this.playing) return;
      this.playing = false;
      this.pauses++;
      for (const fn of ticks) fn(this.time, false);
    },
    refresh() {
      for (const fn of ticks) fn(this.time, this.playing);
    },
  };
  const overlay = { active: false };
  const selection = new Store<string | null>(selected);
  const host = new El("aside");
  const handle = mountInspector(host as never, {
    session: session as never,
    media: {} as never,
    engine: engine as never,
    selection,
    refresh: () => engine.refresh(),
    overlayGestureActive: () => overlay.active,
  });
  mounted.push(handle);
  const fieldControl = (label: string): El =>
    host.find((e) => e.cls.has("insp-field") && e.children[0]?.tagName === "LABEL" && (e.children[0].innerHTML || e.children[0].textContent) === label)!
      .children[1]!;
  /** The [range, readout, number] of an animatable group's slider. */
  const groupSlider = (label: string): { range: El; num: El } => {
    const head = host.find(
      (e) => e.cls.has("insp-grouphead") && e.children[0]?.innerHTML === label,
    )!;
    const sib = head.parentNode!.children;
    const wrap = sib[sib.indexOf(head) + 1]!;
    return { range: wrap.children[0]!, num: wrap.children[2]! };
  };
  const button = (text: string): El | undefined =>
    host.find((e) => e.tagName === "BUTTON" && e.textContent === text);
  const header = (): string => host.find((e) => e.cls.has("insp-header__name"))!.innerHTML;
  const clipNow = (id = "a"): Clip =>
    store.get().timeline.tracks[0]!.clips.find((c) => c.id === id)!;
  return { store, history, engine, overlay, selection, host, handle, fieldControl, groupSlider, button, header, clipNow };
}

describe("C89: a rebuild lets the focused field finish first", () => {
  it("commits a typed generator text when another clip is selected", async () => {
    const t = mount(project([clip("a", "m-text"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.focus();
    text.value = "World wide";
    t.selection.set("b");
    await flush();
    const gen = t.store.get().media.find((m) => m.id === "m-text")!.generator;
    expect(gen).toMatchObject({ type: "text", text: "World wide" });
    expect(t.history.length).toBe(1);
    expect(t.header()).toBe("beach.day");
  });

  it("gives a number field's live edit its own history entry when the selection moves", async () => {
    const t = mount(project([clip("a", "m-video"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    const x = t.fieldControl("X");
    x.focus();
    type(x, "123");
    expect(t.clipNow().transform!.x).toBe(123);
    t.selection.set("b");
    await flush();
    expect(t.history.length).toBe(1);
    expect(t.history[0]!.timeline.tracks[0]!.clips[0]!.transform!.x).toBe(40);
    expect(t.clipNow().transform!.x).toBe(123);
  });

  it("commits a typed custom canvas width when a clip gets selected", async () => {
    const t = mount(project([clip("a", "m-video")]), null);
    const size = t.fieldControl("Size");
    size.value = "custom";
    size.fire("change");
    const w = t.fieldControl("Width");
    w.focus();
    w.value = "1280";
    t.selection.set("a");
    await flush();
    expect(t.store.get().timeline.width).toBe(1280);
    expect(t.store.get().timeline.height).toBe(1080);
  });

  it("does not rebuild under a field being typed in for an autosave stamp", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.focus();
    text.value = "Wor";
    t.store.set(touchModified(t.store.get()));
    await flush();
    expect(t.host.contains(text)).toBe(true);
    expect(focus.active).toBe(text);
    expect(t.history.length).toBe(0);
  });
});

describe("C90: the canvas overlay's drags do not rebuild the panel per move", () => {
  it("skips store-driven rebuilds while the overlay drags and rebuilds once at its end", async () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const firstHeader = t.host.children[0];
    t.overlay.active = true;
    for (const x of [55, 70, 91]) {
      t.store.set(updateClip(t.store.get(), "a", (c) => ({ ...c, transform: { ...c.transform!, x } })));
      await flush();
    }
    expect(t.host.children[0] === firstHeader).toBe(true);
    expect(t.fieldControl("X").value).toBe("40");
    t.overlay.active = false;
    t.handle.overlayGestureEnded();
    expect(t.host.children[0] === firstHeader).toBe(false);
    expect(t.fieldControl("X").value).toBe("91");
  });

  it("does not rebuild at a gesture end that skipped nothing", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const firstHeader = t.host.children[0];
    t.handle.overlayGestureEnded();
    expect(t.host.children[0] === firstHeader).toBe(true);
  });
});

describe("C91: an animated edit keys where the playhead is when the edit starts", () => {
  const animated = (): Clip =>
    clip("a", "m-video", { keyframes: { scale: [{ t: 1.5, v: 1 }, { t: 9.5, v: 2 }] } });

  it("pauses playback and keys at the edit's source time, not the build's", () => {
    // Built at timeline 3 s (source 3.5); edited at timeline 5 s (source 7.5).
    const t = mount(project([animated()]), "a", { time: 3, playing: true });
    const { range } = t.groupSlider("Scale");
    t.engine.time = 5;
    range.fire("pointerdown");
    type(range, "1.7");
    expect(t.engine.pauses).toBe(1);
    // The pause's tick did not rebuild the slider out from under the pointer.
    expect(t.host.contains(range)).toBe(true);
    expect(t.clipNow().keyframes!.scale).toEqual([
      { t: 1.5, v: 1 },
      { t: 7.5, v: 1.7 },
      { t: 9.5, v: 2 },
    ]);
    // A second input in the same gesture keys the same time even if the
    // playhead were moved meanwhile.
    t.engine.time = 5.5;
    type(range, "1.8");
    expect(t.clipNow().keyframes!.scale!.map((k) => k.t)).toEqual([1.5, 7.5, 9.5]);
    range.fire("pointerup");
    expect(t.history.length).toBe(1);
    // The paused panel is rebuilt to describe the frame now on screen — on the
    // next frame, not inside the commit (see the next describe).
    frame();
    expect(t.host.contains(range)).toBe(false);
  });

  it("writes nothing when the playhead has left the clip since the build", () => {
    const base = project([animated()]);
    const t = mount(base, "a", { time: 3, playing: true });
    const { range, num } = t.groupSlider("Scale");
    t.engine.time = 10; // the clip spans 2..6 on the timeline
    range.fire("pointerdown");
    type(range, "1.7");
    expect(t.store.get()).toBe(base);
    range.fire("pointerup");
    expect(t.history.length).toBe(0);
    expect(num.value).toBe("1.25"); // evaluated at the build time, untouched
  });

  it("keys a paired position edit at the edit's source time", () => {
    const t = mount(
      project([clip("a", "m-video", { keyframes: { x: [{ t: 1.5, v: 0 }, { t: 9.5, v: 80 }], y: [{ t: 1.5, v: 10 }, { t: 9.5, v: 50 }] } })]),
      "a",
      { time: 3, playing: true },
    );
    const x = t.fieldControl("X");
    t.engine.time = 5; // source 7.5: y evaluates to 10 + 40 * 0.75 = 40
    x.focus();
    type(x, "-12");
    const kfs = t.clipNow().keyframes!;
    expect(kfs.x).toContainEqual({ t: 7.5, v: -12 });
    expect(kfs.y).toContainEqual({ t: 7.5, v: 40 });
    expect(t.engine.pauses).toBe(1);
  });
});

describe("C92: number fields show what the project holds", () => {
  it("shows an over-the-top value clamped at once, and settles on it at commit", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const { num } = t.groupSlider("Opacity");
    num.focus();
    type(num, "5");
    expect(num.value).toBe("1");
    expect(t.clipNow().transform!.opacity).toBe(1);
    num.blur();
    expect(num.value).toBe("1");
  });

  it("does not rewrite a below-the-bottom prefix while it is typed", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const { num } = t.groupSlider("Scale");
    num.focus();
    type(num, "0");
    expect(num.value).toBe("0"); // on its way to 0.5 — the minimum is 0.1
    expect(t.clipNow().transform!.scale).toBe(0.1);
    type(num, "0.5");
    expect(t.clipNow().transform!.scale).toBe(0.5);
    num.blur();
    expect(num.value).toBe("0.5");
  });

  it("never applies 0 for an emptied number field, and restores it on blur", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const x = t.fieldControl("X");
    x.focus();
    type(x, "");
    expect(t.clipNow().transform!.x).toBe(40);
    x.blur();
    expect(x.value).toBe("40");
    expect(t.history.length).toBe(0);
  });

  it("keeps the canvas size when a custom Width is emptied and left", () => {
    const t = mount(project([clip("a", "m-video")]), null);
    const size = t.fieldControl("Size");
    size.value = "custom";
    size.fire("change");
    const w = t.fieldControl("Width");
    w.focus();
    w.value = "";
    w.blur();
    expect(t.store.get().timeline.width).toBe(1920);
    expect(t.store.get().timeline.height).toBe(1080);
    expect(t.history.length).toBe(0);
    expect(w.value).toBe("1920");
  });

  it("restores a slider twin left holding a bad input to the last applied value", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const { num } = t.groupSlider("Opacity");
    num.focus();
    type(num, "0.35");
    type(num, ""); // what a number input reads while it holds "-" or "1e"
    expect(t.clipNow().transform!.opacity).toBe(0.35);
    num.blur();
    expect(num.value).toBe("0.35");
    expect(t.history.length).toBe(1);
  });

  it("shows an evaluated position rounded to a whole pixel", () => {
    const t = mount(
      project([clip("a", "m-video", { keyframes: { x: [{ t: 1.5, v: 0 }, { t: 9.5, v: 10 }], y: [{ t: 1.5, v: 0 }, { t: 9.5, v: 7 }] } })]),
      "a",
      { time: 3 }, // source 3.5: x = 2.5, y = 1.75
    );
    expect(t.fieldControl("X").value).toBe("3");
    expect(t.fieldControl("Y").value).toBe("2");
  });

  it("keeps a text's size when its field is emptied and left", () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    const size = t.fieldControl("Size (px)");
    size.focus();
    size.value = "";
    size.blur();
    const gen = t.store.get().media.find((m) => m.id === "m-text")!.generator;
    expect(gen).toMatchObject({ sizePx: 48 });
  });
});

describe("clip volume reaches 500% on a two-part track", () => {
  /** The [range, readout, number] of the Volume field. */
  const volume = (t: ReturnType<typeof mount>): { range: El; readout: El; num: El } => {
    const wrap = t.fieldControl("Volume");
    return { range: wrap.children[0]!, readout: wrap.children[1]!, num: wrap.children[2]! };
  };
  const withVolume = (v: number): ProjectFile =>
    project([clip("a", "m-video", { audio: { volume: v, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false } })]);

  it("maps 0..100% onto the first half and 100..500% onto the second, both ways", () => {
    const table: [number, number][] = [[0, 0], [0.5, 50], [1, 100], [2, 125], [3, 150], [5, 200]];
    expect(VOLUME_SCALE.posMax).toBe(200);
    for (const [v, p] of table) {
      expect(VOLUME_SCALE.toPos(v)).toBe(p);
      expect(VOLUME_SCALE.fromPos(p)).toBe(v);
    }
    // Every 1% survives the round trip with no float dust.
    for (let i = 0; i <= 500; i++) {
      expect(VOLUME_SCALE.fromPos(VOLUME_SCALE.toPos(i / 100))).toBe(i / 100);
    }
  });

  it("runs the range in position space and lands exactly on 100% at the middle", () => {
    const t = mount(withVolume(0.5), "a");
    const { range, readout, num } = volume(t);
    expect([range.min, range.max, range.step, range.value]).toEqual(["0", "200", "1", "50"]);
    expect([num.min, num.max, num.step, num.value]).toEqual(["0", "5", "0.01", "0.5"]);
    expect(readout.textContent || readout.innerHTML).toBe("50%");
    range.focus();
    range.value = "100";
    range.fire("input");
    expect(t.clipNow().audio.volume).toBe(1);
    expect(readout.textContent).toBe("100%");
    expect(num.value).toBe("1");
    range.value = "200";
    range.fire("input");
    expect(t.clipNow().audio.volume).toBe(5);
    expect(readout.textContent).toBe("500%");
    range.fire("change");
    expect(range.value).toBe("200");
    expect(t.history.length).toBe(1);
  });

  it("moves 1% per arrow key in the first half and never snaps back", () => {
    const t = mount(withVolume(0.5), "a");
    const { range } = volume(t);
    range.focus();
    // A range input fires input+change on every arrow press.
    range.value = "51";
    range.fire("input");
    range.fire("change");
    expect(t.clipNow().audio.volume).toBe(0.51);
    expect(range.value).toBe("51");
    range.value = "52";
    range.fire("input");
    range.fire("change");
    expect(t.clipNow().audio.volume).toBe(0.52);
    // The upper half: one step is 4%.
    range.value = "101";
    range.fire("input");
    range.fire("change");
    expect(t.clipNow().audio.volume).toBe(1.04);
  });

  it("takes a typed 3.5 as 350% and puts the thumb where 350% sits", () => {
    const t = mount(withVolume(1), "a");
    const { range, readout, num } = volume(t);
    num.focus();
    type(num, "3.5");
    expect(t.clipNow().audio.volume).toBe(3.5);
    expect(readout.textContent).toBe("350%");
    expect(range.value).toBe("162.5");
    num.blur();
    expect(num.value).toBe("3.5");
    expect(range.value).toBe("162.5");
    expect(t.history.length).toBe(1);
  });

  it("clamps a typed value over 500% to 500%", () => {
    const t = mount(withVolume(1), "a");
    const { range, readout, num } = volume(t);
    num.focus();
    type(num, "9");
    expect(num.value).toBe("5");
    expect(t.clipNow().audio.volume).toBe(5);
    expect(readout.textContent).toBe("500%");
    expect(range.value).toBe("200");
  });

  it("shows a project volume past 500% as it is, with the thumb pinned at the right end", () => {
    const t = mount(withVolume(6), "a");
    const { range, readout, num } = volume(t);
    expect(readout.textContent || readout.innerHTML).toBe("600%");
    expect(num.value).toBe("6");
    expect(range.value).toBe("200");
    expect(t.clipNow().audio.volume).toBe(6); // loading never clamps it
  });

  it("leaves a slider without a scale linear in its value", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const { range, num } = t.groupSlider("Opacity");
    expect([range.min, range.max, range.step, range.value]).toEqual(["0", "1", "0.01", "0.8"]);
    range.focus();
    range.value = "0.5";
    range.fire("input");
    expect(t.clipNow().transform!.opacity).toBe(0.5);
    expect(num.value).toBe("0.5");
    range.fire("change");
    expect(range.value).toBe("0.5");
  });
});

describe("C93: Normalize applies only to the clip it measured", () => {
  const gain = (t: ReturnType<typeof mount>) => t.clipNow().audio.gainOffsetDb;
  const result = { maxVolumeDb: -7.25, suggestedGainDb: 6.25 };

  it("keeps a rebuilt button busy, scans once, and applies the answer", async () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    t.button("Normalize")!.fire("click");
    expect(spies.scans).toHaveLength(1);
    expect(spies.scans[0]).toMatchObject({ path: VIDEO.path, srcIn: 1.5, srcOut: 9.5 });
    t.selection.set(null);
    await flush();
    t.selection.set("a");
    await flush();
    const busy = t.button("Analyzing")!;
    expect(busy.disabled).toBe(true);
    busy.fire("click");
    expect(spies.scans).toHaveLength(1);
    spies.scans[0]!.settle(result);
    await flush();
    expect(gain(t)).toBe(6.25);
    expect(t.button("Normalize")!.disabled).toBe(false);
    expect(spies.info).toHaveLength(1);
  });

  it("drops an answer for a range the clip no longer plays, and frees the button", async () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    t.button("Normalize")!.fire("click");
    const trimmed = trimClip(t.store.get(), "a", "in", 3);
    expect(trimmed.timeline.tracks[0]!.clips[0]!.srcIn).not.toBe(1.5);
    t.store.set(trimmed);
    await flush();
    expect(t.button("Analyzing")).toBeDefined();
    spies.scans[0]!.settle(result);
    await flush();
    expect(gain(t)).toBe(0);
    expect(spies.info).toEqual(["The clip changed during analysis — run Normalize again."]);
    const btn = t.button("Normalize")!;
    expect(btn.disabled).toBe(false);
  });

  it("does nothing once the editor has closed", async () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    t.button("Normalize")!.fire("click");
    t.handle.dispose();
    spies.scans[0]!.settle(result);
    await flush();
    expect(gain(t)).toBe(0);
    expect(t.history).toHaveLength(0);
    expect(spies.info).toHaveLength(0);
    expect(spies.error).toHaveLength(0);
  });
});

describe("C94 + toasts", () => {
  it("names a text clip by its current text in the header", () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    expect(t.header()).toBe("Text — Hello");
  });

  it("refuses an out-of-bounds crop without recording an error", () => {
    const t = mount(project([clip("a", "m-video")]), "a");
    const crop = t.host.find((e) => e.cls.has("insp-crop"))!;
    const w = crop.all((e) => e.tagName === "INPUT")[2]!;
    w.value = "5000";
    t.button("Apply")!.fire("click");
    expect(spies.refuse).toEqual(["Crop must fit inside 1280×720."]);
    expect(spies.error).toHaveLength(0);
  });
});

describe("the layer flips say what they mirror", () => {
  // Turned a quarter, flipped horizontally, and placed off-centre, so a flip
  // that dropped any other part of the transform shows up in the assertion.
  const turned = (): Clip =>
    clip("a", "m-video", {
      transform: { rotate: 90, flipH: true, flipV: false, scale: 1.5, x: 40, y: -30, opacity: 0.8 },
    });

  it("is one 'Flip layer' field with Horizontal and Vertical switches, named for a screen reader", () => {
    const t = mount(project([turned()]), "a");
    const fieldOf = (label: string): El | undefined =>
      t.host.find((e) => e.cls.has("insp-field") && e.children[0]?.tagName === "LABEL" && e.children[0].innerHTML === label);
    expect(fieldOf("Flip H")).toBeUndefined();
    expect(fieldOf("Flip V")).toBeUndefined();
    const flip = fieldOf("Flip layer")!;
    expect(flip).toBeDefined();
    const h = flip.find((e) => e.getAttribute("aria-label") === "Flip layer horizontally")!;
    const v = flip.find((e) => e.getAttribute("aria-label") === "Flip layer vertically")!;
    expect(h.checked).toBe(true);
    expect(v.checked).toBe(false);
    // The switches sit under their own visible names inside the field.
    expect(t.fieldControl("Horizontal")).toBe(h);
    expect(t.fieldControl("Vertical")).toBe(v);
    // One explanation, on the field and on each switch, and it does not send
    // the user to a Canvas panel the video editor does not have.
    expect(flip.title).toMatch(/along its own sides, before its rotation/);
    expect(flip.title).not.toMatch(/Canvas/);
    expect(h.title).toBe(flip.title);
    expect(v.title).toBe(flip.title);
  });

  it("flipping one axis keeps the other and the rest of the transform", () => {
    const t = mount(project([turned()]), "a");
    const v = t.host.find((e) => e.getAttribute("aria-label") === "Flip layer vertically")!;
    v.checked = true;
    v.fire("change");
    expect(t.clipNow().transform).toEqual({ ...turned().transform, flipV: true });
    expect(t.history).toHaveLength(1);
  });
});

describe("a stale auto-key rebuild never destroys the next control mid-press", () => {
  // Field A is keyed during playback (the edit pauses, so its gesture is
  // stale and owes a rebuild). The user then presses slider B directly: B's
  // pointerdown runs first, THEN focus leaves A and A's blur commit runs. That
  // commit used to rebuild synchronously, tearing B out from under the press.
  const keyed = (): Clip =>
    clip("a", "m-video", { keyframes: { x: [{ t: 1.5, v: 0 }, { t: 9.5, v: 80 }], y: [{ t: 1.5, v: 10 }, { t: 9.5, v: 50 }] } });

  /** A press on `control`: the panel's capture listener, then the control's
   *  own pointerdown — both before the focus change, as in a browser. */
  const press = (host: El, control: El): void => {
    host.fire("pointerdown");
    control.fire("pointerdown");
  };

  it("keeps the pressed slider through A's commit, and rebuilds once B lets go", () => {
    const t = mount(project([keyed()]), "a", { time: 3, playing: true });
    const x = t.fieldControl("X");
    const { range } = t.groupSlider("Opacity");
    t.engine.time = 5;
    x.focus();
    type(x, "-12");
    expect(t.engine.pauses).toBe(1);

    press(t.host, range);
    x.blur(); // the focus change of B's mousedown: A commits here
    expect(t.history.length).toBe(1);
    expect(t.host.contains(range)).toBe(true);
    // A frame passes while B is still held: the owed rebuild waits.
    frame();
    expect(t.host.contains(range)).toBe(true);

    // B's drag still works and lands its own history entry.
    type(range, "0.35");
    expect(t.clipNow().transform!.opacity).toBe(0.35);
    range.fire("pointerup");
    releasePointer();
    expect(t.history.length).toBe(2);
    // The rebuild A owed runs once B's gesture is over.
    expect(t.host.contains(range)).toBe(true);
    frame();
    expect(t.host.contains(range)).toBe(false);
    // The document listeners went with the press.
    expect(doc.get("pointerup")?.size ?? 0).toBe(0);
  });

  it("keeps a pressed button until the pointer comes up, so its click lands", () => {
    // Not only sliders: any control pressed right after the stale edit — here
    // the panel's first button, which holds no gesture of its own — was
    // destroyed during its own mousedown, and its click never reached it.
    const t = mount(project([keyed()]), "a", { time: 3, playing: true });
    const x = t.fieldControl("X");
    x.focus();
    type(x, "-12");
    const other = t.host.find((e) => e.tagName === "BUTTON")!;
    expect(other).toBeDefined();
    t.host.fire("pointerdown");
    x.blur();
    frame(); // a long press: frames pass while the button is held
    frame();
    expect(t.host.contains(other)).toBe(true);
    releasePointer();
    expect(t.host.contains(other)).toBe(true); // its click fires before the frame
    frame();
    expect(t.host.contains(other)).toBe(false);
  });

  it("keeps the hold of the pressed control when the previous one commits late", async () => {
    // A's late commit must not release B's hold: with the flag cleared, the
    // next store notification (an undo, an autosave restamp of the timeline)
    // rebuilt the panel under B's drag.
    const t = mount(project([keyed()]), "a", { time: 3, playing: true });
    const x = t.fieldControl("X");
    const { range } = t.groupSlider("Opacity");
    x.focus();
    type(x, "-12");
    press(t.host, range);
    x.blur();
    // A store change that is not the panel's own, mid-press.
    t.store.set(touchModified(trimClip(t.store.get(), "a", "out", 5.5)));
    await flush();
    expect(t.host.contains(range)).toBe(true);
    range.fire("pointerup");
    releasePointer();
  });

  it("does not rebuild after the editor has closed", () => {
    const t = mount(project([keyed()]), "a", { time: 3, playing: true });
    const x = t.fieldControl("X");
    x.focus();
    type(x, "-12");
    x.blur();
    expect(frames.size).toBe(1);
    t.handle.dispose();
    expect(frames.size).toBe(0);
  });
});

describe("the text section's cleanup (0.9.4 fonts)", () => {
  it("disposes the font picker when the section is replaced by another clip's panel", async () => {
    const t = mount(project([clip("a", "m-text"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    expect(spies.pickers).toHaveLength(1);
    t.selection.set("b");
    await flush();
    expect(spies.pickers[0]!.disposed).toBe(1);
  });

  it("disposes the font picker when the inspector is disposed", () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    expect(spies.pickers).toHaveLength(1);
    t.handle.dispose();
    expect(spies.pickers[0]!.disposed).toBe(1);
  });

  const textMedia = (t: { store: Store<ProjectFile> }): MediaRef => t.store.get().media.find((m) => m.id === "m-text")!;

  it("typed text waiting for its font lands when another clip replaces the section", async () => {
    const t = mount(project([clip("a", "m-text"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    spies.fontLate = true;
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.focus();
    text.value = "Late";
    // The rebuild blurs the field first: its commit starts, waiting for the font.
    t.selection.set("b");
    await flush();
    expect(t.header()).toBe("beach.day");
    expect(t.history.length).toBe(0);
    spies.fontLoaded!();
    await flush();
    expect(t.history.length).toBe(1);
    expect(textMedia(t).generator).toMatchObject({ text: "Late" });
    expect(textMedia(t).width).toBe(120); // 4 characters measured with the font
  });

  it("a font pick waiting for its font lands when another clip replaces the section", async () => {
    const t = mount(project([clip("a", "m-text"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    spies.fontLate = true;
    spies.pickers[0]!.onPick({ legacy: "Segoe UI", fontId: "lib:Inter" });
    t.selection.set("b");
    await flush();
    expect(spies.pickers[0]!.disposed).toBe(1);
    spies.fontLoaded!();
    await flush();
    expect(t.history.length).toBe(1);
    expect(textMedia(t).generator).toMatchObject({ fontFamily: "Segoe UI", fontId: "lib:Inter" });
    expect(textMedia(t).width).toBe(150); // "Hello" measured with the font
  });

  it("typed text waiting for its font lands across a rebuild from a paused playhead move", async () => {
    const kf = { x: [{ t: 1.5, v: 0 }, { t: 9.5, v: 80 }] };
    const t = mount(project([clip("a", "m-text", { keyframes: kf })]), "a");
    spies.fontLate = true;
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.focus();
    text.value = "Late";
    t.engine.time = 4;
    t.engine.refresh();
    await flush();
    // The panel was rebuilt around the move.
    expect(t.host.contains(text)).toBe(false);
    expect(t.history.length).toBe(0);
    spies.fontLoaded!();
    await flush();
    expect(t.history.length).toBe(1);
    expect(textMedia(t).generator).toMatchObject({ text: "Late" });
  });

  it("a commit still waiting for its font lands nothing once the inspector is disposed", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    spies.fontLate = true;
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.value = "Late";
    text.fire("change");
    expect(t.history.length).toBe(0);
    t.handle.dispose();
    spies.fontLoaded!();
    await flush();
    expect(t.history.length).toBe(0);
    expect(t.store.get().media.find((m) => m.id === "m-text")!.generator).toMatchObject({ text: "Hello" });
  });

  it("the same commit lands when the inspector is still up", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    spies.fontLate = true;
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.value = "Late";
    text.fire("change");
    spies.fontLoaded!();
    await flush();
    expect(t.history.length).toBe(1);
    expect(t.store.get().media.find((m) => m.id === "m-text")!.generator).toMatchObject({ text: "Late" });
  });
});

describe("0.9.6: the generated section's colour picker holds the panel's rebuilds", () => {
  const SOLID: MediaRef = {
    id: "m-solid", path: "Solid", size: 0, mtimeMs: 0, kind: "image", duration: 0,
    hasAudio: false, width: 64, height: 36,
    generator: { type: "solid", color: "#123456" },
  };
  const withSolid = (clips: Clip[]): ProjectFile => {
    const p = project(clips);
    return { ...p, media: [...p.media, SOLID] };
  };
  const colorButton = (t: ReturnType<typeof mount>): El => t.host.find((e) => e.cls.has("colorbtn"))!;
  const caption = (b: El): string => b.children[1]!.textContent;
  const genOf = (t: ReturnType<typeof mount>, id: string) => t.store.get().media.find((m) => m.id === id)!.generator;
  async function openPicker(t: ReturnType<typeof mount>) {
    const before = pickers.list.length;
    colorButton(t).fire("click");
    await flush();
    expect(pickers.list.length).toBe(before + 1);
    return pickers.list[pickers.list.length - 1]!;
  }

  beforeEach(() => {
    pickers.list = [];
    beforeClose.tasks.clear();
  });

  it("a solid's live colours do not rebuild the panel under the picker; one rebuild a frame after it closes", async () => {
    // keyframes: the engine refresh each preview makes would rebuild on its tick too
    const kf = { x: [{ t: 1.5, v: 0 }, { t: 9.5, v: 80 }] };
    const t = mount(withSolid([clip("a", "m-solid", { keyframes: kf })]), "a");
    const btn = colorButton(t);
    expect(caption(btn)).toBe("#123456");
    const p = await openPicker(t);
    p.preview("#00ff00");
    p.preview("#00ee00");
    await flush();
    expect(genOf(t, "m-solid")).toEqual({ type: "solid", color: "#00ee00" });
    expect(t.host.contains(btn)).toBe(true);
    expect(p.open).toBe(true);
    expect(t.history.length).toBe(0);
    p.commit("#00ee00");
    await flush();
    expect(t.host.contains(btn)).toBe(true);
    expect(t.history.length).toBe(1);
    p.done();
    expect(t.history.length).toBe(1);
    // the rebuild waits for a frame
    expect(t.host.contains(btn)).toBe(true);
    frame();
    expect(t.host.contains(btn)).toBe(false);
    expect(caption(colorButton(t))).toBe("#00ee00");
    // released: the panel follows the project again (an undo rebuilds it)
    t.store.set(t.history[0]!);
    await flush();
    expect(caption(colorButton(t))).toBe("#123456");
  });

  it("a text's finished pick commits once under the hold and shows after the picker closes", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    const btn = colorButton(t);
    const p = await openPicker(t);
    p.preview("#0000ff");
    await flush();
    expect(genOf(t, "m-text")).toMatchObject({ color: "#ff0000" });
    p.commit("#0000ff");
    await flush();
    expect(genOf(t, "m-text")).toMatchObject({ color: "#0000ff" });
    expect(t.history.length).toBe(1);
    expect(t.host.contains(btn)).toBe(true);
    p.done();
    expect(t.history.length).toBe(1);
    frame();
    expect(caption(colorButton(t))).toBe("#0000ff");
  });

  it("selecting another clip with the picker open closes it and lands its pick", async () => {
    const t = mount(withSolid([clip("a", "m-solid"), clip("b", "m-video", { timelineStart: 12 })]), "a");
    const p = await openPicker(t);
    p.preview("#00ff00");
    t.selection.set("b");
    await flush();
    expect(p.open).toBe(false);
    expect(genOf(t, "m-solid")).toEqual({ type: "solid", color: "#00ff00" });
    expect(t.history.length).toBe(1);
    expect(t.header()).toBe("beach.day");
    // the hold is gone: a slider-free store change rebuilds as usual
    frame();
    expect(t.header()).toBe("beach.day");
  });

  it("disposing the inspector with the picker open closes it and leaves no frame behind", async () => {
    const t = mount(withSolid([clip("a", "m-solid")]), "a");
    const p = await openPicker(t);
    p.preview("#00ff00");
    t.handle.dispose();
    expect(p.open).toBe(false);
    expect(frames.size).toBe(0);
    expect(beforeClose.tasks.size).toBe(0);
  });

  it("a window close while a solid's colour is previewed drops the preview before the save", async () => {
    const t = mount(withSolid([clip("a", "m-solid")]), "a");
    expect(beforeClose.tasks.size).toBe(0);
    const p = await openPicker(t);
    expect(beforeClose.tasks.size).toBe(1);
    p.preview("#00ff00");
    p.commit("#00ff00");
    p.preview("#abcdef");
    await flush();
    expect(genOf(t, "m-solid")).toEqual({ type: "solid", color: "#abcdef" });
    for (const task of [...beforeClose.tasks]) task();
    // the last finished pick, not the preview; the picker is closed
    expect(p.open).toBe(false);
    expect(genOf(t, "m-solid")).toEqual({ type: "solid", color: "#00ff00" });
    expect(t.history.length).toBe(1);
    expect(beforeClose.tasks.size).toBe(0);
  });

  it("a window close with only previews puts the opened colour back with no step", async () => {
    const t = mount(withSolid([clip("a", "m-solid")]), "a");
    const p = await openPicker(t);
    p.preview("#00ff00");
    await flush();
    for (const task of [...beforeClose.tasks]) task();
    expect(genOf(t, "m-solid")).toEqual({ type: "solid", color: "#123456" });
    expect(t.history.length).toBe(0);
  });

  it("the close task exists only while a picker is open", async () => {
    const t = mount(withSolid([clip("a", "m-solid")]), "a");
    const p = await openPicker(t);
    expect(beforeClose.tasks.size).toBe(1);
    p.done();
    expect(beforeClose.tasks.size).toBe(0);
    frame();
    const q = await openPicker(t);
    expect(beforeClose.tasks.size).toBe(1);
    t.selection.set(null);
    await flush();
    expect(q.open).toBe(false);
    expect(beforeClose.tasks.size).toBe(0);
  });
});

describe("0.9.6: a held part of a text belongs to the clip it was chosen in", () => {
  const textGen = (t: { store: Store<ProjectFile> }) =>
    t.store.get().media.find((m) => m.id === "m-text")!.generator as { sizePx: number; runs?: unknown };
  const partShown = (t: { host: El }): boolean => t.host.find((e) => e.cls.has("gen-part"))!.style.display !== "none";
  /** Select "ell" of "Hello" in the text field, as a mouse drag ends. */
  const holdPart = (t: { host: El }): void => {
    const text = t.host.find((e) => e.tagName === "TEXTAREA")!;
    text.selectionStart = 1;
    text.selectionEnd = 4;
    text.fire("select");
  };
  const setSize = (t: { fieldControl(l: string): El }, v: string): void => {
    const size = t.fieldControl("Size (px)");
    size.value = v;
    size.fire("change");
  };

  it("is let go when another clip is selected and the text clip comes back", async () => {
    const t = mount(project([clip("a", "m-text"), clip("b", "m-video", { timelineStart: 7 })]), "a");
    holdPart(t);
    expect(partShown(t)).toBe(true);
    t.selection.set("b");
    await flush();
    t.selection.set("a");
    await flush();
    expect(partShown(t)).toBe(false);
    setSize(t, "60");
    expect(textGen(t).sizePx).toBe(60);
    expect("runs" in textGen(t)).toBe(false);
  });

  it("is let go when another clip of the same text is selected", async () => {
    const t = mount(project([clip("a", "m-text"), clip("c", "m-text", { timelineStart: 12 })]), "a");
    holdPart(t);
    t.selection.set("c");
    await flush();
    expect(partShown(t)).toBe(false);
    setSize(t, "60");
    expect(textGen(t).sizePx).toBe(60);
    expect("runs" in textGen(t)).toBe(false);
  });

  it("is let go when nothing is selected and the clip comes back", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    holdPart(t);
    t.selection.set(null);
    await flush();
    t.selection.set("a");
    await flush();
    expect(partShown(t)).toBe(false);
  });

  it("stays through the same clip's rebuilds: a second change styles the part again", async () => {
    const t = mount(project([clip("a", "m-text")]), "a");
    holdPart(t);
    setSize(t, "60");
    await flush();
    expect(textGen(t).sizePx).toBe(48);
    expect(textGen(t).runs).toEqual([{ s: 1, e: 4, size: 60 }]);
    expect(partShown(t)).toBe(true);
    setSize(t, "70");
    await flush();
    expect(textGen(t).sizePx).toBe(48);
    expect(textGen(t).runs).toEqual([{ s: 1, e: 4, size: 70 }]);
  });
});
