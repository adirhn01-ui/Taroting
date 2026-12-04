// Elements in the image editor over the PDF editor's small fake DOM: a cut
// keeps its element in the same step (cut-tool.ts), the shelf comes and goes
// with Cut out at the foot of the real right-hand panel (inspector.ts
// setFooter), keeps the keyboard where it is across the panel's rebuilds,
// and places, refuses or blocks a tile by what the photo FILE says
// (elements.ts mountPhotoShelf). The view maps client px to canvas px with an
// offset and a zoom that are not 1, so a skipped mapping shows.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../core/store";
import type { PhotoElement, ProjectFile } from "../../core/types";
import { createBlankImageProject } from "../../core/image-project";
import { ELEMENTS_FULL_NOTICE } from "../../core/elements";
import { FakeElement, FakeEvent, installFakeDom, key, type FakeDocument, type FakeWindow } from "../../pdf/editor/fake-dom.test-util";
import { addPhotoLayer, findLayer, isPiece, layersOf, removeLayer } from "../layers";
import { createToolStore } from "../tool-state";

const slot = vi.hoisted(() => ({ drawer: {} as object | null }));
vi.mock("../render/cut-slot", () => ({
  cutDrawer: () => slot.drawer,
  loadCutDraw: () => Promise.resolve(slot.drawer),
}));
const spy = vi.hoisted(() => ({
  refuse: [] as string[],
  info: [] as string[],
  error: [] as string[],
  /** what file_stat answers for a path */
  stat: null as null | ((path: string) => { size: number; mtimeMs: number } | null),
  stats: [] as string[],
  fetches: [] as string[],
  decodes: 0,
  closed: 0,
}));
vi.mock("../../ui/toast", () => ({
  toast: {
    refuse: (m: string) => void spy.refuse.push(m),
    info: (m: string) => void spy.info.push(m),
    error: (m: string) => void spy.error.push(m),
  },
}));
vi.mock("../../core/ipc", async (orig) => {
  const real = await orig<typeof import("../../core/ipc")>();
  return {
    ...real,
    ipc: {
      ...real.ipc,
      fileStat: async (path: string) => {
        spy.stats.push(path);
        return spy.stat ? spy.stat(path) : null;
      },
    },
  };
});
vi.mock("../render/photos", async (orig) => {
  const real = await orig<typeof import("../render/photos")>();
  return {
    ...real,
    fetchPhoto: async (path: string) => {
      spy.fetches.push(path);
      return new Blob([new Uint8Array(8)]);
    },
    decodeStill: async () => {
      spy.decodes++;
      return { width: 100, height: 75, close: () => void spy.closed++ };
    },
  };
});
// The panel's own heavy parts, as the inspector's mount tests stand them in.
vi.mock("../text/text-section", () => ({ buildTextSection: () => (document as any).createElement("div") }));
vi.mock("../crop-image", () => ({ startImageCrop: () => () => {} }));
vi.mock("../canvas-size-dialog", () => ({ openCanvasSizeDialog: () => {} }));
vi.mock("../../editor/inspector/generated", () => ({ buildGeneratedSection: () => null }));
vi.mock("../../ui/menu", () => ({ showMenu: () => {}, closeMenu: () => {} }));
vi.mock("../icons", () => ({ imgIcon: (n: string) => `<svg data-i="${n}"></svg>` }));
vi.mock("../../ui/color-button", async (orig) => {
  const real = await orig<typeof import("../../ui/color-button")>();
  return {
    ...real,
    mountColorButton: () => {
      const el = (document as any).createElement("button");
      el.className = "btn btn--sm colorbtn";
      return { el, refresh() {}, setDisabled() {}, isOpen: () => false, close() {}, dropPreview() {}, dispose() {} };
    },
  };
});

const { mountCutTool } = await import("./cut-tool");
const { mountImageInspector } = await import("../inspector");
const { PHOTO_ELEMENT_BLOCKED, PHOTO_ELEMENT_REFUSED } = await import("./elements");

