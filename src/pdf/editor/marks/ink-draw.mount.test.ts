// The Brush, the eraser and the shapes on the PDF page (0.9.6): sizes are
// points at every zoom, the presets' opacity and pressure land in the mark,
// the Part eraser cuts ink lines in one history step, the shape look lands on
// new shapes, and the size circle lives only while a brush or eraser is in hand.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { decodePoints, encodePoints } from "../../../image/strokes";
import { pageAnnots } from "../../model";
import { createMarkLayer } from "./layer";
import { mountMarkTools, type MarkTools } from "./controller";
import { FakeElement, makeKit, project, type Kit } from "./testkit.test-util";
import type { PdfToolState } from "../../types";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("../../../ui/toast", () => ({
  toast: {
    error: (m: string) => toasts.push(`error:${m}`),
    refuse: (m: string) => toasts.push(`refuse:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
  },
}));

type Ink = Extract<PdfAnnot, { t: "ink" }>;

let kit: Kit;
let tools: MarkTools | null = null;
let layer: ReturnType<typeof createMarkLayer> | null = null;

async function mount(p = project()): Promise<void> {
  kit = makeKit(p);
  layer = createMarkLayer(kit.ctx);
  tools = mountMarkTools(kit.ctx, layer);
  await kit.flush();
}
afterEach(() => {
  tools?.dispose();
  layer?.dispose();
  tools = null;
  layer = null;
  toasts.length = 0;
  vi.unstubAllGlobals();
});

const marks = (key = "P1"): readonly PdfAnnot[] => pageAnnots(kit.session.project, key);
const set = async (patch: Partial<PdfToolState>): Promise<void> => {
  kit.ctx.tools.update((s) => ({ ...s, ...patch }));
  await kit.flush();
};
function drag(points: [number, number][], extra: Record<string, unknown> = {}): void {
  const [first, ...rest] = points;
  kit.pointer("pointerdown", first![0], first![1], extra);
  for (const [x, y] of rest.slice(0, -1)) kit.pointer("pointermove", x, y, extra);
  const last = rest[rest.length - 1] ?? first!;
  kit.pointer("pointerup", last[0], last[1], extra);
}
const line = (id: string, y: number, kind: Ink["kind"] = "pen", w = 4): Ink => ({
  id,
  t: "ink",
  kind,
  c: "#000000",
  w,
  o: 1,
  p: encodePoints(new Float32Array([100, y, 1, 200, y, 1, 300, y, 1])),
});

describe("sizes are points at every zoom", () => {
  it("a pen of size 4 lands w 4 at zoom 1 and at zoom 4; a pencil of size 3 lands w 2", async () => {
    await mount();
    await set({ tool: "pen" });
    drag([
      [100, 100],
      [200, 120],
      [300, 140],
    ]);
    kit.view.setZoom(4);
    drag([
      [400, 400],
      [800, 480],
      [1200, 560],
    ]);
    kit.view.setZoom(1);
    await set({ tool: "pencil", sizes: { ...kit.ctx.tools.get().sizes, pencil: 3 } });
    drag([
      [100, 600],
      [300, 620],
    ]);
    expect((marks() as Ink[]).map((a) => [a.kind, a.w])).toEqual([
      ["pen", 4],
      ["pen", 4],
      ["pencil", 2],
    ]);
    expect(kit.session.steps).toBe(3);
  });

  it("a shape and the Whole eraser use the size in points too", async () => {
    await mount(project({ P1: [line("a", 100)] }));
    await set({ tool: "shape", sizes: { ...kit.ctx.tools.get().sizes, shape: 6 } });
    kit.view.setZoom(2);
    drag([
      [200, 400],
      [400, 600],
    ]);
    expect(marks()[1]).toMatchObject({ t: "rect", w: 6 });
    // eraser 16 pt: radius 8 pt; at zoom 2 a sweep 9 pt above the 4 pt line
    // (half-width 2) misses, 9 pt is 18 client px
    await set({ tool: "eraser" });
    drag([
      [300, 2 * (100 - 11)],
      [340, 2 * (100 - 11)],
    ]);
    expect(marks().map((a) => a.id)).toContain("a");
    drag([
      [300, 2 * (100 - 9)],
      [340, 2 * (100 - 9)],
    ]);
    expect(marks().map((a) => a.id)).not.toContain("a");
  });
});

describe("the presets' look lands in the mark", () => {
  it("the marker at opacity 0.25 lands o 0.25; the pencil's default keeps 0.9.5's pressure rule", async () => {
    await mount();
    await set({ tool: "marker", opacity: { ...kit.ctx.tools.get().opacity, marker: 0.25 } });
    drag([
      [10, 10],
      [50, 10],
    ]);
    expect(marks()[0]).toMatchObject({ kind: "marker", o: 0.25 });
    await set({ tool: "pencil" });
    drag(
      [
        [10, 50],
        [50, 50],
      ],
      { pointerType: "pen", pressure: 0.5 },
    );
    // 0.3 + 0.7 x the mean of the kept pressures
    expect((marks()[1] as Ink).o).toBeCloseTo(0.65, 5);
  });

  it("pressure Off stores every point at full pressure; Opacity fades the mark by the raw pressures", async () => {
    await mount();
    await set({ tool: "pen", pressure: { ...kit.ctx.tools.get().pressure, pen: "off" } });
    drag(
      [
        [10, 10],
        [60, 10],
        [120, 10],
      ],
      { pointerType: "pen", pressure: 0.3 },
    );
    const a = marks()[0] as Ink;
    const pts = decodePoints(a.p)!;
    for (let i = 2; i < pts.length; i += 3) expect(pts[i]).toBe(1);
    expect(a.o).toBe(1);
    await set({ pressure: { ...kit.ctx.tools.get().pressure, pen: "opacity" } });
    drag(
      [
        [10, 80],
        [60, 80],
        [120, 80],
      ],
      { pointerType: "pen", pressure: 0.5 },
    );
    const b = marks()[1] as Ink;
    expect(decodePoints(b.p)!.filter((_, i) => i % 3 === 2).every((p) => p === 1)).toBe(true);
    expect(b.o).toBeCloseTo(0.3 + 0.7 * 0.5, 5);
  });

  it("the live mark shows the opacity it will land with", async () => {
    await mount();
    await set({ tool: "pen", opacity: { ...kit.ctx.tools.get().opacity, pen: 0.4 } });
    kit.pointer("pointerdown", 100, 100);
    kit.pointer("pointermove", 200, 120);
    kit.runFrames();
    const live = (kit.view.overlay("P1") as unknown as FakeElement).querySelector(".pdfmk-live")!.children[0]!;
    expect(live.getAttribute("opacity")).toBe("0.4");
    kit.pointer("pointerup", 200, 120);
    expect(marks()[0]).toMatchObject({ o: 0.4 });
  });

  it("a shape with Dashed and a fill lands d and f; at Shapes opacity 1 no o", async () => {
    await mount();
    await set({ tool: "shape", shape: "rect", shapeDashed: true, shapeFill: "#00ff00", shapeRounded: true });
    drag([
      [100, 100],
      [200, 180],
    ]);
    const a = marks()[0]!;
    expect(a).toMatchObject({ t: "rect", d: true, f: "#00ff00", r: 0.15 });
    expect("o" in a).toBe(false);
    // a line takes no fill and no rounding
    await set({ shape: "line" });
    drag([
      [100, 300],
      [200, 380],
    ]);
    const l = marks()[1]!;
    expect(l).toMatchObject({ t: "line", d: true });
    expect("f" in l || "r" in l).toBe(false);
  });

  it("the Brush shortcuts pick the preset and remember it for the Brush button", async () => {
    await mount();
    kit.action("imgMarker");
    expect([kit.ctx.tools.get().tool, kit.ctx.tools.get().brush]).toEqual(["marker", "marker"]);
    kit.action("imgEraser");
    expect([kit.ctx.tools.get().tool, kit.ctx.tools.get().brush]).toEqual(["eraser", "marker"]);
    kit.action("imgPencil");
    expect([kit.ctx.tools.get().tool, kit.ctx.tools.get().brush]).toEqual(["pencil", "pencil"]);
  });
});

describe("the Part eraser", () => {
  it("rubs a gap out of a pen line: two marks, ONE history step, the first keeps the id", async () => {
    await mount(project({ P1: [line("a", 100)] }));
    await set({ tool: "eraser", eraserMode: "pixel" });
    kit.pointer("pointerdown", 200, 80);
    kit.pointer("pointermove", 200, 120);
    // a live preview, not an edit yet
    expect(kit.session.steps).toBe(0);
    expect(marks()).toHaveLength(2);
    kit.pointer("pointerup", 200, 125);
    expect(kit.session.steps).toBe(1);
    const [left, right] = marks() as Ink[];
    expect(left!.id).toBe("a");
    expect(right!.id).not.toBe("a");
    expect([left!.kind, left!.w, left!.o, left!.c]).toEqual(["pen", 4, 1, "#000000"]);
    // eraser radius 8 + the line's half-width 2: the gap is x 190..210
    const lp = decodePoints(left!.p)!;
    const rp = decodePoints(right!.p)!;
    expect(lp[lp.length - 3]).toBeCloseTo(190, 2);
    expect(rp[0]).toBeCloseTo(210, 2);
    // one undo is the line whole again
    expect(pageAnnots(kit.session.history.at(-1)!, "P1").map((a) => a.id)).toEqual(["a"]);
  });

  it("leaves a rectangle and a text box alone, which Whole still removes", async () => {
    const rect: PdfAnnot = { id: "r", t: "rect", c: "#000000", w: 2, a: [150, 50], b: [250, 150] };
    const text: PdfAnnot = { id: "t", t: "text", x: 150, y: 300, w: 100, h: 40, text: "hi", font: "Arial", size: 12, c: "#000000", bold: false, italic: false, align: "left" };
    await mount(project({ P1: [rect, text] }));
    await set({ tool: "eraser", eraserMode: "pixel" });
    drag([
      [150, 100],
      [250, 100],
      [200, 320],
    ]);
    expect(marks().map((a) => a.id)).toEqual(["r", "t"]);
    expect(kit.session.steps).toBe(0);
    await set({ eraserMode: "stroke" });
    drag([
      [150, 100],
      [250, 100],
      [200, 320],
    ]);
    expect(marks()).toEqual([]);
    expect(kit.session.steps).toBe(1);
  });

  it("rubbing out the page's only line leaves the page without marks, as the Whole eraser does", async () => {
    await mount(project({ P1: [line("a", 100)] }));
    await set({ tool: "eraser", eraserMode: "pixel" });
    drag([
      [80, 100],
      [200, 100],
      [320, 100],
    ]);
    expect(kit.session.steps).toBe(1);
    // no empty list left behind under the page's key (the model and the
    // loader never keep one)
    expect("P1" in kit.session.project.pdf!.annots).toBe(false);
  });

  it("a cancelled rub puts the line back and writes nothing", async () => {
    await mount(project({ P1: [line("a", 100)] }));
    await set({ tool: "eraser", eraserMode: "pixel" });
    kit.pointer("pointerdown", 200, 80);
    kit.pointer("pointermove", 200, 120);
    expect(marks()).toHaveLength(2);
    kit.pointer("pointercancel", 200, 120);
    expect(marks().map((a) => a.id)).toEqual(["a"]);
    expect(kit.session.steps).toBe(0);
  });
});

describe("the size circle", () => {
  const circle = (): FakeElement => kit.doc.body.querySelector(".ink-cursor")!;

  it("is the size on the page: 8 px for a 4 pt pen at zoom 2, 12 px after ] with the pointer resting, and follows a zoom", async () => {
    await mount();
    await set({ tool: "pen" });
    kit.view.setZoom(2);
    kit.pointer("pointermove", 100, 100);
    expect(circle().style.width).toBe("8px");
    kit.action("imgSizeUp");
    await kit.flush();
    expect(kit.ctx.tools.get().sizes.pen).toBe(6);
    expect(circle().style.width).toBe("12px");
    expect(circle().style.transform).toBe("translate(94px, 94px)");
    // a zoom with the pointer resting: the strip's layout event re-places it
    kit.view.setZoom(3);
    kit.view.emit("layout", undefined);
    expect(circle().style.width).toBe("18px");
    // the eraser shows its own size
    await set({ tool: "eraser" });
    expect(circle().style.width).toBe("48px");
  });

  it("listens for hover and layout only while a brush or the eraser is in hand", async () => {
    await mount();
    const moves = (): number => kit.view.el.listenerCount("pointermove");
    const layouts = (): number => kit.view.listeners("layout");
    const idleMoves = moves();
    const idleLayouts = layouts();
    await set({ tool: "pen" });
    expect([moves(), layouts()]).toEqual([idleMoves + 1, idleLayouts + 1]);
    expect(kit.view.el.listenerCount("pointerleave")).toBe(1);
    await set({ tool: "eraser" });
    expect([moves(), layouts()]).toEqual([idleMoves + 1, idleLayouts + 1]);
    await set({ tool: "select" });
    expect([moves(), layouts(), kit.view.el.listenerCount("pointerleave")]).toEqual([idleMoves, idleLayouts, 0]);
    // a shape has no brush size: the plain crosshair
    await set({ tool: "shape" });
    expect(moves()).toBe(idleMoves);
    // Fill forms mode takes it away too
    await set({ tool: "marker" });
    kit.pointer("pointermove", 100, 100);
    expect(circle().hidden).toBe(false);
    kit.ctx.mode.set("forms");
    await kit.flush();
    expect([moves(), circle().hidden]).toEqual([idleMoves, true]);
  });

  it("takes the pointer's place only while it shows, so a page never has no pointer", async () => {
    await mount();
    const ring = (): boolean => kit.view.el.classList.contains("pdfmk-ring");
    // the tool picked with the pointer resting: no circle yet, the crosshair stays
    await set({ tool: "pen" });
    expect([ring(), kit.view.el.classList.contains("pdfmk-cur-brush")]).toEqual([false, true]);
    kit.pointer("pointermove", 100, 100);
    expect([ring(), circle().hidden]).toEqual([true, false]);
    // off the strip: the circle goes, and the pointer comes back with it
    kit.pointer("pointerleave", 100, 100, {}, kit.view.el);
    expect([ring(), circle().hidden]).toEqual([false, true]);
    // another tool while the circle shows
    kit.pointer("pointermove", 100, 100);
    expect(ring()).toBe(true);
    await set({ tool: "select" });
    expect([ring(), circle().hidden]).toEqual([false, true]);
  });
});

describe("a press on the page strip's own scrollbar", () => {
  // The bar under the pages: every client point from y 500 down. A press on
  // it has the STRIP as its target, and the page continues behind it, so the
  // page maths alone would call it a press on page P1.
  const onBar = (_x: number, y: number): boolean => y >= 500;

  it("draws nothing with the Brush and takes no pointer; ten pixels higher it draws", async () => {
    await mount();
    await set({ tool: "pen" });
    kit.view.bar = onBar;
    const strip = kit.view.el as FakeElement;
    const down = kit.pointer("pointerdown", 200, 505, {}, strip);
    kit.pointer("pointermove", 320, 300, {}, strip);
    kit.pointer("pointerup", 320, 300, {}, strip);
    expect(marks()).toEqual([]);
    expect(down.defaultPrevented).toBe(false);
    expect(strip.captured.size).toBe(0);
    expect(kit.session.steps).toBe(0);

    drag([
      [200, 495],
      [320, 300],
      [340, 280],
    ]);
    expect(marks().map((m) => m.t)).toEqual(["ink"]);
  });

  it("places no text box with Text; ten pixels higher it does", async () => {
    await mount();
    await set({ tool: "text" });
    kit.view.bar = onBar;
    const strip = kit.view.el as FakeElement;
    const live = (): unknown => kit.view.overlay("P1")!.querySelector(".pdfmk-text-edit");
    kit.pointer("pointerdown", 200, 505, {}, strip);
    expect(live()).toBeNull();
    kit.pointer("pointerdown", 200, 495);
    expect(live()).not.toBeNull();
  });

  it("leaves a text box that is being typed in open; a press on the page beside it closes it into a mark", async () => {
    await mount();
    await set({ tool: "text" });
    kit.view.bar = onBar;
    const strip = kit.view.el as FakeElement;
    const live = (): FakeElement | null => kit.view.overlay("P1")!.querySelector(".pdfmk-text-edit") as unknown as FakeElement | null;
    kit.pointer("pointerdown", 200, 300);
    live()!.textContent = "Kept";
    kit.pointer("pointerdown", 420, 505, {}, strip);
    expect(live()).not.toBeNull();
    expect(marks()).toEqual([]);
    // the control: the same press ten pixels higher is a click away
    kit.pointer("pointerdown", 420, 495);
    expect(marks().map((m) => (m.t === "text" ? m.text : m.t))).toEqual(["Kept"]);
  });
});
