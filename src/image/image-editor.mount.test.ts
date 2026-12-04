import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBlankImageProject } from "../core/image-project";
import { blockShortcuts, findConflicts } from "../core/shortcuts";
import type { MediaInfo, MediaRef, ProjectFile } from "../core/types";
import { addGeneratorLayer, addPhotoLayer, layersOf } from "./layers";

// The image editor shell mounted against a small fake DOM (vitest runs in
// node), with its panels, tools, renderer and the disk faked: what is under
// test is the shell's own wiring — what its top-bar buttons refuse, where the
// Delete key leaves the selection, what a failed mount takes down, and which
// photo files a Home-card render is handed. Plus `writeProjectThumb`, the
// card writer itself, driven directly.

const h = vi.hoisted(() => ({
  toasts: [] as string[],
  /** Each call into the shared missing-font wording (core/font-id). */
  sharedNotices: 0,
  exports: 0,
  copies: [] as { doc: unknown; blobFor?: (m: MediaRef) => Blob | null }[],
  navigations: [] as unknown[],
  /** ctx handed to the children, captured from the layers panel's mount */
  ctx: null as null | Record<string, unknown>,
  /** set to make the ink tool throw while mounting */
  inkThrows: false,
  /** set to make the layers panel park an overlay on mount */
  panelOverlay: false,
  overlayClosed: 0,
  /** renderThumbnail calls: the opts it was handed, and how to finish it */
  thumbs: [] as { doc: unknown; opts?: { signal?: AbortSignal; blobFor?: (m: MediaRef) => Blob | null }; resolve: (b: Blob) => void; reject: (e: unknown) => void }[],
  /** saveBlob calls, and how to finish each */
  saves: [] as { dest: { projectPath?: string }; blob: Blob; resolve: () => void }[],
  /** what PreviewResources.blobFor hands over while the preview is alive */
  held: new Map<string, Blob>(),
  sessions: [] as { disposed: number }[],
  recents: [] as { path: string; thumb?: string }[],
  /** the options the shell handed the view */
  viewOpts: null as null | { panThroughBlock?: () => boolean },
  /** the drop handlers the shell registered */
  drop: null as null | { onDrop(paths: string[]): void },
  /** each Canvas menu open: was its button still focused, and from the keyboard? */
  menuOpens: [] as { buttonFocused: boolean; fromKeyboard: boolean }[],
  /** every call into the font runtime, in order */
  fontCalls: [] as string[],
  /** how each pending ensureFonts finishes */
  fontEnsures: [] as (() => void)[],
  /** ids the fake runtime reports missing */
  fontMissing: new Set<string>(),
  /** the shell's onFontsChanged callback */
  fontsChanged: null as null | (() => void),
  /** times the shell told the select tool (its crop ghost) the fonts changed */
  ghostPokes: 0,
  /** loadCutDraw calls, and how the pending one finishes (null: at once) */
  cutLoads: 0,
  cutLoad: null as null | { resolve(): void; reject(e: unknown): void },
  cutLoadWaits: false,
  /** Cut out tools mounted, what they were handed, and what busy() answers */
  cutMounts: [] as { select: unknown }[],
  cutBusy: false,
  cutDisposed: 0,
}));

vi.mock("./render/cut-slot", () => ({
  cutDrawer: () => null,
  loadCutDraw: () => {
    h.cutLoads++;
    if (!h.cutLoadWaits) return Promise.resolve({});
    return new Promise((resolve, reject) => {
      h.cutLoad = { resolve: () => resolve({}), reject };
    });
  },
}));
vi.mock("./cut/cut-tool", () => ({
  mountCutTool: (_ctx: unknown, deps: { select: unknown }) => {
    h.cutMounts.push(deps);
    return {
      busy: () => h.cutBusy,
      dispose: () => void h.cutDisposed++,
    };
  },
}));

vi.mock("../fonts", () => ({
  ensureFonts: (reqs: { id: string; bold: boolean; italic: boolean }[]) => {
    h.fontCalls.push(`ensure:${reqs.map((r) => `${r.id}${r.bold ? "/b" : ""}${r.italic ? "/i" : ""}`).join(",")}`);
    return new Promise<void>((resolve) => h.fontEnsures.push(resolve));
  },
  fontsReady: () => {
    h.fontCalls.push("ready?");
    return true;
  },
  missingFonts: (reqs: { id: string }[]) => {
    h.fontCalls.push("missing?");
    return reqs.filter((r) => h.fontMissing.has(r.id)).map((r) => r.id);
  },
  onFontsChanged: (cb: () => void) => {
    h.fontCalls.push("watch");
    h.fontsChanged = cb;
    return () => {
      h.fontCalls.push("unwatch");
    };
  },
}));

