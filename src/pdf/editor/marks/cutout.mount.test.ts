// The Cut out tool (0.9.6) mounted with the real tool row, controller and
// mark layer against the fake DOM; pdf.js and canvases are faked through
// setCutIo (the page's own colour around a cut samples as #f0f0f0). Since
// 0.9.7 every cut (the rectangle too) goes through the shared gesture, which
// the controller loads when Cut out is picked: the modules are imported here
// first so those loads resolve inside settle().

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot, PdfCutFill, PdfCutout, ProjectFile } from "../../../core/types";
import { DEFAULT_SETTINGS } from "../../../core/types";
import { pageAnnots } from "../../model";
import { FakeElement, makeKit, project, showPages, type Kit } from "./testkit.test-util";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("../../../ui/toast", () => ({
  toast: {
    error: (m: string) => toasts.push(`error:${m}`),
    refuse: (m: string) => toasts.push(`refuse:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
  },
}));
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const { settingsStore } = await import("../../../core/session");
const { toolsPart } = await import("../tools");
const { setCutIo } = await import("./cut-render");
const { CUT_NOT_A_PDF_PAGE, CUT_SOURCE_GONE, cutMarks, makePiece } = await import("./cutout");
const { CUT_MIN_CSS, decodeOutline } = await import("../../../core/cut-outline");
await import("../../../image/ink/cut-gesture");
const { setOutlineKit } = await import("./geom");

/** A pdf.js stand-in: renders resolve at once; a canvas read back is flat #f0f0f0. */
function fakeIo() {
  const io = {
    renders: 0,
    samples: 0,
    /** set, every render waits for it (a slow page) */
    gate: null as Promise<void> | null,
    /** on, every render waits to be let through one by one, in `held` */
    hold: false,
    held: [] as (() => void)[],
    /** the canvases the piece was drawn into (not the fill samples) */
    drawn: [] as FakeElement[],
    page: async () => ({
      getViewport: (o: { scale: number }) => ({ width: 612 * o.scale, height: 792 * o.scale }),
      render: (opts: Record<string, any>) => {
        io.renders++;
        if (opts.background === "#ffffff") io.samples++;
        else io.drawn.push(opts.canvas);
        if (io.hold) return { promise: new Promise<void>((r) => io.held.push(r)), cancel() {} };
        return { promise: io.gate ?? Promise.resolve(), cancel() {} };
      },
      cleanup() {},
    }),
    disabled: async () => 0,
    dpr: () => 1,
    canvas: () => {
      const c = new FakeElement("canvas");
      (c as any).getContext = () => ({
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4);
          for (let i = 0; i < data.length; i += 4) {
            data[i] = 0xf0;
            data[i + 1] = 0xf0;
            data[i + 2] = 0xf0;
            data[i + 3] = 255;
          }
          return { data };
        },
      });
      return c as unknown as HTMLCanvasElement;
    },
  };
  return io;
}

let kit: Kit;
let part: { dispose(): void } | null = null;
let io: ReturnType<typeof fakeIo>;

async function mount(p: ProjectFile = project()): Promise<void> {
  kit = makeKit(p);
  part = toolsPart(kit.ctx, kit.hosts);
  await kit.flush();
}
/** let the lazy renderer chunk, the fill sample and the prime settle */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  await kit.flush();
}
const marks = (key = "P1"): readonly PdfAnnot[] => pageAnnots(kit.session.project, key);
/** Pick a tool; Cut out is ready (its code loaded) once the crosshair shows. */
const setTool = async (tool: Parameters<Kit["ctx"]["tools"]["set"]>[0]["tool"]): Promise<void> => {
  kit.ctx.tools.update((s) => ({ ...s, tool }));
  await settle();
  if (tool === "cutout") expect(kit.view.el.classList.contains("pdfmk-cur-cross")).toBe(true);
};
function drag(points: [number, number][]): void {
  const [first, ...rest] = points;
  kit.pointer("pointerdown", first![0], first![1]);
  for (const [x, y] of rest.slice(0, -1)) kit.pointer("pointermove", x, y);
  const last = rest[rest.length - 1] ?? first!;
  kit.pointer("pointerup", last[0], last[1]);
}
const piece = (extra: Partial<PdfCutout> = {}): PdfCutout => ({ id: "c", t: "cutout", x: 100, y: 100, w: 200, h: 60, src: "src", page: 0, cut: [100, 100, 200, 60], ...extra });
const fill = (extra: Partial<PdfCutFill> = {}): PdfCutFill => ({ id: "f", t: "cutfill", x: 100, y: 100, w: 200, h: 60, of: "c", c: "#ffffff", ...extra });

beforeEach(() => {
  toasts.length = 0;
  settingsStore.set({ ...DEFAULT_SETTINGS, pdfSignatures: [] });
  io = fakeIo();
  setCutIo(io as any);
});
afterEach(() => {
  part?.dispose();
  part = null;
  setCutIo(null);
  setOutlineKit(null);
  vi.unstubAllGlobals();
});

describe("the pure rules", () => {
  it("cutMarks puts the piece over its own region, unturned, and the fill on the same box", () => {
    const m = cutMarks([10, 20, 30, 40], "S", 2, null, { piece: "p", fill: "q" });
    expect(m.piece).toEqual({ id: "p", t: "cutout", x: 10, y: 20, w: 30, h: 40, src: "S", page: 2, cut: [10, 20, 30, 40] });
    expect(m.fill).toEqual({ id: "q", t: "cutfill", x: 10, y: 20, w: 30, h: 40, of: "p", c: "#ffffff" });
    expect(cutMarks([10, 20, 30, 40], "S", 2, "#f0f0f0", { piece: "p", fill: "q" }).fill.c).toBe("#f0f0f0");
    // a rectangle carries no shape key at all (a 0.9.6 file stays byte for byte)
    expect("shape" in m.piece || "shape" in m.fill).toBe(false);
  });
  it("cutMarks with a shape gives the piece and the fill the same outline object", () => {
    const shape = { k: "polygon" as const, p: "AAAAAP//AAD//wAA" };
    const m = cutMarks([10, 20, 30, 40], "S", 2, "#123456", { piece: "p", fill: "q" }, shape);
    expect(m.piece).toEqual({ id: "p", t: "cutout", x: 10, y: 20, w: 30, h: 40, src: "S", page: 2, cut: [10, 20, 30, 40], shape });
    expect(m.fill).toEqual({ id: "q", t: "cutfill", x: 10, y: 20, w: 30, h: 40, of: "p", c: "#123456", shape });
    expect(m.piece.shape).toBe(shape);
    expect(m.fill.shape).toBe(shape);
    // the piece's cut is its own copy, not the region array
    const region: [number, number, number, number] = [1, 2, 3, 4];
    expect(cutMarks(region, "S", 0, null, { piece: "p", fill: "q" }).piece.cut).not.toBe(region);
  });
  it("makePiece draws a part of a source page into a box, with a turn and an outline when given", () => {
    const shape = { k: "ellipse" as const };
    expect(makePiece("e", { src: "S", page: 3, cut: [5, 6, 70, 30], shape }, [200, 300, 30, 70], 90)).toEqual({
      id: "e", t: "cutout", x: 200, y: 300, w: 30, h: 70, src: "S", page: 3, cut: [5, 6, 70, 30], r: 90, shape,
    });
    const plain = makePiece("e", { src: "S", page: 3, cut: [5, 6, 70, 30] }, [200, 300, 70, 30], 0);
    expect(plain).toEqual({ id: "e", t: "cutout", x: 200, y: 300, w: 70, h: 30, src: "S", page: 3, cut: [5, 6, 70, 30] });
    expect("r" in plain || "shape" in plain).toBe(false);
  });
});

describe("cutting", () => {
  it("a drag lifts the area out: ONE step, a fill of the page's colour, the piece selected, the tool still Cut out", async () => {
    await mount();
    await setTool("cutout");
    const before = kit.session.project;
    drag([
      [100, 100],
      [200, 130],
      [300, 160],
    ]);
    // the dashed box stays up while the cut settles
    const live = (kit.view.overlay("P1") as unknown as FakeElement).querySelector(".pdfmk-marquee");
    expect(live).not.toBeNull();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]).toBe(before);
    const list = marks();
    expect(list.map((a) => a.t)).toEqual(["cutfill", "cutout"]);
    const [f, c] = list as [PdfCutFill, PdfCutout];
    expect(f).toMatchObject({ x: 100, y: 100, w: 200, h: 60, of: c.id, c: "#f0f0f0" });
    expect(c).toMatchObject({ x: 100, y: 100, w: 200, h: 60, src: "src", page: 0, cut: [100, 100, 200, 60] });
    expect("r" in c).toBe(false);
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: c.id }]);
    expect(kit.ctx.tools.get().tool).toBe("cutout");
    // the colour was sampled from the page, and the piece drawn before it landed
    expect(io.samples).toBe(1);
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelector(".pdfmk-marquee")).toBeNull();
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelector(`[data-id="${c.id}"] canvas`)).not.toBeNull();
    expect(toasts).toEqual([]);
  });

  it("a drag smaller than CUT_MIN_CSS on a side cuts nothing", async () => {
    await mount();
    await setTool("cutout");
    kit.view.setZoom(2);
    // 3 screen px tall at zoom 2
    drag([
      [200, 200],
      [400, 200 + CUT_MIN_CSS - 1],
    ]);
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(marks()).toEqual([]);
  });

  it("a drag from inside the page to beyond its edge cuts up to the edge", async () => {
    await mount();
    await setTool("cutout");
    drag([
      [500, 100],
      [700, 150],
    ]);
    await settle();
    expect(marks().find((a) => a.t === "cutout")).toMatchObject({ x: 500, y: 100, w: 112, h: 50, cut: [500, 100, 112, 50] });
  });

  it("on a blank page: a toast and no gesture", async () => {
    const p = project();
    const blank = { ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.map((pg) => (pg.id === "P1" ? { ...pg, src: null, w: 612, h: 792 } : pg)) } };
    await mount(blank);
    await setTool("cutout");
    kit.pointer("pointerdown", 100, 100);
    expect(toasts).toEqual([`refuse:${CUT_NOT_A_PDF_PAGE}`]);
    expect(kit.view.el.listenerCount("pointerup")).toBe(0);
    kit.pointer("pointerup", 300, 300);
    await settle();
    expect(kit.session.steps).toBe(0);
  });

  it("with the page's PDF not open: a toast and no gesture", async () => {
    await mount();
    (kit.ctx.docs as Map<string, unknown>).delete("src");
    await setTool("cutout");
    kit.pointer("pointerdown", 100, 100);
    expect(toasts).toEqual([`refuse:${CUT_SOURCE_GONE}`]);
    expect(kit.view.el.listenerCount("pointerup")).toBe(0);
  });

  it("a press on a piece with Cut out moves it (one step, its fill where it was) instead of cutting", async () => {
    await mount(project({ P1: [fill(), piece()] }));
    await setTool("cutout");
    drag([
      [200, 130],
      [200, 160],
      [200, 180],
    ]);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(marks()).toHaveLength(2);
    expect(marks().find((a) => a.t === "cutout")).toMatchObject({ x: 100, y: 150, w: 200, h: 60, cut: [100, 100, 200, 60] });
    expect(marks().find((a) => a.t === "cutfill")).toEqual(fill());
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: "c" }]);
    expect(io.samples).toBe(0);
  });

  it("undo gives the page back as it was; Delete removes the piece and its fill", async () => {
    await mount();
    await setTool("cutout");
    const before = kit.session.project;
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(kit.session.history).toEqual([before]);
    expect(kit.session.history[0]).toBe(before);
    // Delete with the piece selected (what the cut leaves selected)
    kit.action("delete");
    expect(marks()).toEqual([]);
    expect(kit.session.steps).toBe(2);
  });

  it("a corner handle keeps the piece's proportions; a side handle squishes it (each one step, the fill unchanged)", async () => {
    await mount(project({ P1: [fill(), piece()] }));
    await setTool("cutout");
    kit.ctx.selection.set([{ key: "P1", id: "c" }]);
    await kit.flush();
    // the bottom-right corner (300, 160) pulled 100 right and 10 down
    drag([
      [300, 160],
      [350, 165],
      [400, 170],
    ]);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(1);
    const c1 = marks().find((a) => a.t === "cutout") as PdfCutout;
    expect(c1.w / c1.h).toBeCloseTo(200 / 60, 6);
    expect(c1.cut).toEqual([100, 100, 200, 60]);
    // the right side's middle handle pulled 100 right: wider, same height
    const right = c1.x + c1.w;
    const mid = c1.y + c1.h / 2;
    drag([
      [right, mid],
      [right + 50, mid],
      [right + 100, mid],
    ]);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(2);
    const c2 = marks().find((a) => a.t === "cutout") as PdfCutout;
    expect(c2.w).toBeCloseTo(c1.w + 100, 6);
    expect(c2.h).toBeCloseTo(c1.h, 6);
    expect(marks().find((a) => a.t === "cutfill")).toEqual(fill());
    expect(io.samples).toBe(0);
  });

  it("a cut whose editor closes, or whose page leaves annotate mode, before it settles lands nothing and says nothing", async () => {
    await mount();
    await setTool("cutout");
    drag([
      [100, 100],
      [300, 160],
    ]);
    part!.dispose();
    part = null;
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(marks()).toEqual([]);
    expect(toasts).toEqual([]);

    await mount();
    await setTool("cutout");
    drag([
      [100, 100],
      [300, 160],
    ]);
    kit.ctx.mode.set("forms");
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(marks()).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it("an undo or another edit made while the cut renders drops the cut: the redo step stays, nothing lands", async () => {
    const earlier = piece({ id: "e", x: 400, y: 600, cut: [400, 600, 200, 60] });
    await mount();
    await setTool("cutout");
    const start = kit.session.project;
    // an earlier edit, then a cut on a slow page, then Undo before it lands
    kit.session.commit((p) => ({ ...p, pdf: { ...p.pdf!, annots: { ...p.pdf!.annots, P1: [earlier] } } }));
    const edited = kit.session.project;
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(marks().map((a) => a.id)).toEqual(["e"]);
    kit.session.replace(kit.session.history.pop()!);
    expect(kit.session.project).toBe(start);
    open();
    await settle();
    expect(kit.session.project).toBe(start);
    expect(kit.session.steps).toBe(1);
    expect(marks()).toEqual([]);
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelector(".pdfmk-marquee")).toBeNull();
    // the undone edit can still come back: it was not buried under the cut
    kit.session.replace(edited);
    expect(marks().map((a) => a.id)).toEqual(["e"]);
    expect(toasts).toEqual([]);
  });

  it("an autosave's restamp while the cut renders does not drop it", async () => {
    await mount();
    await setTool("cutout");
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    kit.session.replace({ ...kit.session.project, modifiedAt: "2026-11-27T00:00:00.000Z" } as ProjectFile, { edit: false });
    open();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(marks().map((a) => a.t)).toEqual(["cutfill", "cutout"]);
  });

  /** Let a held cut through: its fill sample (render `i` of `held`), then the
   *  piece's own render that follows it. */
  async function landHeld(i: number): Promise<void> {
    const n = io.held.length;
    io.held[i]!();
    await settle();
    expect(io.held.length).toBe(n + 1);
    io.held[n]!();
    await settle();
  }
  /** a cut on a slow page; returns the index of its held fill sample */
  async function heldCut(from: [number, number], to: [number, number]): Promise<number> {
    const n = io.held.length;
    drag([from, to]);
    await settle();
    expect(io.held.length).toBe(n + 1);
    return n;
  }

  it("two cuts let go before either lands both land, as two steps, whichever renders first", async () => {
    await mount();
    await setTool("cutout");
    const start = kit.session.project;
    io.hold = true;
    const a = await heldCut([100, 100], [300, 160]);
    const b = await heldCut([350, 400], [450, 470]);
    // the second one's page answers first
    await landHeld(b);
    await landHeld(a);
    const list = marks();
    expect(list.filter((m) => m.t === "cutout").map((m) => (m as PdfCutout).cut)).toEqual([
      [350, 400, 100, 70],
      [100, 100, 200, 60],
    ]);
    expect(list.filter((m) => m.t === "cutfill")).toHaveLength(2);
    expect(kit.session.steps).toBe(2);
    kit.session.replace(kit.session.history.pop()!);
    expect(marks().filter((m) => m.t === "cutout").map((m) => (m as PdfCutout).cut)).toEqual([[350, 400, 100, 70]]);
    kit.session.replace(kit.session.history.pop()!);
    expect(kit.session.project).toBe(start);
    expect(toasts).toEqual([]);
  });

  it("three cuts let go on the same project all land", async () => {
    await mount();
    await setTool("cutout");
    io.hold = true;
    const a = await heldCut([100, 100], [300, 160]);
    const b = await heldCut([350, 400], [450, 470]);
    const c = await heldCut([50, 600], [150, 700]);
    await landHeld(a);
    await landHeld(c);
    await landHeld(b);
    expect(marks().filter((m) => m.t === "cutout")).toHaveLength(3);
    expect(marks().filter((m) => m.t === "cutfill")).toHaveLength(3);
    expect(kit.session.steps).toBe(3);
  });

  it("an undo after the first of two cuts lands still drops the second", async () => {
    await mount();
    await setTool("cutout");
    const start = kit.session.project;
    io.hold = true;
    const a = await heldCut([100, 100], [300, 160]);
    const b = await heldCut([350, 400], [450, 470]);
    await landHeld(a);
    const landed = kit.session.project;
    kit.session.replace(kit.session.history.pop()!);
    expect(kit.session.project).toBe(start);
    await landHeld(b);
    expect(kit.session.project).toBe(start);
    expect(marks()).toEqual([]);
    // the undone cut can still come back
    kit.session.replace(landed);
    expect(marks().filter((m) => m.t === "cutout")).toHaveLength(1);
  });

  it("a tool picked while the cut renders lands the cut unselected under that tool", async () => {
    await mount();
    await setTool("cutout");
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    await setTool("pen");
    open();
    await settle();
    kit.runFrames();
    await kit.flush();
    expect(kit.session.steps).toBe(1);
    expect(marks().map((a) => a.t)).toEqual(["cutfill", "cutout"]);
    expect(kit.ctx.selection.get()).toEqual([]);
    expect(kit.ctx.tools.get().tool).toBe("pen");
  });

  it("a cut whose page leaves while it renders lets go of its drawn canvas; the page shown again draws it afresh", async () => {
    await mount();
    await setTool("cutout");
    let open!: () => void;
    io.gate = new Promise<void>((r) => (open = r));
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    kit.view.emit("pagehidden", { key: "P1" });
    open();
    await settle();
    expect(marks().map((a) => a.t)).toEqual(["cutfill", "cutout"]);
    expect(io.drawn).toHaveLength(1);
    const primed = io.drawn[0]!;
    expect(primed.width).toBe(0);
    showPages(kit);
    await settle();
    expect(io.drawn).toHaveLength(2);
    const c = marks().find((a) => a.t === "cutout")!;
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelector(`[data-id="${c.id}"] canvas`)).toBe(io.drawn[1]);
  });

  it("a cut whose page stays shown keeps its drawn canvas: no second render", async () => {
    await mount();
    await setTool("cutout");
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(io.drawn).toHaveLength(1);
    expect(io.drawn[0]!.width).toBe(200);
    const c = marks().find((a) => a.t === "cutout")!;
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelector(`[data-id="${c.id}"] canvas`)).toBe(io.drawn[0]);
  });

  it("a Select drag of a piece onto a page shown turned 90 turns it there; its fill stays on page 1", async () => {
    const p = project({ P1: [fill(), piece()] });
    const turned = { ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.map((pg) => (pg.id === "P2" ? { ...pg, rotate: 90 as const } : pg)) } };
    await mount(turned);
    await settle();
    kit.ctx.selection.set([{ key: "P1", id: "c" }]);
    await kit.flush();
    // from the piece's centre on P1 to a point on P2 (P2 starts at client y 792)
    drag([
      [200, 130],
      [200, 600],
      [200, 1000],
    ]);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(marks("P1")).toEqual([fill()]);
    const moved = marks("P2").find((a) => a.t === "cutout") as PdfCutout;
    expect(moved).toBeDefined();
    expect(moved.r).toBe(90);
    // the box swapped about its centre: 60 × 200, same cut
    expect([moved.w, moved.h]).toEqual([60, 200]);
    expect(moved.cut).toEqual([100, 100, 200, 60]);
    expect(kit.ctx.selection.get()).toEqual([{ key: "P2", id: "c" }]);
  });

  it("a Select drag onto a page shown the same way keeps the piece unturned", async () => {
    await mount(project({ P1: [fill(), piece()] }));
    kit.ctx.selection.set([{ key: "P1", id: "c" }]);
    await kit.flush();
    drag([
      [200, 130],
      [200, 1000],
    ]);
    kit.runFrames();
    await settle();
    const moved = marks("P2").find((a) => a.t === "cutout") as PdfCutout;
    expect("r" in moved).toBe(false);
    expect([moved.w, moved.h]).toEqual([200, 60]);
  });
});

describe("shapes (0.9.7)", () => {
  const overlay = (key = "P1"): FakeElement => kit.view.overlay(key) as unknown as FakeElement;
  const previews = (key = "P1"): FakeElement[] => overlay(key).querySelectorAll(".pdfmk-marquee");
  const setShape = async (k: "rect" | "ellipse" | "lasso" | "polygon"): Promise<void> => {
    kit.ctx.tools.update((s) => ({ ...s, cutShape: k }));
    await kit.flush();
  };
  /** one click (press + release) at client (x, y) at time t (ms) */
  function click(x: number, y: number, t: number, extra: Record<string, unknown> = {}): void {
    kit.pointer("pointerdown", x, y, { timeStamp: t, ...extra });
    kit.pointer("pointerup", x, y, { timeStamp: t + 50, ...extra });
  }
  /** corners of the open polygon, read off its painted preview */
  function corners(): number {
    kit.runFrames();
    const p = previews()[0];
    return p ? (p.getAttribute("d")!.match(/[ML]/g) ?? []).length : 0;
  }
  /** a key on the focused element (or the body), through window's capture first */
  const key = (k: string, extra: Record<string, unknown> = {}) => kit.keydown(k, extra);
  const keyListeners = (): number => (window as unknown as FakeElement).listenerCount("keydown");
  const cuts = (key = "P1"): PdfCutout[] => marks(key).filter((a): a is PdfCutout => a.t === "cutout");
  const fills = (key = "P1"): PdfCutFill[] => marks(key).filter((a): a is PdfCutFill => a.t === "cutfill");

  it("Escape during a rectangle drag cuts nothing and leaves no preview", async () => {
    await mount();
    await setTool("cutout");
    kit.pointer("pointerdown", 100, 100);
    kit.pointer("pointermove", 250, 150);
    kit.runFrames();
    expect(previews()).toHaveLength(1);
    const esc = key("Escape");
    expect(esc.defaultPrevented).toBe(true);
    // the editor's own Escape (clear the selection) never saw it
    expect(esc.stopped).toBe(true);
    expect(previews()).toHaveLength(0);
    kit.pointer("pointermove", 300, 160);
    kit.pointer("pointerup", 300, 160);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(marks()).toEqual([]);
    expect(previews()).toHaveLength(0);
    expect(keyListeners()).toBe(0);
  });

  it("Shift makes the rectangle a square", async () => {
    await mount();
    await setTool("cutout");
    kit.pointer("pointerdown", 100, 100);
    kit.pointer("pointermove", 200, 130, { shiftKey: true });
    kit.pointer("pointerup", 300, 160, { shiftKey: true });
    await settle();
    expect(cuts()).toHaveLength(1);
    expect(cuts()[0]).toMatchObject({ x: 100, y: 100, w: 200, h: 200, cut: [100, 100, 200, 200] });
    expect("shape" in cuts()[0]!).toBe(false);
  });

  it("an ellipse cut lands piece and fill with { k: \"ellipse\" } as ONE step, the piece selected", async () => {
    await mount();
    await setTool("cutout");
    await setShape("ellipse");
    const before = kit.session.project;
    drag([
      [100, 100],
      [200, 130],
      [300, 160],
    ]);
    // the final outline stays up, dashed, while the piece renders
    expect(previews()).toHaveLength(1);
    expect(previews()[0]!.getAttribute("d")).toMatch(/^M.*C/);
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]).toBe(before);
    const [c] = cuts();
    const [f] = fills();
    expect(c).toMatchObject({ x: 100, y: 100, w: 200, h: 60, cut: [100, 100, 200, 60], shape: { k: "ellipse" } });
    expect(f).toMatchObject({ x: 100, y: 100, w: 200, h: 60, of: c!.id, c: "#f0f0f0", shape: { k: "ellipse" } });
    expect(f!.shape).toBe(c!.shape);
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: c!.id }]);
    expect(previews()).toHaveLength(0);
    // drawn clipped to its outline, the fill a path
    const box = overlay().querySelector(`[data-id="${c!.id}"] .pdfmk-cutout__box`)!;
    expect(box.style.clipPath).toMatch(/^path\(nonzero, "M/);
    expect(overlay().querySelector(`[data-id="${f!.id}"]`)!.tagName.toLowerCase()).toBe("path");
    // undo takes both away
    kit.session.replace(kit.session.history.pop()!);
    expect(marks()).toEqual([]);
  });

  it("a lasso cut lands with its outline and the tight box of what was drawn", async () => {
    await mount();
    await setTool("cutout");
    await setShape("lasso");
    // an octagon round (100..300, 100..180), ending short of where it began
    const ring: [number, number][] = [
      [140, 100], [260, 100], [300, 120], [300, 160], [260, 180], [140, 180], [100, 160], [100, 120], [130, 104],
    ];
    drag(ring);
    // while drawn: the line so far and the guide back to the start (one frame)
    await settle();
    expect(kit.session.steps).toBe(1);
    const [c] = cuts();
    expect(c!.shape?.k).toBe("lasso");
    expect([c!.x, c!.y, c!.w, c!.h]).toEqual([100, 100, 200, 80]);
    expect(c!.cut).toEqual([100, 100, 200, 80]);
    const pts = decodeOutline((c!.shape as { p: string }).p)!;
    expect(pts.length / 2).toBeGreaterThanOrEqual(8);
    expect(pts.length / 2).toBeLessThanOrEqual(9);
    expect(fills()[0]!.shape).toBe(c!.shape);
  });

  it("a lasso shows its line and a guide back to the start while drawn", async () => {
    await mount();
    await setTool("cutout");
    await setShape("lasso");
    kit.pointer("pointerdown", 100, 100);
    kit.pointer("pointermove", 200, 100);
    kit.pointer("pointermove", 200, 200);
    kit.runFrames();
    expect(previews()[0]!.getAttribute("d")).toBe("M100 100L200 100L200 200");
    expect(overlay().querySelector(".pdfmk-cut-guide")!.getAttribute("d")).toBe("M200 200L100 100");
    kit.pointer("pointerup", 100, 200);
    expect(overlay().querySelector(".pdfmk-cut-guide")).toBeNull();
    await settle();
    expect(cuts()).toHaveLength(1);
  });

  it("a polygon: four clicks and Enter cut; Escape drops it; nothing lands before it closes", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    click(100, 100, 0);
    click(300, 110, 1000);
    click(280, 200, 2000);
    click(120, 190, 3000);
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(corners()).toBe(4);
    expect(keyListeners()).toBe(1);
    const enter = key("Enter");
    expect(enter.defaultPrevented).toBe(true);
    await settle();
    expect(kit.session.steps).toBe(1);
    const [c] = cuts();
    expect(c).toMatchObject({ x: 100, y: 100, w: 200, h: 100, cut: [100, 100, 200, 100] });
    expect(c!.shape?.k).toBe("polygon");
    expect(decodeOutline((c!.shape as { p: string }).p)!.length).toBe(8);
    expect(keyListeners()).toBe(0);
    // a second polygon, three corners, then Escape: nothing
    click(100, 400, 10_000);
    click(200, 400, 11_000);
    click(150, 500, 12_000);
    expect(corners()).toBe(3);
    key("Escape");
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(previews()).toHaveLength(0);
    expect(keyListeners()).toBe(0);
  });

  it("a polygon closes on a click on its first corner and on a double-click", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    click(100, 100, 0);
    click(300, 100, 1000);
    click(300, 200, 2000);
    click(102, 101, 3000); // within 8 px of the first corner
    await settle();
    expect(cuts()).toHaveLength(1);
    click(100, 400, 10_000);
    click(300, 400, 11_000);
    click(300, 500, 12_000);
    click(301, 501, 12_200); // the same spot again, quickly
    await settle();
    expect(cuts()).toHaveLength(2);
    expect(decodeOutline((cuts()[1]!.shape as { p: string }).p)!.length / 2).toBe(3);
  });

  it("Delete and Ctrl+Z behind an open polygon take back a corner, not the selected piece or the last edit", async () => {
    await mount(project({ P1: [fill(), piece()] }));
    await setTool("cutout");
    await setShape("polygon");
    // the editor's own chords, as the window's bubble-phase shortcuts see them
    const seen: string[] = [];
    const shortcuts = (e: Event): void => {
      seen.push((e as KeyboardEvent).key);
    };
    window.addEventListener("keydown", shortcuts);
    try {
      click(100, 400, 0);
      click(300, 400, 1000);
      click(300, 500, 2000);
      kit.ctx.selection.set([{ key: "P1", id: "c" }]);
      await kit.flush();
      const before = kit.session.project;
      expect(key("Delete").defaultPrevented).toBe(true);
      expect(corners()).toBe(2);
      expect(key("z", { ctrlKey: true }).defaultPrevented).toBe(true);
      expect(corners()).toBe(1);
      expect(key("Backspace").defaultPrevented).toBe(true);
      // the only corner taken back: the polygon is gone
      expect(previews()).toHaveLength(0);
      expect(seen).toEqual([]);
      expect(kit.session.project).toBe(before);
      expect(marks()).toHaveLength(2);
      // with nothing being cut the keys are the editor's again
      key("Delete");
      expect(seen).toEqual(["Delete"]);
    } finally {
      window.removeEventListener("keydown", shortcuts);
    }
  });

  it("a press on a piece while a polygon is open is a corner, not a move", async () => {
    await mount(project({ P1: [fill(), piece()] }));
    await setTool("cutout");
    await setShape("polygon");
    click(50, 50, 0);
    click(400, 50, 1000);
    // on the piece (100..300 × 100..160)
    click(200, 130, 2000);
    kit.runFrames();
    expect(corners()).toBe(3);
    expect(cuts()[0]).toEqual(piece());
    expect(kit.ctx.selection.get()).toEqual([]);
    expect(kit.session.steps).toBe(0);
    key("Enter");
    await settle();
    expect(cuts()).toHaveLength(2);
    expect(cuts()[0]).toEqual(piece());
  });

  it("picking another tool or another shape drops an open polygon", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    click(100, 100, 0);
    click(300, 100, 1000);
    expect(corners()).toBe(2);
    await setShape("lasso");
    expect(previews()).toHaveLength(0);
    expect(keyListeners()).toBe(0);
    expect(kit.view.el.listenerCount("pointermove")).toBe(0);
    await setShape("polygon");
    click(100, 100, 5000);
    click(300, 100, 6000);
    click(300, 200, 7000);
    expect(corners()).toBe(3);
    await setTool("select");
    expect(previews()).toHaveLength(0);
    expect(keyListeners()).toBe(0);
    key("Enter");
    await settle();
    expect(kit.session.steps).toBe(0);
  });

  it("deleting the page an open polygon is on drops it", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    click(100, 100, 0);
    click(300, 100, 1000);
    click(300, 200, 2000);
    expect(corners()).toBe(3);
    kit.session.commit((p) => ({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.filter((pg) => pg.id !== "P1") } }));
    await kit.flush();
    expect(keyListeners()).toBe(0);
    key("Enter");
    await settle();
    expect(kit.session.steps).toBe(1); // the page deletion only
    expect(marks()).toEqual([]);
  });

  it("a press inside a shaped piece's box but outside its outline starts a new cut", async () => {
    const shape = { k: "ellipse" as const };
    await mount(project({ P1: [fill({ shape }), piece({ shape })] }));
    await setTool("cutout");
    // the box's top-left corner (100, 100): outside the ellipse
    drag([
      [103, 103],
      [140, 120],
      [160, 140],
    ]);
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(cuts()).toHaveLength(2);
    expect(cuts()[0]).toEqual(piece({ shape }));
    expect(cuts()[1]).toMatchObject({ x: 103, y: 103, w: 57, h: 37 });
  });

  it("a press inside the outline moves the piece; its fill stays", async () => {
    const shape = { k: "ellipse" as const };
    await mount(project({ P1: [fill({ shape }), piece({ shape })] }));
    await setTool("cutout");
    drag([
      [200, 130],
      [200, 160],
      [200, 180],
    ]);
    kit.runFrames();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(cuts()).toEqual([piece({ shape, y: 150 })]);
    expect(fills()).toEqual([fill({ shape })]);
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: "c" }]);
  });

  it("a press before the Cut out code has loaded does nothing, and the crosshair shows only once it has", async () => {
    await mount();
    kit.ctx.tools.update((s) => ({ ...s, tool: "cutout" }));
    await kit.flush();
    expect(kit.view.el.classList.contains("pdfmk-cur-cross")).toBe(false);
    expect(kit.view.el.classList.contains("pdfmk-draw")).toBe(false);
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(kit.session.steps).toBe(0);
    expect(kit.view.el.classList.contains("pdfmk-cur-cross")).toBe(true);
    expect(kit.view.el.classList.contains("pdfmk-draw")).toBe(true);
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(kit.session.steps).toBe(1);
  });

  it("Backspace typed into a text field while a polygon is open edits the field, not the polygon", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    // the editor's rule: a text field is typing
    kit.ctx.isTyping = (t) => String((t as { tagName?: unknown } | null)?.tagName ?? "").toUpperCase() === "INPUT";
    const field = new FakeElement("input");
    kit.doc.body.appendChild(field);
    click(100, 100, 0);
    click(300, 100, 1000);
    click(300, 200, 2000);
    field.focus();
    const bs = key("Backspace");
    expect(bs.defaultPrevented).toBe(false);
    expect(bs.stopped).toBe(false);
    expect(corners()).toBe(3);
    const esc = key("Escape");
    expect(esc.defaultPrevented).toBe(false);
    expect(corners()).toBe(3);
    field.blur();
    key("Enter");
    await settle();
    expect(cuts()).toHaveLength(1);
  });

  it("the first-corner ring is 4 CSS px, 6 when a release there would close", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    kit.view.setZoom(2);
    click(200, 200, 0);
    click(400, 200, 1000);
    click(400, 400, 2000);
    kit.runFrames();
    const ring = overlay().querySelector(".pdfmk-cut-first")!;
    expect([ring.getAttribute("cx"), ring.getAttribute("cy"), ring.getAttribute("r")]).toEqual(["100", "100", "2"]);
    expect(ring.classList.contains("pdfmk-cut-first--hot")).toBe(false);
    // a hovering mouse near the first corner: a release there would close
    kit.pointer("pointermove", 204, 203, { buttons: 0 });
    kit.runFrames();
    const hot = overlay().querySelector(".pdfmk-cut-first")!;
    expect(hot.getAttribute("r")).toBe("3");
    expect(hot.classList.contains("pdfmk-cut-first--hot")).toBe(true);
    // the rubber band from the last corner to the pointer and on to the first
    expect(overlay().querySelector(".pdfmk-cut-guide")!.getAttribute("d")).toBe("M200 200L102 101.5L100 100");
    key("Escape");
    expect(overlay().querySelector(".pdfmk-cut-first")).toBeNull();
    expect(overlay().querySelector(".pdfmk-cut-guide")).toBeNull();
  });

  it("a cut ending while another is still settling keeps both previews apart", async () => {
    await mount();
    await setTool("cutout");
    io.hold = true;
    drag([
      [100, 100],
      [300, 160],
    ]);
    await settle();
    expect(io.held).toHaveLength(1);
    drag([
      [350, 400],
      [450, 470],
    ]);
    await settle();
    expect(io.held).toHaveLength(2);
    expect(previews()).toHaveLength(2);
    const ds = previews().map((p) => p.getAttribute("d"));
    // the first lands (its sample, then its piece): only its own preview goes
    io.held[0]!();
    await settle();
    io.held[2]!();
    await settle();
    expect(cuts()).toHaveLength(1);
    expect(previews().map((p) => p.getAttribute("d"))).toEqual([ds[1]]);
    io.held[1]!();
    await settle();
    io.held[3]!();
    await settle();
    expect(cuts()).toHaveLength(2);
    expect(previews()).toHaveLength(0);
  });

  it("the editor closing with a polygon open leaves no listener behind", async () => {
    await mount();
    await setTool("cutout");
    await setShape("polygon");
    click(100, 100, 0);
    click(300, 100, 1000);
    expect(keyListeners()).toBe(1);
    part!.dispose();
    part = null;
    expect(keyListeners()).toBe(0);
    expect(kit.view.el.listenerCount("pointermove")).toBe(0);
  });
});
