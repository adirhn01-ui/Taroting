// The mark layer and cut-outs (0.9.6): the cut-out renderer is loaded only for
// a project that has one; a piece is drawn once, its canvas moves with the
// piece, a resize or zoom draws it again once after the settle, a page that
// leaves frees it, and a piece whose PDF can't be drawn keeps the missing
// placeholder. pdf.js and canvases are faked through setCutIo.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot, PdfCutout, ProjectFile } from "../../../core/types";
import type { PdfDoc } from "../../types";
import { FakeElement, makeKit, project, showPages, type Kit } from "./testkit.test-util";

vi.mock("../../../ui/toast", () => ({ toast: { error: () => {}, refuse: () => {}, info: () => {} } }));
vi.mock("./cut-render", async (importOriginal) => {
  const m = await importOriginal<typeof import("./cut-render")>();
  return { ...m, createCutRenderer: vi.fn(m.createCutRenderer) };
});

const cutRender = await import("./cut-render");
const { CUT_SETTLE_MS, PIECE_PIXEL_BUDGET, pieceRenderTransform, setCutIo } = cutRender;
const { CANVAS_MAX_AREA } = await import("../../view/math");
const { createMarkLayer } = await import("./layer");

const DISABLE = 7;

interface Render {
  opts: Record<string, any>;
  viewport: { scale: number; rotation: number };
  canvas: FakeElement;
  cancelled: boolean;
  resolve(): void;
}

/** A recording pdf.js: every render is kept; `hold` keeps new ones pending. */
function fakeIo() {
  const io = {
    renders: [] as Render[],
    pagesAsked: [] as number[],
    cleanups: 0,
    hold: false,
    reject: false,
    page: async (_doc: PdfDoc, index: number) => {
      io.pagesAsked.push(index);
      if (io.reject) throw new Error("no such page");
      let vp = { scale: 0, rotation: 0 };
      return {
        getViewport(o: { scale: number; rotation: number }) {
          vp = o;
          return { width: 612 * o.scale, height: 792 * o.scale };
        },
        render(opts: Record<string, any>) {
          let resolve!: () => void;
          const promise = new Promise<void>((r) => (resolve = r));
          const rec: Render = { opts, viewport: vp, canvas: opts.canvas, cancelled: false, resolve };
          io.renders.push(rec);
          if (!io.hold) resolve();
          return {
            promise,
            cancel() {
              rec.cancelled = true;
            },
          };
        },
        cleanup() {
          io.cleanups++;
        },
      };
    },
    /** every getContext call: its options, and how many renders had started */
    contexts: [] as { type: string; o: unknown; renders: number }[],
    disabled: async () => DISABLE,
    dpr: (): number => 1,
    canvas: () => {
      const c = new FakeElement("canvas");
      const own = c.getContext.bind(c);
      (c as any).getContext = (type: string, o?: unknown) => {
        io.contexts.push({ type, o, renders: io.renders.length });
        return own();
      };
      return c as unknown as HTMLCanvasElement;
    },
  };
  return io;
}

const piece = (extra: Partial<PdfCutout> = {}): PdfCutout => ({ id: "c", t: "cutout", x: 100, y: 400, w: 200, h: 50, src: "src", page: 0, cut: [50, 40, 200, 50], ...extra });
const fill: PdfAnnot = { id: "f", t: "cutfill", x: 50, y: 40, w: 200, h: 50, of: "c", c: "#ffffff" };

function withP1(p: ProjectFile, marks: PdfAnnot[]): ProjectFile {
  return { ...p, pdf: { ...p.pdf!, annots: { ...p.pdf!.annots, P1: marks } } };
}

let kit: Kit;
let io: ReturnType<typeof fakeIo>;
const svgOf = (key = "P1"): FakeElement => (kit.view.overlay(key) as unknown as FakeElement).querySelector("svg")!;
const pieceNode = (key = "P1"): FakeElement | null => svgOf(key).querySelector(".pdfmk-cutout");
const canvasIn = (node: FakeElement | null): FakeElement | null => node?.querySelector(".pdfmk-cutout__box")?.children[0] ?? null;