vi.mock("../ui/toast", () => ({
  toast: {
    info: (m: string) => void h.toasts.push(`info:${m}`),
    notice: (m: string) => void h.toasts.push(`notice:${m}`),
    error: (m: string) => void h.toasts.push(`error:${m}`),
    refuse: (m: string) => void h.toasts.push(`refuse:${m}`),
  },
}));
// The shared wording, spied on but real: the editor's notice must come from it.
vi.mock("../core/font-id", async (orig) => {
  const real = await orig<typeof import("../core/font-id")>();
  return {
    ...real,
    missingFontNotice: (ids: readonly string[]) => {
      h.sharedNotices++;
      return real.missingFontNotice(ids);
    },
  };
});
vi.mock("../core/ipc", () => ({
  describeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  ipc: {
    listRecents: async () => ({ items: h.recents }),
    pathExists: async () => true,
    probeMedia: async () => {
      throw new Error("not in these tests");
    },
  },
  onDragDrop: async (handlers: { onDrop(paths: string[]): void }) => {
    h.drop = handlers;
    return () => {};
  },
}));
vi.mock("../core/nav", () => ({
  exitDest: (route: { returnTo?: unknown }) => route.returnTo ?? { view: "home" },
  navigate: (r: unknown) => void h.navigations.push(r),
}));
vi.mock("../core/app-close", () => ({
  registerBeforeClose: () => () => {},
  registerCloseTask: () => () => {},
}));
vi.mock("../ui/temp-project", () => ({
  createTempLeaveGate: () => ({}),
  createTempExits: () => ({
    confirm: async () => true,
    confirmLeave: (dest: () => void) => dest(),
    keep: async () => "kept",
  }),
}));
vi.mock("../ui/menu", () => ({ closeMenu: () => {} }));
vi.mock("../ui/icons", () => ({ icon: () => "" }));
vi.mock("../editor/media/relink", () => ({
  openRelinkDialog: () => () => {},
  isStillInfo: () => true,
}));
vi.mock("./copy", () => ({
  copyImage: (doc: unknown, blobFor?: (m: MediaRef) => Blob | null) => void h.copies.push({ doc, blobFor }),
}));
vi.mock("./export-dialog", () => ({
  openImageExportDialog: () => {
    h.exports++;
  },
}));
// What the real menu reads at open time: the focused element, which it hands
// focus back to on close.
vi.mock("./image-menu", () => ({
  openImageMenu: (anchor: unknown, _ctx: unknown, fromKeyboard: boolean) =>
    void h.menuOpens.push({
      buttonFocused: (document as unknown as { activeElement: unknown }).activeElement === anchor,
      fromKeyboard,
    }),
}));
vi.mock("./crop-image", () => ({ cancelImageCrop: () => {} }));
vi.mock("./layers-panel", () => ({
  mountLayersPanel: (_el: unknown, ctx: Record<string, unknown>) => {
    h.ctx = ctx;
    if (h.panelOverlay) {
      (ctx.registerOverlay as (c: () => void) => () => void)(() => {
        h.overlayClosed++;
      });
    }
    return { dispose: () => {} };
  },
}));
vi.mock("./toolbar", () => ({ mountToolbar: () => ({ dispose: () => {} }) }));
vi.mock("./inspector", () => ({
  mountImageInspector: () => ({ dispose: () => {}, dropPreview: () => {} }),
}));
vi.mock("./select-tool", () => ({
  mountSelectTool: () => ({
    dispose: () => {},
    cropLayer: () => {},
    revertCrop: () => {},
    fontsChanged: () => void h.ghostPokes++,
    chrome: {},
    grab: () => {},
    hitTest: () => null,
  }),
}));
vi.mock("./ink/ink", () => ({
  mountInk: () => {
    if (h.inkThrows) throw new Error("The ink layer could not be created.");
    return { dispose: () => {} };
  },
}));
vi.mock("./view", async () => {
  const { Store } = await import("../core/store");
  return {
    zoomStep: (z: number) => z,
    createViewController: (_s: unknown, _c: unknown, _size: unknown, opts?: { panThroughBlock?: () => boolean }) => {
      h.viewOpts = opts ?? null;
      return {
      store: new Store({ zoom: 1, panX: 0, panY: 0, dpr: 1, stageW: 900, stageH: 500 }),
      fit: () => {},
      actual: () => {},
      zoomAt: () => {},
      panBy: () => {},
      clientToCanvas: (x: number, y: number) => ({ x, y }),
      canvasToClient: (x: number, y: number) => ({ x, y }),
      panning: false,
      dispose: () => {},
      };
    },
  };
});
vi.mock("./render", () => ({
  renderComposite: () => {},
  PreviewResources: class {
    private disposed = false;
    setView(): void {}
    onChange(): () => void {
      return () => {};
    }
    onMediaDims(): () => void {
      return () => {};
    }
    invalidate(): void {}
    // As the real PhotoCache: nothing once disposed.
    blobFor(m: MediaRef): Blob | null {
      return this.disposed ? null : (h.held.get(m.id) ?? null);
    }
    dispose(): void {
      this.disposed = true;
    }
  },
}));
vi.mock("./render/export", () => ({
  renderThumbnail: (doc: unknown, opts?: { signal?: AbortSignal; blobFor?: (m: MediaRef) => Blob | null }) =>
    new Promise<Blob>((resolve, reject) => {
      h.thumbs.push({ doc, opts, resolve, reject });
      opts?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }),
}));
vi.mock("./save", () => ({
  saveBlob: (dest: { projectPath?: string }, _fmt: string, blob: Blob) =>
    new Promise<{ path: string }>((resolve) => {
      h.saves.push({ dest, blob, resolve: () => resolve({ path: "card.jpg" }) });
    }),
}));
// The session is the real one's shape with no disk behind it: undo history,
// autosave and the save badge are not what these tests are about.
vi.mock("../core/session", async (importOriginal) => {
  const real = await importOriginal<typeof import("../core/session")>();
  const { Store } = await import("../core/store");
  class FakeSession {
    readonly store: InstanceType<typeof Store<ProjectFile>>;
    readonly temp: InstanceType<typeof Store<boolean>>;
    readonly saveState = new Store<string>("saved");
    readonly history = { canUndo: false, canRedo: false };
    leaveGuard: unknown = null;
    blockLeave: unknown = null;
    disposed = 0;
    constructor(
      readonly path: string,
      initial: ProjectFile,
      opts?: { temp?: boolean },
    ) {
      this.store = new Store(initial);
      this.temp = new Store(opts?.temp === true);
      h.sessions.push(this);
    }
    get project(): ProjectFile {
      return this.store.get();
    }
    commit(fn: (p: ProjectFile) => ProjectFile): void {
      this.store.set(fn(this.store.get()));
    }
    commitFrom(): void {}
    replace(p: ProjectFile): void {
      this.store.set(p);
    }
    undo(): void {}
    redo(): void {}
    holdAutosave(): () => void {
      return () => {};
    }
    async save(): Promise<void> {}
    async dispose(): Promise<void> {
      this.disposed++;
    }
  }
  return { ...real, ProjectSession: FakeSession };
});

