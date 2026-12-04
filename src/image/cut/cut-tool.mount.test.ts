// The Cut out tool on the image stage (cut-tool.ts mountCutTool) over the PDF
// editor's small fake DOM: when its surface exists, how a press is routed
// (cut, grab a piece, nothing), what a landed cut commits, and what is held
// and let go. The view maps client px to canvas px with an offset and a zoom
// that are not 1, so a skipped mapping shows.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../core/store";
import type { ProjectFile } from "../../core/types";
import { createBlankImageProject } from "../../core/image-project";
import { FakeElement, FakeEvent, installFakeDom, key, type FakeDocument } from "../../pdf/editor/fake-dom.test-util";
import { addPhotoLayer, findLayer, isPiece, layersOf } from "../layers";
import { createToolStore } from "../tool-state";

const slot = vi.hoisted(() => ({
  drawer: null as object | null,
  pending: null as { resolve(): void; reject(e: unknown): void } | null,
  loads: 0,
}));
vi.mock("../render/cut-slot", () => ({
  cutDrawer: () => slot.drawer,
  loadCutDraw: () => {
    slot.loads++;
    if (slot.drawer) return Promise.resolve(slot.drawer);
    return new Promise((resolve, reject) => {
      slot.pending = {
        resolve: () => {
          slot.drawer = {};
          resolve(slot.drawer);
        },
        reject,
      };
    });
  },
}));
const toasts = vi.hoisted(() => ({ refuse: [] as string[], error: [] as string[] }));
vi.mock("../../ui/toast", () => ({
  toast: {
    refuse: (m: string) => toasts.refuse.push(m),
    error: (m: string) => toasts.error.push(m),
    info: () => {},
  },
}));

const { mountCutTool, CUT_NO_PHOTO, CUT_PIECE_AGAIN, CUT_PHOTO_GONE } = await import("./cut-tool");

const W = 641;
const H = 361;
/** client = canvas × 2 + (100, 50): zoom 2 device px per canvas px at dpr 1 */
const ZOOM = 2;
const OX = 100;
const OY = 50;
const client = (x: number, y: number): { clientX: number; clientY: number } => ({ clientX: OX + x * ZOOM, clientY: OY + y * ZOOM });

let doc: FakeDocument;
let frames: (() => void)[];