const W = 641;
const H = 361;
/** client = canvas × 2 + (100, 50): zoom 2 device px per canvas px at dpr 1 */
const ZOOM = 2;
const OX = 100;
const OY = 50;
const client = (x: number, y: number): { clientX: number; clientY: number } => ({ clientX: OX + x * ZOOM, clientY: OY + y * ZOOM });

const PHOTO = { path: "C:\\pics\\Harbour.jpg", size: 9876, mtimeMs: 11 };

class FakeObserver {
  static all: FakeObserver[] = [];
  observed = new Set<unknown>();
  constructor(readonly cb: (entries: any[]) => void) {
    FakeObserver.all.push(this);
  }
  observe(t: unknown): void {
    this.observed.add(t);
  }
  unobserve(t: unknown): void {
    this.observed.delete(t);
  }
  disconnect(): void {
    this.observed.clear();
  }
  report(tiles: FakeElement[]): void {
    this.cb(tiles.map((target) => ({ target, isIntersecting: true, boundingClientRect: { width: 77 } })));
  }
}

let doc: FakeDocument;
let win: FakeWindow;

beforeEach(() => {
  ({ doc, win } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  (doc as any).createElementNS = (_ns: string, t: string) => new FakeElement(t);
  // The panel empties itself with replaceChildren; through removeChild here,
  // so a focused node taken out of the document loses the focus, as it does
  // in a browser (even when it is put back).
  (FakeElement.prototype as any).replaceChildren = function (this: FakeElement, ...nodes: FakeElement[]) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...nodes);
  };
  (FakeElement.prototype as any).prepend = function (this: FakeElement, n: FakeElement) {
    this.insertBefore(n, this.firstChild);
  };
  const removeChild = FakeElement.prototype.removeChild;
  vi.spyOn(FakeElement.prototype, "removeChild").mockImplementation(function (this: FakeElement, c: any) {
    const out = removeChild.call(this, c);
    if (c instanceof FakeElement && c.contains(doc.activeElement)) doc.activeElement = doc.body;
    return out;
  });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  FakeObserver.all = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  slot.drawer = {};
  spy.refuse = [];
  spy.info = [];
  spy.error = [];
  spy.stat = null;
  spy.stats = [];
  spy.fetches = [];
  spy.decodes = 0;
  spy.closed = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (FakeElement.prototype as any).replaceChildren;
  delete (FakeElement.prototype as any).prepend;
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 0));
};

/** a 400 × 300 photo shown at 1:1, centred on the canvas */
function photoProject(): { p: ProjectFile; photo: string } {
  const base = createBlankImageProject("Img", W, H, "#ffffff");
  const a = addPhotoLayer(base, { ...PHOTO, kind: "image", duration: 0, width: 400, height: 300, hasAudio: false, oriented: true });
  return { p: a.project, photo: a.trackId };
}

/** A kept element of the photo, its box not square and away from 0. */
function element(id: string, over: Partial<PhotoElement> = {}): PhotoElement {
  return {
    id,
    t: "photo",
    media: { ...PHOTO, width: 400, height: 300, oriented: true },
    box: [30.5, 40, 120, 70],
    look: { scale: 1, rotate: 0 },
    ...over,
  };
}

interface Opts {
  tool?: "cutout" | "select";
  /** the real right-hand panel takes the shelf; false = no shelf at all */
  panel?: boolean;
  elements?: PhotoElement[];
  /** the photo file a layer already holds (PreviewResources.blobFor) */
  held?: boolean;
}