const { mountImageEditor, writeProjectThumb } = await import("./image-editor");
const { currentSession, settingsStore } = await import("../core/session");

/* ---------------- fake DOM ---------------- */

type Handler = (e: unknown) => void;

class Target {
  private listeners = new Map<string, Set<Handler>>();
  addEventListener(t: string, fn: Handler): void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.listeners.get(t)?.delete(fn);
  }
  fire(t: string, e: unknown): void {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn(e);
  }
}

class FakeElement extends Target {}

class El extends FakeElement {
  readonly tagName: string;
  isContentEditable = false;
  id = "";
  className = "";
  title = "";
  value = "";
  spellcheck = true;
  disabled = false;
  textContent = "";
  children: El[] = [];
  classList = { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false };
  constructor(tag = "div") {
    super();
    this.tagName = tag.toUpperCase();
  }
  appendChild(c: El): El {
    this.children.push(c);
    return c;
  }
  after(): void {}
  remove(): void {}
  setAttribute(): void {}
  blur(): void {}
  focus(): void {}
  select(): void {}
  getContext(): unknown {
    return { setTransform: () => {}, clearRect: () => {} };
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
    return { left: 0, top: 0, width: 900, height: 500 };
  }
  click(): void {
    this.fire("click", { detail: 1 });
  }
}

/** The shell's root: its markup is not parsed, each selector gets its own
 *  element, the same one every time it is asked for. */
class Root extends El {
  readonly found = new Map<string, El>();
  innerHTML = "";
  querySelector(sel: string): El | null {
    if (sel === "#ed-keep") return null;
    let el = this.found.get(sel);
    if (!el) {
      el = new El(sel === "#imged-canvas" ? "canvas" : "div");
      this.found.set(sel, el);
    }
    return el;
  }
}

let win: Target;
let modal = false;