beforeEach(() => {
  ({ doc } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  (doc as unknown as { createElementNS(ns: string, t: string): FakeElement }).createElementNS = (_ns, t) => new FakeElement(t);
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (fn: () => void) => {
    frames.push(fn);
    return frames.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  slot.drawer = {};
  slot.pending = null;
  slot.loads = 0;
  toasts.refuse.length = 0;
  toasts.error.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const flushFrames = (): void => {
  for (const f of frames.splice(0)) f();
};
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** a 400 × 300 photo shown at 1:1, centred on the canvas */
function photoProject(): { p: ProjectFile; photo: string } {
  const base = createBlankImageProject("Img", W, H, "#ffffff");
  const a = addPhotoLayer(base, {
    path: "C:\\pics\\Harbour.jpg",
    size: 9876,
    mtimeMs: 11,
    kind: "image",
    duration: 0,
    width: 400,
    height: 300,
    hasAudio: false,
    oriented: true,
  });
  return { p: a.project, photo: a.trackId };
}

function setup(opts: { tool?: "cutout" | "select"; hit?: (x: number, y: number) => string | null; status?: string } = {}) {
  const { p, photo } = photoProject();
  const store = new Store<ProjectFile>(p);
  let commits = 0;
  const session = {
    store,
    get project() {
      return store.get();
    },
    commit(m: (p: ProjectFile) => ProjectFile) {
      const next = m(store.get());
      if (next === store.get()) return;
      commits++;
      store.set(next);
    },
  };
  const holds = { taken: 0, released: 0 };
  const stage = doc.createElement("div");
  doc.body.appendChild(stage);
  const chrome = doc.createElement("div");
  chrome.className = "stage-overlay imged-select";
  stage.appendChild(chrome);
  const tools = createToolStore(W, H);
  if (opts.tool !== "select") tools.set({ ...tools.get(), tool: "cutout" });
  const viewStore = new Store({ zoom: ZOOM, panX: 0, panY: 0, dpr: 1, stageW: 1600, stageH: 900 });
  const view = {
    store: viewStore,
    panning: false,
    canvasToClient: (x: number, y: number) => ({ x: OX + x * ZOOM, y: OY + y * ZOOM }),
    clientToCanvas: (x: number, y: number) => ({ x: (x - OX) / ZOOM, y: (y - OY) / ZOOM }),
  };
  const ctx = {
    session,
    tools,
    view,
    selection: new Store<string | null>(null),
    mode: new Store<"idle" | "crop-image" | "crop-layer">("idle"),
    res: { status: () => ({ state: opts.status ?? "ready" }) },
    stage,
    requestRender: vi.fn(),
    setLive: () => {},
    holdAutosave: () => {
      holds.taken++;
      return () => {
        holds.released++;
      };
    },
    registerOverlay: () => () => {},
  };
  const grabs: string[] = [];
  const select = {
    chrome,
    grab: (_e: PointerEvent, id: string) => grabs.push(id),
    hitTest: (x: number, y: number) => (opts.hit ? opts.hit(x, y) : null),
  };
  const tool = mountCutTool(ctx as never, { select: select as never });
  const surface = (): FakeElement | null => stage.querySelector(".imged-cut");
  let ts = 0;
  const ptr = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): FakeEvent =>
    new FakeEvent(type, {
      ...client(x, y),
      button: 0,
      buttons: type === "pointerup" ? 0 : 1,
      pointerId: 1,
      pointerType: "mouse",
      shiftKey: false,
      timeStamp: (ts += 1000),
      ...extra,
    });
  const fire = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): FakeEvent => {
    const e = ptr(type, x, y, extra);
    surface()!.dispatchEvent(e);
    return e;
  };
  /** a drag from (x0, y0) to (x1, y1), canvas px */
  const drag = (x0: number, y0: number, x1: number, y1: number): void => {
    fire("pointerdown", x0, y0);
    fire("pointermove", x1, y1);
    fire("pointerup", x1, y1);
  };
  return { ctx, tools, stage, chrome, store, photo, tool, surface, fire, drag, holds, grabs, commits: () => commits, session };
}

describe("mountCutTool", () => {
  it("has a surface only while Cut out is the tool and the stage is in no mode, right under the chrome", async () => {
    const t = setup({ tool: "select" });
    expect(t.surface()).toBeNull();
    t.tools.set({ ...t.tools.get(), tool: "cutout" });
    await settle();
    const s = t.surface()!;
    expect(s).not.toBeNull();
    expect(t.stage.childNodes.indexOf(s)).toBe(t.stage.childNodes.indexOf(t.chrome) - 1);
    expect(s.listenerCount("pointerdown")).toBe(1);
    t.ctx.mode.set("crop-layer");
    await settle();
    expect(t.surface()).toBeNull();
    t.ctx.mode.set("idle");
    await settle();
    expect(t.surface()).not.toBeNull();
    t.tool.dispose();
    expect(t.surface()).toBeNull();
    // nothing of a draft is listening at rest
    expect((globalThis as unknown as { window: { listenerCount(t: string): number } }).window.listenerCount("keydown")).toBe(0);
  });

  it("a press holds autosave; the cut lands in one commit, the piece selected, the hold let go", () => {
    const t = setup();
    t.fire("pointerdown", 300, 150);
    expect(t.holds).toEqual({ taken: 1, released: 0 });
    expect(t.surface()!.captured.has(1)).toBe(true);
    expect(t.tool.busy()).toBe(true);
    t.fire("pointermove", 340, 180);
    flushFrames();
    // the outline is drawn while dragging, placed by the view (zoom 2, offset)
    const g = t.surface()!.querySelector(".imged-cut__g")!;
    expect(g.getAttribute("transform")).toBe(`matrix(2 0 0 2 ${OX - 10} ${OY - 20})`);
    expect(t.surface()!.querySelector(".imged-cut__path")!.getAttribute("d")).toBeTruthy();
    t.fire("pointerup", 340, 180);
    expect(t.commits()).toBe(1);
    expect(t.holds).toEqual({ taken: 1, released: 1 });
    expect(t.tool.busy()).toBe(false);
    const ls = layersOf(t.session.project);
    expect(ls.map((l) => l.name)).toEqual(["Cut-out 1", "Harbour"]);
    expect(t.ctx.selection.get()).toBe(ls[0]!.trackId);
    expect(isPiece(ls[0]!)).toBe(true);
    // the cut is in canvas px: 40 × 30 at 1:1 on the photo
    const [, , bw, bh] = ls[0]!.clip.piece!.box;
    expect([bw, bh]).toEqual([40, 30]);
    // the preview is gone, the tool is still Cut out
    expect(t.surface()!.querySelector(".imged-cut__svg")).toBeNull();
    expect(t.tools.get().tool).toBe("cutout");
    t.tool.dispose();
  });

  it("a lost pointer capture (or a pointercancel) cuts nothing and lets go of the hold", () => {
    for (const lost of ["lostpointercapture", "pointercancel"]) {
      const t = setup();
      t.fire("pointerdown", 300, 150);
      t.fire("pointermove", 340, 180);
      flushFrames();
      t.fire(lost, 340, 180);
      expect(t.commits(), lost).toBe(0);
      expect(t.holds, lost).toEqual({ taken: 1, released: 1 });
      expect(t.tool.busy(), lost).toBe(false);
      expect(t.surface()!.querySelector(".imged-cut__svg"), lost).toBeNull();
      // the release that follows does nothing
      t.fire("pointerup", 340, 180);
      expect(t.commits(), lost).toBe(0);
      t.tool.dispose();
    }
  });

  it("a press before the drawing code has loaded starts nothing; once it has, a repaint is asked for", async () => {
    slot.drawer = null;
    const t = setup();
    expect(slot.loads).toBe(1);
    t.fire("pointerdown", 300, 150);
    expect(t.holds.taken).toBe(0);
    expect(t.tool.busy()).toBe(false);
    t.fire("pointerup", 340, 180);
    expect(t.commits()).toBe(0);
    slot.pending!.resolve();
    await settle();
    expect(t.ctx.requestRender).toHaveBeenCalledTimes(1);
    t.drag(300, 150, 340, 180);
    expect(t.commits()).toBe(1);
    t.tool.dispose();
  });

  it("a failed load says so and puts the tool back to Select; the next pick tries again", async () => {
    slot.drawer = null;
    const t = setup();
    slot.pending!.reject(new Error("chunk gone"));
    await settle();
    expect(toasts.error).toEqual(["Cut out can't be used right now."]);
    expect(t.tools.get().tool).toBe("select");
    t.tools.set({ ...t.tools.get(), tool: "cutout" });
    await settle();
    expect(slot.loads).toBe(2);
    t.tool.dispose();
  });

  it("a press on a piece grabs it; the empty corner of a round piece (the photo under it) cuts", () => {
    let pieceId = "";
    let hit: string | null = null;
    const t = setup({ hit: () => hit });
    // make a round piece first
    t.tools.set({ ...t.tools.get(), cutShape: "ellipse" });
    t.drag(300, 150, 360, 200);
    pieceId = t.ctx.selection.get()!;
    expect(isPiece(findLayer(t.session.project, pieceId)!)).toBe(true);
    // the Select tool's hit test says the piece: it is grabbed, nothing is cut
    hit = pieceId;
    const e = t.fire("pointerdown", 330, 175);
    expect(t.grabs).toEqual([pieceId]);
    expect(e.defaultPrevented).toBe(true);
    expect(t.holds.taken).toBe(1); // only the first cut's
    expect(t.tool.busy()).toBe(false);
    t.fire("pointerup", 330, 175);
    // in the box's corner the outline-aware hit test finds the photo: a cut
    hit = t.photo;
    t.drag(301, 151, 320, 165);
    expect(t.grabs).toHaveLength(1);
    expect(t.commits()).toBe(2);
    t.tool.dispose();
  });

  it("an open polygon puts the drafting class on the stage, takes every press, and Escape drops it", () => {
    let hit: string | null = null;
    const t = setup({ hit: () => hit });
    // a piece to place corners over
    t.drag(320, 130, 340, 150);
    const pieceId = t.ctx.selection.get()!;
    expect(t.commits()).toBe(1);
    t.tools.set({ ...t.tools.get(), cutShape: "polygon" });
    const corner = (x: number, y: number): void => {
      t.fire("pointerdown", x, y);
      t.fire("pointerup", x, y);
    };
    corner(250, 120);
    flushFrames();
    expect(t.stage.classList.contains("imged-cut-drafting")).toBe(true);
    expect(t.tool.busy()).toBe(true);
    // a corner over the piece (the hit test says so) is a corner, not a grab
    hit = pieceId;
    corner(330, 125);
    corner(320, 190);
    expect(t.grabs).toEqual([]);
    flushFrames();
    expect(t.surface()!.querySelector(".imged-cut__first")).not.toBeNull();
    const k = key(doc.body, "Escape");
    expect(k.defaultPrevented).toBe(true);
    expect(t.stage.classList.contains("imged-cut-drafting")).toBe(false);
    expect(t.tool.busy()).toBe(false);
    expect(t.commits()).toBe(1);
    expect(t.surface()!.querySelector(".imged-cut__svg")).toBeNull();
    // every press held and let go (the first cut's, then three corners)
    expect(t.holds.taken).toBe(4);
    expect(t.holds.released).toBe(4);
    t.tool.dispose();
  });

  it("a touch right after a pen is the palm: nothing starts", () => {
    const t = setup();
    t.fire("pointermove", 200, 100, { pointerType: "pen", pointerId: 7, buttons: 0 });
    t.fire("pointerdown", 300, 150, { pointerType: "touch", pointerId: 9 });
    expect(t.holds.taken).toBe(0);
    expect(t.tool.busy()).toBe(false);
    // the pen itself cuts
    t.fire("pointerdown", 300, 150, { pointerType: "pen", pointerId: 7 });
    t.fire("pointermove", 340, 180, { pointerType: "pen", pointerId: 7 });
    t.fire("pointerup", 340, 180, { pointerType: "pen", pointerId: 7 });
    expect(t.commits()).toBe(1);
    t.tool.dispose();
  });

  it("refusals: no photo there, only a piece there, a photo whose file can't be opened", () => {
    const t = setup();
    t.drag(2, 2, 20, 20);
    expect(toasts.refuse).toEqual([CUT_NO_PHOTO]);
    expect(t.tools.get().tool).toBe("cutout");
    t.drag(300, 150, 340, 180);
    expect(t.commits()).toBe(1);
    // the photo hidden: only the piece is left there
    const photo = t.photo;
    t.session.commit((p) => ({
      ...p,
      timeline: { ...p.timeline, tracks: p.timeline.tracks.map((tr) => (tr.id === photo ? { ...tr, hidden: true } : tr)) },
    }));
    t.drag(305, 155, 320, 170);
    expect(toasts.refuse).toEqual([CUT_NO_PHOTO, CUT_PIECE_AGAIN]);
    t.tool.dispose();
    const u = setup({ status: "failed" });
    u.drag(300, 150, 340, 180);
    expect(toasts.refuse).toEqual([CUT_NO_PHOTO, CUT_PIECE_AGAIN, CUT_PHOTO_GONE]);
    expect(u.commits()).toBe(0);
    u.tool.dispose();
  });

  it("a tool or shape change drops a cut being drawn", async () => {
    const t = setup();
    t.fire("pointerdown", 300, 150);
    t.fire("pointermove", 340, 180);
    t.tools.set({ ...t.tools.get(), cutShape: "lasso" });
    await settle();
    expect(t.tool.busy()).toBe(false);
    expect(t.holds.released).toBe(1);
    t.fire("pointerup", 340, 180);
    expect(t.commits()).toBe(0);
    t.tool.dispose();
  });
});