function setup(opts: Opts = {}) {
  const made = photoProject();
  const p0 = opts.elements ? { ...made.p, elements: opts.elements } : made.p;
  const store = new Store<ProjectFile>(p0);
  const past: ProjectFile[] = [];
  const session = {
    store,
    get project() {
      return store.get();
    },
    commit(m: (p: ProjectFile) => ProjectFile) {
      const next = m(store.get());
      if (next === store.get()) return;
      past.push(store.get());
      store.set(next);
    },
    commitFrom(before: ProjectFile) {
      past.push(before);
    },
    replace(p: ProjectFile) {
      store.set(p);
    },
    undo() {
      const q = past.pop();
      if (q) store.set(q);
    },
  };
  const stage = doc.createElement("div");
  (stage as any).getBoundingClientRect = () => ({ left: OX, top: OY, right: OX + W * ZOOM, bottom: OY + H * ZOOM, width: W * ZOOM, height: H * ZOOM });
  doc.body.appendChild(stage);
  const chrome = doc.createElement("div");
  chrome.className = "stage-overlay imged-select";
  stage.appendChild(chrome);
  const aside = doc.createElement("aside");
  doc.body.appendChild(aside);
  const tools = createToolStore(W, H);
  if (opts.tool !== "select") tools.set({ ...tools.get(), tool: "cutout" });
  const view = {
    store: new Store({ zoom: ZOOM, panX: 0, panY: 0, dpr: 1, stageW: 1600, stageH: 900 }),
    panning: false,
    canvasToClient: (x: number, y: number) => ({ x: OX + x * ZOOM, y: OY + y * ZOOM }),
    clientToCanvas: (x: number, y: number) => ({ x: (x - OX) / ZOOM, y: (y - OY) / ZOOM }),
  };
  const blob = new Blob([new Uint8Array(8)]);
  const ctx = {
    session,
    tools,
    view,
    selection: new Store<string | null>(null),
    mode: new Store<"idle" | "crop-image" | "crop-layer">("idle"),
    res: { status: () => ({ state: "ready" }), blobFor: () => (opts.held ? blob : null) },
    stage,
    requestRender: vi.fn(),
    setLive: () => {},
    holdAutosave: () => () => {},
    registerOverlay: () => () => {},
  };
  const panel = opts.panel === false ? null : mountImageInspector(aside as never, ctx as never, { cropLayer: () => true });
  const footers: (FakeElement | null)[] = [];
  const select = { chrome, grab: () => {}, hitTest: () => null };
  const tool = mountCutTool(ctx as never, {
    select: select as never,
    ...(panel
      ? {
          footer: (n: HTMLElement | null) => {
            footers.push(n as unknown as FakeElement | null);
            panel.setFooter(n);
          },
        }
      : {}),
  });
  const surface = (): FakeElement => stage.querySelector(".imged-cut")!;
  let ts = 0;
  const fire = (type: string, x: number, y: number): void => {
    surface().dispatchEvent(
      new FakeEvent(type, { ...client(x, y), button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse", shiftKey: false, timeStamp: (ts += 1000) }),
    );
  };
  /** a rectangle drawn on the photo, canvas px */
  const cut = (x0: number, y0: number, x1: number, y1: number): void => {
    fire("pointerdown", x0, y0);
    fire("pointermove", x1, y1);
    fire("pointerup", x1, y1);
  };
  const shelf = (): FakeElement | null => aside.querySelector(".elem-shelf");
  const tiles = (): FakeElement[] => aside.querySelectorAll(".elem-shelf__tile");
  const placeOf = (t: FakeElement): FakeElement => t.querySelector(".elem-shelf__place")!;
  const dispose = (): void => {
    tool.dispose();
    panel?.dispose();
  };
  return { ctx, store, session, past, tools, stage, aside, panel, tool, footers, photo: made.photo, cut, shelf, tiles, placeOf, dispose };
}

const pieces = (p: ProjectFile) => layersOf(p).filter(isPiece);

describe("a cut keeps its element", () => {
  it("in the same commit; one undo removes the piece, its spot and the element", async () => {
    const t = setup({ panel: false });
    await settle();
    t.cut(250, 150, 330, 190);
    expect(t.past).toHaveLength(1);
    const p = t.store.get();
    const [piece] = pieces(p);
    expect(piece).toBeDefined();
    expect(p.elements).toHaveLength(1);
    const e = p.elements![0] as PhotoElement;
    expect(e.t).toBe("photo");
    expect(e.box).toEqual(piece!.clip.piece!.box);
    expect(e.media).toEqual({ ...PHOTO, width: 400, height: 300, oriented: true });
    t.session.undo();
    expect(pieces(t.store.get())).toHaveLength(0);
    expect(t.store.get().elements).toBeUndefined();
    expect(findLayer(t.store.get(), t.photo)!.clip.holes).toBeUndefined();
    t.dispose();
  });

  it("deleting the piece leaves the element", async () => {
    const t = setup({ panel: false });
    await settle();
    t.cut(250, 150, 330, 190);
    const id = pieces(t.store.get())[0]!.trackId;
    const kept = t.store.get().elements;
    t.session.commit((p) => removeLayer(p, id));
    expect(pieces(t.store.get())).toHaveLength(0);
    expect(t.store.get().elements).toBe(kept);
    t.dispose();
  });

  it("the cut past 100 elements keeps 100 and says so once", async () => {
    const full = Array.from({ length: 100 }, (_, i) => element(`old-${i}`, { box: [i, 2, 7, 5] }));
    const t = setup({ panel: false, elements: full });
    await settle();
    t.cut(250, 150, 330, 190);
    const after = t.store.get().elements!;
    expect(after).toHaveLength(100);
    expect(after[0]!.id).toBe("old-1");
    expect(spy.info).toEqual([ELEMENTS_FULL_NOTICE]);
    t.cut(200, 100, 240, 260);
    expect(t.store.get().elements!).toHaveLength(100);
    expect(t.store.get().elements![0]!.id).toBe("old-2");
    expect(spy.info).toEqual([ELEMENTS_FULL_NOTICE]);
    // undoing the cut brings the oldest back
    t.session.undo();
    t.session.undo();
    expect(t.store.get().elements!.map((e) => e.id)).toEqual(full.map((e) => e.id));
    t.dispose();
  });
});

describe("the shelf at the foot of the right-hand panel", () => {
  it("exists only while Cut out is the tool", async () => {
    const t = setup({ tool: "select" });
    await settle();
    expect(t.shelf()).toBeNull();
    expect(t.footers).toEqual([]);
    t.tools.set({ ...t.tools.get(), tool: "cutout" });
    await settle();
    const s = t.shelf()!;
    expect(s).not.toBeNull();
    expect(s.querySelector(".elem-shelf__empty")).not.toBeNull();
    // a crop makes the panel inert; it does not take the shelf away
    t.ctx.mode.set("crop-layer");
    await settle();
    expect(t.shelf()).toBe(s);
    t.ctx.mode.set("idle");
    t.tools.set({ ...t.tools.get(), tool: "pen" });
    await settle();
    expect(t.shelf()).toBeNull();
    expect(t.footers).toEqual([s, null]);
    t.dispose();
  });

  it("is the panel's last child after a selection rebuild and after the no-selection rebuild", async () => {
    const t = setup({ elements: [element("a")] });
    await settle();
    const s = t.shelf()!;
    expect(t.aside.childNodes.at(-1)).toBe(s);
    t.ctx.selection.set(t.photo);
    await settle();
    expect(t.aside.querySelector(".insp-body")).not.toBeNull();
    expect(t.aside.childNodes.at(-1)).toBe(s);
    expect(t.aside.querySelectorAll(".elem-shelf")).toHaveLength(1);
    t.ctx.selection.set(null);
    await settle();
    expect(t.aside.querySelector(".insp-body")).toBeNull();
    expect(t.aside.childNodes.length).toBeGreaterThan(1);
    expect(t.aside.childNodes.at(-1)).toBe(s);
    t.dispose();
    expect(t.aside.childNodes).toHaveLength(0);
  });

  it("a placement keeps the keyboard focus on the tile", async () => {
    const t = setup({ elements: [element("a")], held: true });
    await settle();
    const place = t.placeOf(t.tiles()[0]!);
    place.focus();
    place.click(0);
    await settle();
    // placed, selected: the panel above was rebuilt for the new layer
    const [piece] = pieces(t.store.get());
    expect(piece).toBeDefined();
    expect(t.ctx.selection.get()).toBe(piece!.trackId);
    expect(t.aside.querySelector(".insp-body")).not.toBeNull();
    expect(doc.activeElement).toBe(place);
    expect(place.isConnected).toBe(true);
    t.dispose();
  });

  it("a press on the shelf lands what the panel above holds first", async () => {
    const t = setup({ elements: [element("a")], held: true });
    await settle();
    const field = t.aside.querySelector(".insp-body button, button")!;
    expect(t.shelf()!.contains(field)).toBe(false);
    field.focus();
    t.placeOf(t.tiles()[0]!).dispatchEvent(new FakeEvent("pointerdown", { bubbles: true, pointerType: "mouse", button: 2 }));
    expect(doc.activeElement).not.toBe(field);
    // a press inside the panel itself leaves it alone
    field.focus();
    field.dispatchEvent(new FakeEvent("pointerdown", { bubbles: true }));
    expect(doc.activeElement).toBe(field);
    t.dispose();
  });
});

describe("placing", () => {
  it("a click places a piece centred in the view, selected, one undo; a second click one step further", async () => {
    const t = setup({ elements: [element("a")], held: true });
    await settle();
    t.placeOf(t.tiles()[0]!).click();
    await settle();
    const [one] = pieces(t.store.get());
    expect(t.ctx.selection.get()).toBe(one!.trackId);
    // the window's centre at the stage's centre: canvas (W/2, H/2), so x = y = 0
    expect(one!.transform.x).toBeCloseTo(0, 9);
    expect(one!.transform.y).toBeCloseTo(0, 9);
    expect(one!.clip.holes).toBeUndefined();
    expect(t.store.get().elements).toHaveLength(1);
    // the file a layer already holds is not read again
    expect(spy.stats).toEqual([]);
    t.placeOf(t.tiles()[0]!).click();
    await settle();
    const two = pieces(t.store.get()).find((l) => l.trackId !== one!.trackId)!;
    // 10 CSS px at zoom 2 device px per canvas px, dpr 1
    expect(two.transform.x).toBeCloseTo(5, 9);
    expect(two.transform.y).toBeCloseTo(5, 9);
    // another edit in between starts again where the first one went
    t.session.commit((p) => removeLayer(p, two.trackId));
    t.placeOf(t.tiles()[0]!).click();
    await settle();
    const three = pieces(t.store.get()).find((l) => l.trackId !== one!.trackId)!;
    expect(three.transform.x).toBeCloseTo(0, 9);
    const depth = t.past.length;
    t.session.undo();
    expect(t.past).toHaveLength(depth - 1);
    expect(pieces(t.store.get()).map((l) => l.trackId)).toEqual([one!.trackId]);
    t.dispose();
  });

  it("a click drops an open polygon first", async () => {
    const t = setup({ elements: [element("a")], held: true });
    await settle();
    t.tools.set({ ...t.tools.get(), cutShape: "polygon" });
    await settle();
    const surface = t.stage.querySelector(".imged-cut")!;
    for (const [x, y] of [
      [200, 100],
      [300, 120],
    ]) {
      surface.dispatchEvent(new FakeEvent("pointerdown", { ...client(x!, y!), button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", timeStamp: x! * 10 }));
      surface.dispatchEvent(new FakeEvent("pointerup", { ...client(x!, y!), button: 0, buttons: 0, pointerId: 1, pointerType: "mouse", timeStamp: x! * 10 + 1 }));
    }
    expect(t.tool.busy()).toBe(true);
    t.placeOf(t.tiles()[0]!).click();
    await settle();
    expect(t.tool.busy()).toBe(false);
    expect(pieces(t.store.get())).toHaveLength(1);
    t.dispose();
  });

  it("a drag takes Escape from the editor while the ghost is up", async () => {
    const t = setup({ elements: [element("a")], held: true });
    await settle();
    const place = t.placeOf(t.tiles()[0]!);
    place.dispatchEvent(new FakeEvent("pointerdown", { pointerType: "mouse", button: 0, clientX: 5, clientY: 5 }));
    expect(t.tool.busy()).toBe(false);
    win.dispatchEvent(new FakeEvent("pointermove", { clientX: 30, clientY: 5 }));
    expect(doc.querySelector(".media-drag-ghost")).not.toBeNull();
    expect(t.tool.busy()).toBe(true);
    key(win, "Escape");
    expect(doc.querySelector(".media-drag-ghost")).toBeNull();
    expect(t.tool.busy()).toBe(false);
    t.dispose();
  });
});

describe("a photo that is not as it was cut", () => {
  it("a missing photo makes its tile blocked after the check fails, and a click refuses", async () => {
    const t = setup({ elements: [element("a")] });
    spy.stat = () => null;
    await settle();
    const tile = t.tiles()[0]!;
    expect(t.placeOf(tile).getAttribute("aria-disabled")).toBeNull();
    FakeObserver.all.at(-1)!.report([tile]);
    await settle();
    expect(spy.stats).toEqual([PHOTO.path]);
    expect(spy.fetches).toEqual([]);
    expect(t.placeOf(tile).getAttribute("aria-disabled")).toBe("true");
    expect(t.placeOf(tile).title).toBe(PHOTO_ELEMENT_BLOCKED);
    const before = t.store.get();
    t.placeOf(tile).click();
    await settle();
    expect(spy.refuse).toEqual([PHOTO_ELEMENT_REFUSED]);
    expect(t.store.get()).toBe(before);
    // the click looked at the file again (it may have come back)
    expect(spy.stats).toEqual([PHOTO.path, PHOTO.path]);
    t.dispose();
  });

  it("a photo whose size or mtime changed is refused like a missing one", async () => {
    for (const changed of [
      { size: PHOTO.size + 1, mtimeMs: PHOTO.mtimeMs },
      { size: PHOTO.size, mtimeMs: PHOTO.mtimeMs + 5 },
    ]) {
      spy.refuse = [];
      const t = setup({ elements: [element("a")] });
      spy.stat = () => changed;
      await settle();
      const before = t.store.get();
      t.placeOf(t.tiles()[0]!).click();
      await settle();
      expect(spy.refuse).toEqual([PHOTO_ELEMENT_REFUSED]);
      expect(t.store.get()).toBe(before);
      expect(t.placeOf(t.tiles()[0]!).getAttribute("aria-disabled")).toBe("true");
      t.dispose();
    }
    // the same file, its mtime read back within a millisecond: placed
    const t = setup({ elements: [element("a")] });
    spy.stat = () => ({ size: PHOTO.size, mtimeMs: PHOTO.mtimeMs + 0.4 });
    await settle();
    t.placeOf(t.tiles()[0]!).click();
    await settle();
    expect(pieces(t.store.get())).toHaveLength(1);
    expect(spy.fetches).toEqual([PHOTO.path]);
    t.dispose();
  });

  it("an element removed while its photo is being read places nothing and says nothing", async () => {
    const t = setup({ elements: [element("a")] });
    spy.stat = () => ({ size: PHOTO.size, mtimeMs: PHOTO.mtimeMs });
    await settle();
    const before = t.past.length;
    t.placeOf(t.tiles()[0]!).click();
    // removed before the read finishes: its photo is let go of meanwhile
    t.session.commit((p) => ({ ...p, elements: undefined }));
    await settle();
    expect(spy.refuse).toEqual([]);
    expect(pieces(t.store.get())).toHaveLength(0);
    expect(t.past).toHaveLength(before + 1);
    t.dispose();
  });

  it("Remove element and Clear all are one undo step each", async () => {
    const t = setup({ elements: [element("a"), element("b", { box: [5, 6, 70, 80] })] });
    await settle();
    // newest first: "b" is the first tile
    t.tiles()[0]!.querySelector(".elem-shelf__remove")!.click();
    expect(t.store.get().elements!.map((e) => e.id)).toEqual(["a"]);
    await settle();
    expect(t.tiles()).toHaveLength(1);
    t.session.undo();
    expect(t.store.get().elements!.map((e) => e.id)).toEqual(["a", "b"]);
    await settle();
    t.aside.querySelector(".elem-shelf__clear")!.click();
    expect(t.store.get().elements).toBeUndefined();
    await settle();
    expect(t.shelf()!.querySelector(".elem-shelf__empty")).not.toBeNull();
    t.session.undo();
    expect(t.store.get().elements!.map((e) => e.id)).toEqual(["a", "b"]);
    t.dispose();
  });
});