beforeEach(() => {
  h.toasts.length = 0;
  h.sharedNotices = 0;
  h.exports = 0;
  h.copies.length = 0;
  h.navigations.length = 0;
  h.ctx = null;
  h.inkThrows = false;
  h.panelOverlay = false;
  h.overlayClosed = 0;
  h.thumbs.length = 0;
  h.saves.length = 0;
  h.held.clear();
  h.sessions.length = 0;
  h.recents = [];
  h.viewOpts = null;
  h.drop = null;
  h.menuOpens.length = 0;
  h.fontCalls.length = 0;
  h.fontEnsures.length = 0;
  h.fontMissing.clear();
  h.fontsChanged = null;
  h.ghostPokes = 0;
  h.cutLoads = 0;
  h.cutLoad = null;
  h.cutLoadWaits = false;
  h.cutMounts.length = 0;
  h.cutBusy = false;
  h.cutDisposed = 0;
  modal = false;
  win = Object.assign(new Target(), {
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
    devicePixelRatio: 1,
  });
  vi.stubGlobal("window", win);
  vi.stubGlobal(
    "document",
    Object.assign(new Target(), {
      activeElement: null,
      querySelector: (s: string) => (modal && s === ".modal-backdrop" ? {} : null),
      createElement: (tag: string) => new El(tag),
    }),
  );
  vi.stubGlobal("Element", FakeElement);
  vi.stubGlobal("HTMLElement", FakeElement);
});
afterEach(() => {
  currentSession.set(null);
  vi.unstubAllGlobals();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

const photo = (path: string): MediaInfo => ({
  path,
  size: 1234,
  mtimeMs: 9,
  kind: "image",
  duration: 0,
  width: 320,
  height: 180,
  hasAudio: false,
  oriented: true,
});

/** Photos added in order, each above the last: the FIRST is bottom-most. */
function withPhotos(...paths: string[]): ProjectFile {
  let p = createBlankImageProject("Holiday card", 641, 361, "#ffffff");
  let top: string | null = null;
  for (const path of paths) {
    const r = addPhotoLayer(p, photo(path), { above: top });
    p = r.project;
    top = r.trackId;
  }
  return p;
}

async function mount(project: ProjectFile, isStale: () => boolean = () => false) {
  const root = new Root();
  const handle = await mountImageEditor(
    root as unknown as HTMLElement,
    { view: "editor", projectPath: "C:/Users/Ana/Documents/Taroting/Holiday card.trt" } as never,
    isStale,
    { project, missing: [], recovered: false },
  );
  const ctx = h.ctx as unknown as {
    mode: { get(): string; set(m: string): void };
    selection: { get(): string | null; set(id: string | null): void };
    session: { project: ProjectFile; commit(fn: (p: ProjectFile) => ProjectFile): void };
    tools: { get(): { tool: string; cutShape: string }; set(s: unknown): void };
  };
  const $ = (sel: string): El => root.querySelector(sel)!;
  const key = (k: string, extra: Record<string, unknown> = {}): void =>
    win.fire("keydown", {
      key: k,
      code: k === "Delete" ? "Delete" : k,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      target: null,
      defaultPrevented: false,
      preventDefault: () => {},
      ...extra,
    });
  return { root, handle, ctx, $, key };
}

/** Leave the editor, finishing any Home-card render it starts on the way. */
async function leave(m: { handle: { dispose(): Promise<void> } }): Promise<void> {
  const left = m.handle.dispose();
  for (let i = 0; i < 4; i++) {
    await flush();
    for (const t of h.thumbs) t.resolve(new Blob([new Uint8Array(2)], { type: "image/jpeg" }));
    await flush();
    for (const s of h.saves) s.resolve();
  }
  await left;
}

/* ---------------- C125: Export and Copy image during a crop ---------------- */

describe("Export and Copy image refuse while a crop, dialog, menu or picker is open", () => {
  it("during a layer crop: no dialog, no copy, the crop stays, and the buttons are greyed", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    m.ctx.mode.set("crop-layer");
    await flush();
    expect(m.$("#ed-export").disabled).toBe(true);
    expect(m.$("#imged-copy").disabled).toBe(true);
    // A click that reaches them anyway (the button greys on the store's
    // microtask) is still refused.
    m.$("#ed-export").click();
    m.$("#imged-copy").click();
    expect(h.exports).toBe(0);
    expect(h.copies).toEqual([]);
    expect(m.ctx.mode.get()).toBe("crop-layer");
    expect(h.toasts).toEqual([
      "info:Finish the crop first, then export.",
      "info:Finish the crop first, then copy the image.",
    ]);
    m.ctx.mode.set("idle");
    await flush();
    expect(m.$("#ed-export").disabled).toBe(false);
    expect(m.$("#imged-copy").disabled).toBe(false);
    await m.handle.dispose();
  });

  it("behind an open menu or picker (a keyboard hold) and behind a dialog", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const release = blockShortcuts();
    try {
      m.$("#ed-export").click();
      m.$("#imged-copy").click();
    } finally {
      release();
    }
    modal = true;
    m.$("#ed-export").click();
    modal = false;
    expect(h.exports).toBe(0);
    expect(h.copies).toEqual([]);
    expect(h.toasts).toEqual([
      "info:Close the open menu or picker first, then export.",
      "info:Close the open menu or picker first, then copy the image.",
      "info:Close the dialog first, then export.",
    ]);
    await m.handle.dispose();
  });

  it("control: with nothing open, Export opens its dialog and Copy copies with the held photos", async () => {
    const p = withPhotos("C:/p/harbour.jpg");
    const media = layersOf(p)[0]!.media;
    const held = new Blob([new Uint8Array(5)], { type: "image/jpeg" });
    h.held.set(media.id, held);
    const m = await mount(p);
    m.$("#ed-export").click();
    m.$("#imged-copy").click();
    expect(h.exports).toBe(1);
    expect(h.copies).toHaveLength(1);
    // C130: the copy is handed the preview's own photo files.
    expect(h.copies[0]!.blobFor?.(media)).toBe(held);
    expect(h.toasts).toEqual([]);
    await m.handle.dispose();
  });
});

/* ---------------- C129: Space on the project name ---------------- */

describe("Space on the focused project name", () => {
  it("starts the rename and goes no further (no hold to pan behind it)", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    let stopped = 0;
    let prevented = 0;
    const name = m.$("#ed-name");
    name.fire("keydown", {
      key: " ",
      preventDefault: () => {
        prevented++;
      },
      stopPropagation: () => {
        stopped++;
      },
    });
    expect(prevented).toBe(1);
    expect(stopped).toBe(1);
    // The rename field is in.
    expect(name.children.map((c) => c.tagName)).toEqual(["INPUT"]);
    await m.handle.dispose();
  });
});

/* ---------------- C132: the Delete key and the selection ---------------- */

describe("the Delete key", () => {
  it("selects the neighbour, as the layer menu's Delete does", async () => {
    // Three photos: layersOf lists top first, so [top, middle, bottom].
    const p = withPhotos("C:/p/bottom.jpg", "C:/p/middle.jpg", "C:/p/top.jpg");
    const [top, middle, bottom] = layersOf(p).map((l) => l.trackId) as [string, string, string];
    const m = await mount(p);
    m.ctx.selection.set(middle);
    m.key("Delete");
    await flush();
    // The one below takes its place…
    expect(layersOf(m.ctx.session.project).map((l) => l.trackId)).toEqual([top, bottom]);
    expect(m.ctx.selection.get()).toBe(bottom);
    // …and with nothing below, the one above.
    m.key("Delete");
    await flush();
    expect(layersOf(m.ctx.session.project).map((l) => l.trackId)).toEqual([top]);
    expect(m.ctx.selection.get()).toBe(top);
    // The last layer leaves nothing to select.
    m.key("Delete");
    await flush();
    expect(layersOf(m.ctx.session.project)).toEqual([]);
    expect(m.ctx.selection.get()).toBe(null);
    await leave(m);
  });

  it("does nothing during a crop", async () => {
    const p = withPhotos("C:/p/bottom.jpg", "C:/p/top.jpg");
    const ids = layersOf(p).map((l) => l.trackId);
    const m = await mount(p);
    m.ctx.selection.set(ids[0]!);
    m.ctx.mode.set("crop-layer");
    m.key("Delete");
    await flush();
    expect(layersOf(m.ctx.session.project).map((l) => l.trackId)).toEqual(ids);
    expect(m.ctx.selection.get()).toBe(ids[0]);
    await m.handle.dispose();
  });
});

