// The Cut out tool (0.9.6) mounted with the real tool row, controller and
// mark layer against the fake DOM; pdf.js and canvases are faked through
// setCutIo (the page's own colour around a cut samples as #f0f0f0).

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
const { CUT_MIN_CSS, CUT_NOT_A_PDF_PAGE, CUT_SOURCE_GONE, cutMarks, cutRegion } = await import("./cutout");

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
const setTool = async (tool: Parameters<Kit["ctx"]["tools"]["set"]>[0]["tool"]): Promise<void> => {
  kit.ctx.tools.update((s) => ({ ...s, tool }));
  await kit.flush();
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
  vi.unstubAllGlobals();
});

describe("the pure rules", () => {
  it("cutRegion clamps the drag onto the page and refuses a side under the minimum", () => {
    expect(cutRegion(300, 160, 100, 100, 612, 792, 3)).toEqual([100, 100, 200, 60]);
    expect(cutRegion(500, 100, 700, 150, 612, 792, 3)).toEqual([500, 100, 112, 50]);
    expect(cutRegion(-20, -10, 50, 30, 612, 792, 3)).toEqual([0, 0, 50, 30]);
    expect(cutRegion(100, 100, 102, 300, 612, 792, 3)).toBeNull();
    expect(cutRegion(700, 100, 800, 300, 612, 792, 3)).toBeNull();
  });
  it("cutMarks puts the piece over its own region, unturned, and the fill on the same box", () => {
    const m = cutMarks([10, 20, 30, 40], "S", 2, null, { piece: "p", fill: "q" });
    expect(m.piece).toEqual({ id: "p", t: "cutout", x: 10, y: 20, w: 30, h: 40, src: "S", page: 2, cut: [10, 20, 30, 40] });
    expect(m.fill).toEqual({ id: "q", t: "cutfill", x: 10, y: 20, w: 30, h: 40, of: "p", c: "#ffffff" });
    expect(cutMarks([10, 20, 30, 40], "S", 2, "#f0f0f0", { piece: "p", fill: "q" }).fill.c).toBe("#f0f0f0");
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