/** let the lazy renderer chunk and the fake pdf.js settle */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  (cutRender.createCutRenderer as any).mockClear();
  io = fakeIo();
  setCutIo(io as any);
});
afterEach(() => {
  setCutIo(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a project without cut-outs", () => {
  it("never loads or creates the renderer, adds no layout listener and no timer", async () => {
    kit = makeKit(project({ P1: [{ id: "w", t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" }] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    expect(cutRender.createCutRenderer).not.toHaveBeenCalled();
    expect(kit.view.listeners("layout")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(io.pagesAsked).toEqual([]);
    layer.dispose();
  });
});

describe("a page with a cut-out", () => {
  async function mount(marks: PdfAnnot[] = [fill, piece()]) {
    kit = makeKit(project({ P1: marks }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    return layer;
  }

  it("draws the piece once: page space at scale 1, content only, transparent, stretched from the cut", async () => {
    const layer = await mount();
    expect(cutRender.createCutRenderer).toHaveBeenCalledTimes(1);
    expect(io.renders).toHaveLength(1);
    const r = io.renders[0]!;
    expect(r.viewport).toEqual({ scale: 1, rotation: 0 });
    expect(r.opts.annotationMode).toBe(DISABLE);
    expect(r.opts.background).toBe("rgba(0,0,0,0)");
    // the context is made BEFORE pdf.js renders, with alpha: pdf.js's own
    // would be opaque (black where the page has no ink)
    expect(io.contexts).toEqual([{ type: "2d", o: { alpha: true }, renders: 0 }]);
    expect([r.canvas.width, r.canvas.height]).toEqual([200, 50]);
    expect(r.opts.transform).toEqual(pieceRenderTransform([50, 40, 200, 50], 200, 50));
    expect(canvasIn(pieceNode())).toBe(r.canvas);
    expect(r.canvas.classList.contains("pdfmk-cutout__canvas")).toBe(true);
    // the fill draws under the piece
    const kids = svgOf().children[0]!.children[0]!.children;
    expect(kids.map((n) => n.getAttribute("data-id"))).toEqual(["f", "c"]);
    expect(kit.view.listeners("layout")).toBe(1);
    // at rest: nothing waits
    expect(vi.getTimerCount()).toBe(0);
    layer.dispose();
    expect(kit.view.listeners("layout")).toBe(0);
  });

  it("a move hands the same canvas to the new node and draws nothing", async () => {
    const layer = await mount();
    const canvas = canvasIn(pieceNode())!;
    const before = pieceNode();
    kit.session.replace(withP1(kit.session.project, [fill, piece({ y: 500 })]));
    await settle();
    expect(pieceNode()).not.toBe(before);
    expect(canvasIn(pieceNode())).toBe(canvas);
    expect(canvas.width).toBe(200);
    vi.advanceTimersByTime(CUT_SETTLE_MS * 2);
    await settle();
    expect(io.renders).toHaveLength(1);
    layer.dispose();
  });

  it("a move to a page drawn later keeps the same canvas and draws nothing", async () => {
    // P1 is painted before P2 in one store change: the source page lets go of
    // its node before the destination page asks for the piece
    const layer = await mount();
    const canvas = canvasIn(pieceNode("P1"))!;
    const p = kit.session.project;
    kit.session.replace({ ...p, pdf: { ...p.pdf!, annots: { ...p.pdf!.annots, P1: [fill], P2: [piece({ y: 300 })] } } });
    await settle();
    expect(pieceNode("P1") === null).toBe(true);
    expect(canvasIn(pieceNode("P2")) === canvas).toBe(true);
    expect(canvas.width).toBe(200);
    vi.advanceTimersByTime(CUT_SETTLE_MS * 2);
    await settle();
    expect(io.renders).toHaveLength(1);
    // and back up again (the destination painted first) adopts it too
    const q = kit.session.project;
    kit.session.replace({ ...q, pdf: { ...q.pdf!, annots: { ...q.pdf!.annots, P1: [fill, piece()], P2: [] } } });
    await settle();
    expect(canvasIn(pieceNode("P1")) === canvas).toBe(true);
    vi.advanceTimersByTime(CUT_SETTLE_MS * 2);
    await settle();
    expect(io.renders).toHaveLength(1);
    layer.dispose();
  });

  it("a resize only stretches while it lasts, then draws once at the new size", async () => {
    const layer = await mount();
    for (const w of [220, 250, 280, 300]) {
      kit.session.replace(withP1(kit.session.project, [fill, piece({ w })]));
      await settle();
      vi.advanceTimersByTime(CUT_SETTLE_MS / 3);
      await settle();
    }
    expect(io.renders).toHaveLength(1);
    vi.advanceTimersByTime(CUT_SETTLE_MS);
    await settle();
    expect(io.renders).toHaveLength(2);
    const r = io.renders[1]!;
    expect([r.canvas.width, r.canvas.height]).toEqual([300, 50]);
    expect(canvasIn(pieceNode())).toBe(r.canvas);
    // the first canvas is freed
    expect(io.renders[0]!.canvas.width).toBe(0);
    layer.dispose();
  });

  it("a zoom draws it again once, after the settle", async () => {
    const layer = await mount();
    kit.view.state.set({ ...kit.view.state.get(), zoom: 2 });
    kit.view.emit("layout", undefined);
    await settle();
    expect(io.renders).toHaveLength(1);
    vi.advanceTimersByTime(CUT_SETTLE_MS);
    await settle();
    expect(io.renders).toHaveLength(2);
    expect([io.renders[1]!.canvas.width, io.renders[1]!.canvas.height]).toEqual([400, 100]);
    // the same zoom again draws nothing more
    kit.view.emit("layout", undefined);
    vi.advanceTimersByTime(CUT_SETTLE_MS);
    await settle();
    expect(io.renders).toHaveLength(2);
    layer.dispose();
  });

  it("a page that leaves frees the canvas, drops the layout listener and a late render", async () => {
    const layer = await mount();
    const shown = canvasIn(pieceNode())!;
    // a zoom render still in flight when the page goes
    io.hold = true;
    kit.view.state.set({ ...kit.view.state.get(), zoom: 2 });
    kit.view.emit("layout", undefined);
    vi.advanceTimersByTime(CUT_SETTLE_MS);
    await settle();
    expect(io.renders).toHaveLength(2);
    const late = io.renders[1]!;
    kit.view.emit("pagehidden", { key: "P1" });
    expect(shown.width).toBe(0);
    expect(late.cancelled).toBe(true);
    expect(kit.view.listeners("layout")).toBe(0);
    late.resolve();
    await settle();
    expect(late.canvas.width).toBe(0);
    expect(late.canvas.parentNode).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    layer.dispose();
  });

  it("a piece read from a page the strip is not showing frees that page's pdf.js lists when it leaves", async () => {
    // the piece on P1 shows source page 1, which is P2's page
    const layer = await mount([piece({ page: 1 })]);
    expect(io.pagesAsked).toEqual([1]);
    kit.view.overlays.delete("P2");
    kit.view.emit("pagehidden", { key: "P1" });
    expect(io.cleanups).toBe(1);
    layer.dispose();
  });
});

describe("several large pieces", () => {
  // three whole-page pieces: at zoom 4 and device ratio 2 each wants about
  // 16.7 MP, together half again the budget
  const big = (id: string, y: number): PdfCutout => ({ id, t: "cutout", x: 0, y, w: 612, h: 792, src: "src", page: 0, cut: [0, 0, 612, 792] });
  const area = (id: string, key = "P1"): number => {
    const c = svgOf(key).querySelector(`[data-id="${id}"]`)?.querySelector(".pdfmk-cutout__box")?.children[0];
    return c ? c.width * c.height : 0;
  };
  async function zoomTo(z: number): Promise<void> {
    kit.view.state.set({ ...kit.view.state.get(), zoom: z });
    kit.view.emit("layout", undefined);
    await settleAll();
  }
  async function settleAll(): Promise<void> {
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(CUT_SETTLE_MS);
      await settle();
    }
  }

  it("share the budget evenly whatever order they draw in, and grow when one goes", async () => {
    io.dpr = () => 2;
    // two on P1, one on P2
    kit = makeKit(project({ P1: [big("a", 0), big("b", 10)], P2: [big("c", 20)] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    await zoomTo(4);
    const [a, b, c] = [area("a"), area("b"), area("c", "P2")];
    expect(Math.min(a, b, c) / Math.max(a, b, c)).toBeGreaterThan(0.97);
    expect(a + b + c).toBeLessThanOrEqual(PIECE_PIXEL_BUDGET);
    expect(a + b + c).toBeGreaterThan(PIECE_PIXEL_BUDGET * 0.97);
    // P2 scrolled out of the render window: the two left grow into its
    // pixels after the settle (no layout comes with a scroll)
    kit.view.emit("pagehidden", { key: "P2" });
    await settleAll();
    expect(area("a")).toBeGreaterThan(a * 1.3);
    expect(area("b")).toBeGreaterThan(b * 1.3);
    expect(area("a") + area("b")).toBeLessThanOrEqual(PIECE_PIXEL_BUDGET);
    layer.dispose();
  });

  it("a new piece makes the ones already drawn give it room", async () => {
    io.dpr = () => 2;
    kit = makeKit(project({ P1: [big("a", 0), big("b", 10)] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    await zoomTo(4);
    const a = area("a");
    const p = kit.session.project;
    kit.session.replace({ ...p, pdf: { ...p.pdf!, annots: { ...p.pdf!.annots, P2: [big("c", 20)] } } });
    await settle();
    await settleAll();
    expect(area("a")).toBeLessThan(a * 0.8);
    expect(area("a") + area("b") + area("c", "P2")).toBeLessThanOrEqual(PIECE_PIXEL_BUDGET);
    expect(Math.min(area("a"), area("c", "P2")) / Math.max(area("a"), area("c", "P2"))).toBeGreaterThan(0.97);
    layer.dispose();
  });

  it("a new cut drawn ahead of its step makes the ones already drawn give it room", async () => {
    io.dpr = () => 2;
    kit = makeKit(project({ P1: [big("a", 0), big("b", 10)] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    await zoomTo(4);
    const a = area("a");
    const r = await layer.cutRenderer();
    const c = big("c", 20);
    await r.prime(c);
    const n = io.renders.length;
    const p = kit.session.project;
    kit.session.replace({ ...p, pdf: { ...p.pdf!, annots: { ...p.pdf!.annots, P2: [c] } } });
    await settle();
    // the primed canvas is taken as it is, not drawn again
    expect(io.renders.length).toBe(n);
    await settleAll();
    expect(area("a")).toBeLessThan(a * 0.8);
    expect(area("a") + area("b") + area("c", "P2")).toBeLessThanOrEqual(PIECE_PIXEL_BUDGET);
    layer.dispose();
  });

  it("a magnified piece draws its page at no more than the strip's largest canvas, and settles once", async () => {
    io.dpr = () => 1.5;
    // a 50 × 20 pt cut shown 100 × 40: at zoom 8 it would want 1200 × 480,
    // i.e. its whole page at scale 24 (279 MP)
    kit = makeKit(project({ P1: [{ id: "m", t: "cutout", x: 0, y: 0, w: 100, h: 40, src: "src", page: 0, cut: [30, 40, 50, 20] }] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    expect(io.renders).toHaveLength(1);
    expect(io.renders[0]!.opts.transform[0]).toBe(3);
    await zoomTo(8);
    const n = io.renders.length;
    expect(n).toBe(2);
    const t = io.renders[n - 1]!.opts.transform as number[];
    expect(612 * 792 * t[0]! * t[3]!).toBeLessThanOrEqual(CANVAS_MAX_AREA);
    expect(612 * 792 * t[0]! * t[3]!).toBeGreaterThan(CANVAS_MAX_AREA * 0.9);
    // the same zoom again draws nothing more
    kit.view.emit("layout", undefined);
    await settleAll();
    expect(io.renders).toHaveLength(n);
    layer.dispose();
  });
});

describe("a cut-out whose PDF can't be drawn", () => {
  it("shows the missing placeholder, and becomes the piece once its PDF opens", async () => {
    // the page itself comes from "src"; the piece reads "other", not open
    kit = makeKit(project({ P1: [fill, piece({ src: "other" })] }));
    const doc = kit.ctx.docs.get("src")!;
    const lay = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    const ph = svgOf().querySelector(".pdfmk-missing");
    expect(ph).not.toBeNull();
    expect(ph!.getAttribute("data-id")).toBe("c");
    expect(pieceNode()).toBeNull();
    expect(io.pagesAsked).toEqual([]);
    // Locate: the source opens, the view lays out again
    (kit.ctx.docs as Map<string, PdfDoc>).set("other", { ...doc, id: "other" });
    kit.view.emit("layout", undefined);
    await settle();
    expect(svgOf().querySelector(".pdfmk-missing")).toBeNull();
    expect(pieceNode()).not.toBeNull();
    expect(io.renders).toHaveLength(1);
    expect(canvasIn(pieceNode())).toBe(io.renders[0]!.canvas);
    lay.dispose();
    expect(kit.view.listeners("layout")).toBe(0);
  });

  it("a page past the end of its PDF is never asked for and stays a placeholder", async () => {
    kit = makeKit(project({ P1: [piece({ page: 5 })] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    expect(svgOf().querySelector(".pdfmk-missing")).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      kit.view.emit("layout", undefined);
      vi.advanceTimersByTime(CUT_SETTLE_MS);
      await settle();
    }
    expect(io.pagesAsked).toEqual([]);
    expect(io.renders).toHaveLength(0);
    expect(svgOf().querySelector(".pdfmk-missing")).not.toBeNull();
    layer.dispose();
  });

  it("a page pdf.js refuses turns into the placeholder and is not asked again", async () => {
    io.reject = true;
    kit = makeKit(project({ P1: [piece()] }));
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    expect(io.pagesAsked).toEqual([0]);
    expect(svgOf().querySelector(".pdfmk-missing")).not.toBeNull();
    expect(pieceNode()).toBeNull();
    for (let i = 0; i < 3; i++) {
      kit.view.emit("layout", undefined);
      vi.advanceTimersByTime(CUT_SETTLE_MS);
      await settle();
    }
    expect(io.pagesAsked).toEqual([0]);
    expect(svgOf().querySelector(".pdfmk-missing")).not.toBeNull();
    layer.dispose();
  });
});