/* ---------------- C126: hold to pan inside a crop ---------------- */

describe("the view's keyboard-hold pass-through", () => {
  it("is open exactly while either crop is", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const through = h.viewOpts?.panThroughBlock;
    expect(through?.()).toBe(false);
    m.ctx.mode.set("crop-image");
    expect(through?.()).toBe(true);
    m.ctx.mode.set("crop-layer");
    expect(through?.()).toBe(true);
    m.ctx.mode.set("idle");
    expect(through?.()).toBe(false);
    await m.handle.dispose();
  });
});

/* ---------------- ts-image-1: the Canvas menu button and Space ---------------- */

describe("the Canvas menu button", () => {
  /** The button, with focus and blur tracked on the fake document. */
  function focusable(btn: El): void {
    const doc = document as unknown as { activeElement: unknown };
    btn.focus = () => {
      doc.activeElement = btn;
    };
    btn.blur = () => {
      if (doc.activeElement === btn) doc.activeElement = null;
    };
  }

  it("a pointer open is not recorded with the button focused, so a pick cannot hand focus back to it", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const btn = m.$("#imged-menu");
    focusable(btn);
    // Chromium focuses a button on mousedown; the click follows with detail 1.
    btn.focus();
    btn.fire("click", { detail: 1 });
    expect(h.menuOpens).toEqual([{ buttonFocused: false, fromKeyboard: false }]);
    expect((document as unknown as { activeElement: unknown }).activeElement).not.toBe(btn);
    await m.handle.dispose();
  });

  it("control: a keyboard open keeps the button as the opener and starts on the first row", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const btn = m.$("#imged-menu");
    focusable(btn);
    btn.focus();
    btn.fire("click", { detail: 0 });
    expect(h.menuOpens).toEqual([{ buttonFocused: true, fromKeyboard: true }]);
    // Blurred after the open, all the same.
    expect((document as unknown as { activeElement: unknown }).activeElement).not.toBe(btn);
    await m.handle.dispose();
  });
});

/* ---------------- toast.refuse: a refused file is not a failure ---------------- */

describe("a dropped file that is not an image", () => {
  it("is refused without being recorded as a failure", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    h.drop!.onDrop(["C:/v/clip.mp4"]);
    await flush();
    expect(h.toasts).toEqual(["refuse:Only images can be added to an image project."]);
    await m.handle.dispose();
  });
});

/* ---------------- C131: a mount that throws half-way ---------------- */

describe("a mount whose body throws after the session is published", () => {
  it("closes what it parked, releases the session and routes out with one toast", async () => {
    h.inkThrows = true;
    h.panelOverlay = true;
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    // The overlay parked before the throw is closed, not left on the page.
    expect(h.overlayClosed).toBe(1);
    expect(currentSession.get()).toBe(null);
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.disposed).toBe(1);
    expect(h.toasts).toEqual(["error:Couldn't open this image project: The ink layer could not be created."]);
    expect(h.navigations).toEqual([{ view: "home" }]);
    expect(m.root.textContent).toBe("");
    // The handle it returns is a no-op.
    await m.handle.dispose();
    expect(h.sessions[0]!.disposed).toBe(1);
  });
});

/* ---------------- C130: the card render on leave ---------------- */

describe("the Home card rendered on leave", () => {
  it("is handed the photo files the preview held, though the preview is gone by then", async () => {
    const p = withPhotos("C:/p/bottom.jpg", "C:/p/top.jpg");
    const [topMedia, bottomMedia] = layersOf(p).map((l) => l.media) as [MediaRef, MediaRef];
    const held = new Blob([new Uint8Array(7)], { type: "image/jpeg" });
    // Only one of the two decoded so far: the other is still read from disk.
    h.held.set(bottomMedia.id, held);
    const m = await mount(p);
    // A pixel change, so the card is owed.
    m.ctx.session.commit((d) => ({ ...d, image: { ...d.image! } }));
    await flush();
    const left = m.handle.dispose();
    await flush();
    expect(h.thumbs).toHaveLength(1);
    const blobFor = h.thumbs[0]!.opts?.blobFor;
    expect(blobFor?.(bottomMedia)).toBe(held);
    expect(blobFor?.(topMedia)).toBe(null);
    h.thumbs[0]!.resolve(new Blob([new Uint8Array(2)], { type: "image/jpeg" }));
    await flush();
    h.saves[0]!.resolve();
    await left;
    expect(h.saves).toHaveLength(1);
  });

  it("does not hold the screen's published session while the card renders", async () => {
    // A permanent project's leave navigates only while `currentSession` is
    // still the screen it was asked from (ui/temp-project leavePermanent). The
    // card render can hold dispose for up to THUMB_CAP_MS; a session still
    // published through it let a late leave save navigate Home over the file
    // an Explorer open had just shown.
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const session = currentSession.get();
    expect(session).not.toBe(null);
    m.ctx.session.commit((d) => ({ ...d, image: { ...d.image! } }));
    await flush();
    const left = m.handle.dispose();
    // Synchronously, before the render has even been asked for.
    expect(currentSession.get()).toBe(null);
    await flush();
    // The render is out and the session's final save has not run: the window
    // the leave guard has to see through.
    expect(h.thumbs).toHaveLength(1);
    expect(h.sessions[0]!.disposed).toBe(0);
    expect(currentSession.get()).toBe(null);
    h.thumbs[0]!.resolve(new Blob([new Uint8Array(3)], { type: "image/jpeg" }));
    await flush();
    h.saves[0]!.resolve();
    await left;
    expect(h.sessions[0]!.disposed).toBe(1);
  });

  it("leaves a newer screen's published session alone", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    const newer = { path: "C:/p/next.trt" } as unknown as Parameters<typeof currentSession.set>[0];
    currentSession.set(newer);
    await leave(m);
    expect(currentSession.get()).toBe(newer);
  });
});

/* ---------------- C130: writeProjectThumb ---------------- */

describe("writeProjectThumb", () => {
  const doc = (id: string): ProjectFile => ({ id, name: id }) as unknown as ProjectFile;
  const jpeg = (n: number): Blob => new Blob([new Uint8Array(n)], { type: "image/jpeg" });
  const far = (): number => Date.now() + 60_000;

  it("a newer render of the same project aborts the older one, which saves nothing", async () => {
    const a = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const b = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    expect(h.thumbs).toHaveLength(2);
    expect(h.thumbs[0]!.opts?.signal?.aborted).toBe(true);
    expect(h.thumbs[1]!.opts?.signal?.aborted).toBe(false);
    const newer = jpeg(9);
    h.thumbs[1]!.resolve(newer);
    await flush();
    expect(h.saves.map((s) => s.blob)).toEqual([newer]);
    h.saves[0]!.resolve();
    await Promise.all([a, b]);
    expect(h.saves).toHaveLength(1);
  });

  it("renders of different projects leave each other alone", async () => {
    const a = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const b = writeProjectThumb(doc("p2"), "C:/B.trt", far());
    expect(h.thumbs.map((t) => t.opts?.signal?.aborted)).toEqual([false, false]);
    h.thumbs[0]!.resolve(jpeg(3));
    h.thumbs[1]!.resolve(jpeg(4));
    await flush();
    expect(h.saves.map((s) => s.dest.projectPath).sort()).toEqual(["C:/A.trt", "C:/B.trt"]);
    for (const s of h.saves) s.resolve();
    await Promise.all([a, b]);
  });

  it("the deadline stops the waiting, never the render: a late render still saves its card", async () => {
    await writeProjectThumb(doc("p1"), "C:/A.trt", Date.now() + 5);
    // Returned on the deadline with the render still running, not aborted.
    expect(h.thumbs).toHaveLength(1);
    expect(h.thumbs[0]!.opts?.signal?.aborted).toBe(false);
    const late = jpeg(6);
    h.thumbs[0]!.resolve(late);
    await flush();
    expect(h.saves.map((s) => s.blob)).toEqual([late]);
    h.saves[0]!.resolve();
  });

  it("an older render already saving finishes before the newer one writes, never over it", async () => {
    const a = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const older = jpeg(3);
    h.thumbs[0]!.resolve(older);
    await flush();
    // The older one is mid-save when the newer one starts.
    expect(h.saves.map((s) => s.blob)).toEqual([older]);
    const b = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const newer = jpeg(8);
    h.thumbs[1]!.resolve(newer);
    await flush();
    // Queued behind the save in flight.
    expect(h.saves.map((s) => s.blob)).toEqual([older]);
    h.saves[0]!.resolve();
    await flush();
    expect(h.saves.map((s) => s.blob)).toEqual([older, newer]);
    h.saves[1]!.resolve();
    await Promise.all([a, b]);
  });

  it("a render queued behind a save is dropped when a newer one starts", async () => {
    const a = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const first = jpeg(3);
    h.thumbs[0]!.resolve(first);
    await flush();
    // The second finishes drawing while the first is still saving: it waits.
    const b = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    h.thumbs[1]!.resolve(jpeg(4));
    await flush();
    // A third starts before the second's turn came: the second is superseded.
    const c = writeProjectThumb(doc("p1"), "C:/A.trt", far());
    const third = jpeg(5);
    h.thumbs[2]!.resolve(third);
    h.saves[0]!.resolve();
    await flush();
    expect(h.saves.map((s) => s.blob)).toEqual([first, third]);
    h.saves[1]!.resolve();
    await Promise.all([a, b, c]);
  });

  it("hands the render the photo files the caller holds", async () => {
    const held = jpeg(5);
    const blobFor = (m: MediaRef): Blob | null => (m.id === "m1" ? held : null);
    void writeProjectThumb(doc("p1"), "C:/C.trt", Date.now());
    void writeProjectThumb(doc("p1"), "C:/D.trt", Date.now(), blobFor);
    expect(h.thumbs[1]!.opts?.blobFor?.({ id: "m1" } as MediaRef)).toBe(held);
    h.thumbs[0]!.reject(new Error("offline"));
    h.thumbs[1]!.reject(new Error("offline"));
    await flush();
    expect(h.saves).toEqual([]);
  });
});

/* ---------------- 0.9.4: library and installed fonts ---------------- */

describe("fonts on the image canvas", () => {
  type TextGen = Extract<NonNullable<MediaRef["generator"]>, { type: "text" }>;
  const text = (over: Partial<TextGen> = {}): TextGen => ({
    type: "text",
    text: "Hi",
    fontFamily: "Segoe UI",
    sizePx: 30,
    color: "#ffffff",
    bold: false,
    italic: false,
    ...over,
  });
  const withTexts = (...gens: TextGen[]): ProjectFile => {
    let p = withPhotos("C:/p/harbour.jpg");
    for (const g of gens) p = addGeneratorLayer(p, g, 100, 40, "Text").project;
    return p;
  };
  /** requestAnimationFrame calls: each is a stage repaint asked for */
  const countFrames = (): { n: number } => {
    const frames = { n: 0 };
    (win as unknown as { requestAnimationFrame: () => number }).requestAnimationFrame = () => {
      frames.n++;
      return 0; // never "pending", so each request is seen
    };
    return frames;
  };

  it("a project using only the six legacy fonts makes no font call at all", async () => {
    const m = await mount(withTexts(text({ fontFamily: "Impact", bold: true }), text({ fontFamily: "Georgia" })));
    // An edit that brings in another legacy text layer asks nothing either.
    m.ctx.session.commit((p) => addGeneratorLayer(p, text({ fontFamily: "Arial" }), 80, 30, "Text").project);
    await flush();
    await m.handle.dispose();
    expect(h.fontCalls).toEqual([]);
  });

  it("on open: watches, asks for each font once, then one notice naming the missing ones", async () => {
    h.fontMissing.add("lib:Gone");
    h.fontMissing.add("Old Face");
    const frames = countFrames();
    const m = await mount(withTexts(
      text({ fontId: "lib:Gone", bold: true }),
      text({ fontId: "lib:Here" }),
      text({ fontId: "lib:Gone", bold: true }),
      text({ fontId: "Old Face" }),
    ));
    // Not awaited by the mount: the editor is up while the fonts load.
    expect(h.fontCalls).toEqual(["watch", "ensure:Old Face,lib:Gone/b,lib:Here"]);
    expect(h.toasts).toEqual([]);
    const before = frames.n;
    h.fontEnsures[0]!();
    await flush();
    expect(frames.n).toBe(before + 1);
    // One notice (amber, not info), worded by the shared helper.
    expect(h.toasts).toEqual([
      "notice:Fonts Old Face and Gone aren't on this PC. Showing Segoe UI. Import them in Settings, or pick other fonts.",
    ]);
    expect(h.sharedNotices).toBe(1);
    await m.handle.dispose();
    expect(h.fontCalls.at(-1)).toBe("unwatch");
  });

  it("repaints when the runtime says the fonts changed", async () => {
    const frames = countFrames();
    const m = await mount(withTexts(text({ fontId: "Consolas" })));
    const before = frames.n;
    h.fontsChanged!();
    expect(frames.n).toBe(before + 1);
    // The crop ghost draws text on its own canvas: it is told too.
    expect(h.ghostPokes).toBe(1);
    await m.handle.dispose();
  });

  it("a font an edit brings in is asked for then (and watched), with no notice", async () => {
    h.fontMissing.add("lib:Pasted");
    const m = await mount(withTexts(text()));
    expect(h.fontCalls).toEqual([]);
    m.ctx.session.commit((p) => addGeneratorLayer(p, text({ fontId: "lib:Pasted", italic: true }), 80, 30, "Text").project);
    await flush();
    expect(h.fontCalls).toEqual(["watch", "ensure:lib:Pasted/i"]);
    h.fontEnsures[0]!();
    await flush();
    expect(h.toasts).toEqual([]);
    // The same font again asks nothing new.
    m.ctx.session.commit((p) => addGeneratorLayer(p, text({ fontId: "lib:Pasted", italic: true }), 80, 30, "Text").project);
    await flush();
    expect(h.fontCalls).toEqual(["watch", "ensure:lib:Pasted/i"]);
    await m.handle.dispose();
  });
});

/* ---------------- 0.9.7: Cut out ---------------- */

/** A photo with a cut-out of itself above it, written the way a cut leaves it. */
function withPiece(): ProjectFile {
  const p = withPhotos("C:/p/harbour.jpg");
  const [src] = p.timeline.tracks.filter((t) => t.kind === "video" && t.clips.length === 1);
  const piece = addPhotoLayer(p, photo("C:/p/harbour.jpg"), { above: src!.id });
  const tracks = piece.project.timeline.tracks.map((t) => {
    const c = t.clips[0]!;
    if (t.id === piece.trackId) {
      return { ...t, name: "Cut-out 1", clips: [{ ...c, piece: { box: [10, 10, 40, 30] as [number, number, number, number] }, transform: { ...c.transform!, crop: { x: 10, y: 10, w: 40, h: 30 } } }] };
    }
    if (t.id === src!.id) return { ...t, clips: [{ ...c, holes: [{ of: piece.trackId, box: [10, 10, 40, 30] as [number, number, number, number] }] }] };
    return t;
  });
  return { ...piece.project, timeline: { ...piece.project.timeline, tracks } };
}

/** Wait (a few turns of the event loop) until `ok` holds: a dynamic import
 *  settles after more than a handful of microtasks. */
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 0));
}

describe("Cut out in the shell (0.9.7)", () => {
  const C = { key: "c", code: "KeyC" };

  it("a 0.9.6 project mounts without loading any cut code, and nothing loads until Cut out is picked", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    await flush();
    expect(h.cutLoads).toBe(0);
    expect(h.cutMounts).toHaveLength(0);
    // [ / ] and every other tool leave it alone
    m.key("v", { code: "KeyV" });
    m.key("e", { code: "KeyE" });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(h.cutMounts).toHaveLength(0);
    await m.handle.dispose();
  });

  it("a project with a cut-out waits for the drawing code before it mounts", async () => {
    h.cutLoadWaits = true;
    const p = withPiece();
    let done = false;
    const pending = mount(p).then((m) => {
      done = true;
      return m;
    });
    await flush();
    expect(h.cutLoads).toBe(1);
    // nothing of the editor exists yet: no panel, no session
    expect(h.ctx).toBeNull();
    expect(h.sessions).toHaveLength(0);
    expect(done).toBe(false);
    h.cutLoad!.resolve();
    const m = await pending;
    expect(h.ctx).not.toBeNull();
    expect(h.toasts).toEqual([]);
    // the cut-out survived the load's validation
    expect(layersOf(m.ctx.session.project).map((l) => l.name)).toEqual(["Cut-out 1", "harbour"]);
    await m.handle.dispose();
  });

  it("a mount made stale during that load returns the no-op handle and touches nothing", async () => {
    h.cutLoadWaits = true;
    let stale = false;
    const pending = mount(withPiece(), () => stale);
    await flush();
    stale = true;
    h.cutLoad!.resolve();
    const m = await pending;
    expect(h.ctx).toBeNull();
    expect(h.sessions).toHaveLength(0);
    expect(currentSession.get()).toBe(null);
    expect(m.root.innerHTML).toBe("");
    await m.handle.dispose();
  });

  it("a failed load still opens the editor and says the cut-outs can't be shown", async () => {
    h.cutLoadWaits = true;
    const pending = mount(withPiece());
    await flush();
    h.cutLoad!.reject(new Error("chunk gone"));
    const m = await pending;
    expect(h.ctx).not.toBeNull();
    expect(h.toasts).toEqual(["error:Cut-outs can't be shown right now."]);
    await m.handle.dispose();
  });

  it("C picks Cut out (the tool's code loads then) and Escape goes back to Select", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    m.key("c", C);
    expect(m.ctx.tools.get().tool).toBe("cutout");
    await until(() => h.cutMounts.length > 0);
    expect(h.cutMounts).toHaveLength(1);
    // handed the Select tool's hooks it needs
    expect(h.cutMounts[0]!.select).toMatchObject({ chrome: {}, grab: expect.any(Function), hitTest: expect.any(Function) });
    m.key("Escape", { code: "Escape" });
    expect(m.ctx.tools.get().tool).toBe("select");
    // picked again: the same tool, not a second one
    m.key("c", C);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(h.cutMounts).toHaveLength(1);
    await m.handle.dispose();
    expect(h.cutDisposed).toBe(1);
  });

  it("Escape while a cut is being drawn is the cut's: the tool stays Cut out", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    m.key("c", C);
    await until(() => h.cutMounts.length > 0);
    h.cutBusy = true;
    m.key("Escape", { code: "Escape" });
    expect(m.ctx.tools.get().tool).toBe("cutout");
    h.cutBusy = false;
    m.key("Escape", { code: "Escape" });
    expect(m.ctx.tools.get().tool).toBe("select");
    await m.handle.dispose();
  });

  it("[ and ] do nothing under Cut out", async () => {
    const m = await mount(withPhotos("C:/p/harbour.jpg"));
    m.key("c", C);
    const before = m.ctx.tools.get();
    m.key("]", { code: "BracketRight" });
    m.key("[", { code: "BracketLeft" });
    expect(m.ctx.tools.get()).toBe(before);
    await m.handle.dispose();
  });

  it("Cut out starts on the shape Settings remembers", async () => {
    const prev = settingsStore.get();
    settingsStore.set({ ...prev, cutShape: "polygon" });
    try {
      const m = await mount(withPhotos("C:/p/harbour.jpg"));
      expect(m.ctx.tools.get().cutShape).toBe("polygon");
      await m.handle.dispose();
    } finally {
      settingsStore.set(prev);
    }
  });

  it("an image action someone bound to C in 0.9.6 keeps C here; neither binding is lost", async () => {
    // The first listed action with a handler wins a shared chord (setBindings
    // walks DEFAULT_SHORTCUTS in order, and every image tool is listed before
    // pdfCutOut): the Eraser, as before 0.9.7. Settings flags the clash and
    // keeps both, so the person decides.
    const prev = settingsStore.get();
    settingsStore.set({ ...prev, shortcuts: { ...prev.shortcuts, imgEraser: "C" } });
    try {
      const m = await mount(withPhotos("C:/p/harbour.jpg"));
      m.key("c", C);
      expect(m.ctx.tools.get().tool).toBe("eraser");
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
      expect(h.cutMounts).toHaveLength(0);
      expect(settingsStore.get().shortcuts.imgEraser).toBe("C");
      expect(settingsStore.get().shortcuts.pdfCutOut).toBe("C");
      // and Settings marks the pair in the image editor, so the person sees it
      expect(findConflicts(settingsStore.get().shortcuts)).toContainEqual({ chord: "C", mode: "image", actions: ["imgEraser", "pdfCutOut"] });
      // the toolbar's Cut out button still picks it (that path is the store)
      m.ctx.tools.set({ ...m.ctx.tools.get(), tool: "cutout" });
      await until(() => h.cutMounts.length > 0);
      expect(h.cutMounts).toHaveLength(1);
      await m.handle.dispose();
    } finally {
      settingsStore.set(prev);
    }
  });
});
