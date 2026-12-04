// The Elements shelf in the PDF editor, mounted with the real tool row,
// controller, mark layer and inspector against the fake DOM; pdf.js and
// canvases are faked through setCutIo, and the shelf's thumbnail observer is
// a fake whose callback is never called (no thumbnail is asked for here: the
// renderer's own thumb is tested in cut-render.test.ts).

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot, PdfCutout, PdfElement, ProjectFile } from "../../../core/types";
import { DEFAULT_SETTINGS, ELEMENTS_MAX } from "../../../core/types";
import { pageAnnots } from "../../model";
import { FakeElement, FakeEvent, makeKit, PAGE_H, project, showPages, type Kit } from "./testkit.test-util";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("../../../ui/toast", () => ({
  toast: {
    error: (m: string) => toasts.push(`error:${m}`),
    refuse: (m: string) => toasts.push(`refuse:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
  },
}));
vi.mock("../../../fonts", async () => (await import("./fonts-stand-in.test-util")).fontsStandIn());
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});
vi.mock("../../../image/ink/brush-sample", async (orig) => ({
  ...(await orig<typeof import("../../../image/ink/brush-sample")>()),
  paintBrushSample: () => {},
}));

const { settingsStore } = await import("../../../core/session");
const { toolsPart } = await import("../tools");
const { inspectorPart } = await import("../inspector");
const { setCutIo } = await import("./cut-render");
const { cutTarget } = await import("./cutout");
const { createMarkLayer } = await import("./layer");
const { ELEMENTS_FULL_NOTICE, ELEMENT_SOURCE_GONE, ELEMENT_PAGE_GONE, NOT_PLACED, makeKeep } = await import("./elements");
const { PASTE_STEP } = await import("./clipboard");
await import("../../../image/ink/cut-gesture");
await import("../../../core/cut-outline");
const { setOutlineKit } = await import("./geom");

/** pdf.js for pieces: every render resolves at once; samples read #f0f0f0 */
function fakeIo() {
  return {
    page: async () => ({
      getViewport: (o: { scale: number }) => ({ width: 612 * o.scale, height: 792 * o.scale }),
      render: () => ({ promise: Promise.resolve(), cancel() {} }),
      cleanup() {},
    }),
    disabled: async () => 0,
    dpr: () => 1,
    canvas: () => {
      const c = new FakeElement("canvas");
      (c as any).getContext = () => ({
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(0xf0) }),
      });
      return c as unknown as HTMLCanvasElement;
    },
  };
}

/** The thumbnail observer: it reports nothing by itself (see `report`). */
class FakeObserver {
  static made = 0;
  static last: FakeObserver | null = null;
  observed: unknown[] = [];
  constructor(readonly cb: (entries: unknown[]) => void) {
    FakeObserver.made++;
    FakeObserver.last = this;
  }
  observe(t: unknown): void {
    this.observed.push(t);
  }
  unobserve(): void {}
  disconnect(): void {}
  /** every observed tile on screen, 77 CSS px wide */
  report(): void {
    this.cb(this.observed.map((target) => ({ target, isIntersecting: true, boundingClientRect: { width: 77 } })));
  }
}

let kit: Kit;
let parts: { dispose(): void }[] = [];

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  await kit.flush();
}
/** The tool row and the inspector, as the shell mounts them. */
async function mount(p: ProjectFile = project()): Promise<void> {
  kit = makeKit(p);
  parts = [toolsPart(kit.ctx, kit.hosts), inspectorPart(kit.ctx, kit.hosts)];
  showPages(kit);
  await settle();
}
const setTool = async (tool: Parameters<Kit["ctx"]["tools"]["set"]>[0]["tool"]): Promise<void> => {
  kit.ctx.tools.update((s) => ({ ...s, tool }));
  await settle();
};
function drag(points: [number, number][]): void {
  const [first, ...rest] = points;
  kit.pointer("pointerdown", first![0], first![1]);
  for (const [x, y] of rest.slice(0, -1)) kit.pointer("pointermove", x, y);
  const last = rest[rest.length - 1] ?? first!;
  kit.pointer("pointerup", last[0], last[1]);
  kit.runFrames();
}
/** A rectangle cut of page 1 from (x0, y0) to (x1, y1) (client = page at zoom 1). */
async function cut(x0 = 100, y0 = 100, x1 = 300, y1 = 160): Promise<void> {
  drag([
    [x0, y0],
    [(x0 + x1) / 2, (y0 + y1) / 2],
    [x1, y1],
  ]);
  await settle();
}
const panel = (): FakeElement => kit.hosts.inspector as unknown as FakeElement;
const shelf = (): FakeElement | null => panel().querySelector(".elem-shelf");
const places = (): FakeElement[] => panel().querySelectorAll(".elem-shelf__place");
const marks = (key = "P1"): readonly PdfAnnot[] => pageAnnots(kit.session.project, key);
const cuts = (key = "P1"): PdfCutout[] => marks(key).filter((a): a is PdfCutout => a.t === "cutout");
const elements = (): readonly PdfElement[] => (kit.session.project.elements ?? []) as PdfElement[];
const el = (id: string, extra: Partial<PdfElement> = {}): PdfElement => ({ id, t: "pdf", src: "src", page: 0, cut: [30, 50, 120, 40], ...extra });
const withElements = (list: PdfElement[], p: ProjectFile = project()): ProjectFile => ({ ...p, elements: list });
/** The view's middle on screen is client (cx, cy). */
function viewCentre(cx: number, cy: number): void {
  (kit.view.el as any).getBoundingClientRect = () => ({ left: cx - 200, top: cy - 150, right: cx + 200, bottom: cy + 150, width: 400, height: 300, x: cx - 200, y: cy - 150 });
}

beforeEach(() => {
  toasts.length = 0;
  settingsStore.set({ ...DEFAULT_SETTINGS, pdfSignatures: [] });
  setCutIo(fakeIo() as any);
  FakeObserver.made = 0;
});
afterEach(() => {
  for (const p of parts) p.dispose();
  parts = [];
  setCutIo(null);
  setOutlineKit(null);
  vi.unstubAllGlobals();
});
// stubbed after makeKit's own stubs, each test
const observe = (): void => {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
};

describe("a cut keeps its element", () => {
  it("a cut adds its element in the same history step; one undo removes both", async () => {
    await mount();
    observe();
    await setTool("cutout");
    const before = kit.session.project;
    await cut();
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]).toBe(before);
    expect(before.elements).toBeUndefined();
    const [c] = cuts();
    expect(elements()).toEqual([{ id: expect.any(String), t: "pdf", src: "src", page: 0, cut: [100, 100, 200, 60] }]);
    expect(elements()[0]!.cut).toEqual(c!.cut);
    // the tile shows it
    expect(places()).toHaveLength(1);
    expect(places()[0]!.getAttribute("aria-description")).toBe("Rectangle, page 1");
  });

  it("a cut through cutTarget without keep lands exactly as before; with keep it keeps the element", async () => {
    kit = makeKit();
    const layer = createMarkLayer(kit.ctx);
    showPages(kit);
    await settle();
    const env = {
      ctx: kit.ctx,
      layer,
      zoom: () => 1,
      pt: (key: string, e: { clientX: number; clientY: number }) => kit.view.clientToPageOf(key, e.clientX, e.clientY),
      frame: (fn: () => void) => fn(),
    };
    const outline = { box: [100, 100, 200, 60] } as any;
    const plain = cutTarget(env, "P1", () => true, () => {}, [4, 6])!;
    plain.land(outline);
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(marks().map((a) => a.t)).toEqual(["cutfill", "cutout"]);
    expect("elements" in kit.session.project).toBe(false);
    const kept = cutTarget(env, "P2", () => true, () => {}, [4, 6], makeKeep(() => {}))!;
    kept.land(outline);
    await settle();
    expect(kit.session.steps).toBe(2);
    expect(marks("P2").map((a) => a.t)).toEqual(["cutfill", "cutout"]);
    expect(elements()).toHaveLength(1);
    expect(elements()[0]!.cut).toEqual([100, 100, 200, 60]);
    layer.dispose();
  });

  it("deleting the piece leaves the element", async () => {
    await mount();
    observe();
    await setTool("cutout");
    await cut();
    const id = elements()[0]!.id;
    kit.action("delete");
    await settle();
    expect(cuts()).toHaveLength(0);
    expect(elements().map((e) => e.id)).toEqual([id]);
    expect(places()).toHaveLength(1);
  });

  it("paste and duplicate add no element", async () => {
    await mount();
    observe();
    await setTool("cutout");
    await cut();
    kit.action("copy");
    kit.action("paste");
    await settle();
    kit.action("duplicate");
    await settle();
    expect(cuts()).toHaveLength(3);
    expect(elements()).toHaveLength(1);
  });

  it("the 101st cut shows the notice once and keeps 100", async () => {
    const full = Array.from({ length: ELEMENTS_MAX }, (_, i) => el(`E${i}`, { cut: [i, 1, 10, 10] }));
    await mount(withElements(full));
    observe();
    await setTool("cutout");
    await cut();
    expect(elements()).toHaveLength(ELEMENTS_MAX);
    expect(elements()[0]!.id).toBe("E1");
    expect(toasts).toEqual([`info:${ELEMENTS_FULL_NOTICE}`]);
    await cut(100, 300, 250, 360);
    expect(elements()).toHaveLength(ELEMENTS_MAX);
    expect(elements()[0]!.id).toBe("E2");
    expect(toasts).toEqual([`info:${ELEMENTS_FULL_NOTICE}`]);
  });
});

describe("the shelf follows the tool", () => {
  it("no shelf node exists before Cut out is picked; it appears with the tool and goes with another tool", async () => {
    await mount(withElements([el("E1")]));
    observe();
    for (const t of ["select", "pen", "shape", "text", "whiteout", "highlight"] as const) {
      await setTool(t);
      expect(shelf()).toBeNull();
    }
    expect(FakeObserver.made).toBe(0);
    await setTool("cutout");
    expect(shelf()).not.toBeNull();
    expect(places()).toHaveLength(1);
    expect(FakeObserver.made).toBe(1);
    await setTool("select");
    expect(shelf()).toBeNull();
    await setTool("cutout");
    expect(shelf()).not.toBeNull();
  });

  it("the shelf is the panel's last child after the panel rebuilds for a selected piece", async () => {
    await mount();
    observe();
    await setTool("cutout");
    const body = panel().querySelector(".insp-body");
    expect(panel().children.at(-1)).toBe(shelf());
    await cut();
    // the panel above now shows the piece's own settings
    expect(kit.ctx.selection.get()).toHaveLength(1);
    expect(panel().querySelector(".insp-body")).toBe(body);
    expect(panel().children.at(-1)).toBe(shelf());
    expect(panel().children.filter((c) => c.classList.contains("elem-shelf"))).toHaveLength(1);
  });

  it("the shelf is gone in Fill forms mode and back after it", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    expect(shelf()).not.toBeNull();
    kit.ctx.mode.set("forms");
    await settle();
    expect(shelf()).toBeNull();
    kit.ctx.mode.set("annotate");
    await settle();
    expect(shelf()).not.toBeNull();
    expect(places()).toHaveLength(1);
  });

  it("disposing the editor removes the shelf", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    expect(shelf()).not.toBeNull();
    for (const p of parts) p.dispose();
    parts = [];
    expect(shelf()).toBeNull();
  });
});

describe("thumbnails", () => {
  it("a tile on screen is drawn by the cut renderer, the cut fitted into the tile", async () => {
    const renders: Record<string, any>[] = [];
    const io = fakeIo();
    const page = await io.page();
    setCutIo({ ...io, page: async () => ({ ...page, render: (o: Record<string, any>) => (renders.push(o), page.render()) }) } as any);
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    expect(renders).toHaveLength(0);
    FakeObserver.last!.report();
    await settle();
    // 120 × 40 pt into 77 px: 77 × 26
    expect(renders).toHaveLength(1);
    expect(renders[0]!.transform).toEqual([77 / 120, 0, 0, 26 / 40, -30 * (77 / 120), -50 * (26 / 40)]);
    const c = places()[0]!.querySelector("canvas");
    expect(c).toBe(renders[0]!.canvas);
    expect([c!.width, c!.height]).toEqual([77, 26]);
  });
});

describe("placing", () => {
  it("click places a piece on the page under the view centre, selected, one undo removes it", async () => {
    const shape = { k: "ellipse" as const };
    await mount(withElements([el("E1", { shape })]));
    observe();
    await setTool("cutout");
    // the middle of the view is page 2's (306, 400)
    viewCentre(306, PAGE_H + 400);
    const before = kit.session.project;
    places()[0]!.click();
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]).toBe(before);
    expect(cuts("P1")).toHaveLength(0);
    const [c] = cuts("P2");
    expect(c).toMatchObject({ x: 246, y: 380, w: 120, h: 40, src: "src", page: 0, cut: [30, 50, 120, 40], shape });
    expect(c!.id).not.toBe("E1");
    expect(kit.ctx.selection.get()).toEqual([{ key: "P2", id: c!.id }]);
    expect(kit.ctx.tools.get().tool).toBe("cutout");
    // a placed piece is the same element: none added
    expect(elements().map((e) => e.id)).toEqual(["E1"]);
  });

  it("a placed piece has no cut fill", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    viewCentre(306, 400);
    places()[0]!.click();
    expect(marks().map((a) => a.t)).toEqual(["cutout"]);
  });

  it("a click between pages lands in the middle of the current page", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    viewCentre(-50, 400);
    kit.view.state.set({ ...kit.view.state.get(), current: 1 });
    places()[0]!.click();
    expect(cuts("P2")[0]).toMatchObject({ x: 306 - 60, y: 396 - 20 });
  });

  it("a second click places the next copy one PASTE_STEP further on screen; any other edit in between starts again", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    viewCentre(306, 400);
    places()[0]!.click();
    places()[0]!.click();
    places()[0]!.click();
    expect(cuts().map((a) => [a.x, a.y])).toEqual([
      [246, 380],
      [246 + PASTE_STEP, 380 + PASTE_STEP],
      [246 + 2 * PASTE_STEP, 380 + 2 * PASTE_STEP],
    ]);
    // another edit: the next copy starts again where the first landed
    kit.action("delete");
    await settle();
    places()[0]!.click();
    expect(cuts().map((a) => [a.x, a.y])).toEqual([
      [246, 380],
      [246 + PASTE_STEP, 380 + PASTE_STEP],
      [246, 380],
    ]);
  });

  it("the copy step follows the screen on a turned page", async () => {
    const p = project();
    const turned = { ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.map((pg) => ({ ...pg, rotate: 90 as const })) } };
    await mount(withElements([el("E1", { rot: 90 })], turned));
    observe();
    await setTool("cutout");
    viewCentre(306, 400);
    places()[0]!.click();
    places()[0]!.click();
    const [a, b] = cuts();
    // turned the same as when cut: upright, and one step right-down on screen is (+10, -10) on the page
    expect("r" in a!).toBe(false);
    expect([b!.x - a!.x, b!.y - a!.y]).toEqual([PASTE_STEP, -PASTE_STEP]);
  });

  it("a click cancels an open polygon draft", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    kit.ctx.tools.update((s) => ({ ...s, cutShape: "polygon" }));
    await settle();
    for (const [x, y, t] of [
      [100, 500, 0],
      [300, 510, 1000],
      [280, 600, 2000],
    ] as const) {
      kit.pointer("pointerdown", x, y, { timeStamp: t });
      kit.pointer("pointerup", x, y, { timeStamp: t + 50 });
    }
    kit.runFrames();
    const overlay = kit.view.overlay("P1") as unknown as FakeElement;
    expect(overlay.querySelectorAll(".pdfmk-marquee")).toHaveLength(1);
    viewCentre(306, 200);
    places()[0]!.click();
    expect(overlay.querySelectorAll(".pdfmk-marquee")).toHaveLength(0);
    // Enter no longer closes anything: only the placement was made
    kit.keydown("Enter");
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(cuts()).toHaveLength(1);
    expect(marks().some((a) => a.t === "cutfill")).toBe(false);
  });

  it("a drop lands centred on the release point; a drop off the pages, past the strip's edge or after Escape places nothing", async () => {
    await mount(withElements([el("E1")]));
    observe();
    await setTool("cutout");
    const win = window as unknown as FakeElement;
    const ev = (type: string, x: number, y: number) => new FakeEvent(type, { clientX: x, clientY: y, pointerId: 1, pointerType: "mouse", button: 0 });
    // the strip shows client x 0-500 of both pages; the page is 612 wide
    (kit.view.el as any).getBoundingClientRect = () => ({ left: 0, top: 0, right: 500, bottom: 2 * PAGE_H, width: 500, height: 2 * PAGE_H, x: 0, y: 0 });
    // over page 2 at (200, 300): released there
    places()[0]!.dispatchEvent(ev("pointerdown", 700, 40));
    win.dispatchEvent(ev("pointermove", 600, 200));
    win.dispatchEvent(ev("pointermove", 200, PAGE_H + 300));
    win.dispatchEvent(ev("pointerup", 200, PAGE_H + 300));
    expect(kit.session.steps).toBe(1);
    expect(cuts("P2")[0]).toMatchObject({ x: 140, y: 280, w: 120, h: 40 });
    // released beside the pages (the panel): nothing
    places()[0]!.dispatchEvent(ev("pointerdown", 700, 40));
    win.dispatchEvent(ev("pointermove", 650, 100));
    win.dispatchEvent(ev("pointerup", 700, 100));
    // released past the strip's edge, over a part of page 1 out of sight: nothing
    places()[0]!.dispatchEvent(ev("pointerdown", 700, 40));
    win.dispatchEvent(ev("pointermove", 560, 100));
    win.dispatchEvent(ev("pointerup", 560, 100));
    expect(kit.session.steps).toBe(1);
    // Escape mid-drag: nothing, even released over a page
    places()[0]!.dispatchEvent(ev("pointerdown", 700, 40));
    win.dispatchEvent(ev("pointermove", 300, 300));
    const esc = new FakeEvent("keydown", { key: "Escape" });
    win.dispatchEvent(esc);
    win.dispatchEvent(ev("pointerup", 300, 300));
    expect(kit.session.steps).toBe(1);
    expect(cuts("P1")).toHaveLength(0);
    // the drop is not a "next copy": a click lands at the view's middle
    viewCentre(306, 400);
    places()[0]!.click(0);
    expect(cuts("P1")[0]).toMatchObject({ x: 246, y: 380 });
  });

  it("a tile whose source is not open refuses with the toast and places nothing", async () => {
    await mount(withElements([el("E1")]));
    observe();
    (kit.ctx.docs as Map<string, unknown>).delete("src");
    await setTool("cutout");
    const b = places()[0]!;
    expect(b.getAttribute("aria-disabled")).toBe("true");
    expect(b.title).toBe(ELEMENT_SOURCE_GONE);
    viewCentre(306, 400);
    b.click();
    expect(kit.session.steps).toBe(0);
    expect(toasts).toEqual([`refuse:${ELEMENT_SOURCE_GONE}${NOT_PLACED}`]);
    expect(toasts[0]).toBe("refuse:The PDF this element comes from can't be opened, so it wasn't placed.");
  });

  it("a tile whose page is past the end of its PDF refuses with its own toast", async () => {
    await mount(withElements([el("E1", { page: 1 })]));
    observe();
    (kit.ctx.docs.get("src") as { numPages: number }).numPages = 1;
    await setTool("cutout");
    const b = places()[0]!;
    expect(b.title).toBe(ELEMENT_PAGE_GONE);
    viewCentre(306, 400);
    b.click();
    expect(kit.session.steps).toBe(0);
    expect(toasts).toEqual(["refuse:The page this element comes from is no longer in its PDF, so it wasn't placed."]);
  });

  it("a tile names the first page showing its source page, or says it was removed", async () => {
    await mount(withElements([el("E1", { page: 1, shape: { k: "ellipse" } }), el("E2", { page: 0 })]));
    observe();
    await setTool("cutout");
    // newest first
    expect(places().map((b) => b.getAttribute("aria-description"))).toEqual(["Rectangle, page 1", "Ellipse, page 2"]);
    kit.session.commit((p) => ({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.slice(1) } }));
    await settle();
    expect(places().map((b) => b.getAttribute("aria-description"))).toEqual(["Rectangle, from a removed page", "Ellipse, page 1"]);
  });
});

describe("removing", () => {
  it("Remove element and Clear all are one undo step each", async () => {
    await mount(withElements([el("E1"), el("E2", { cut: [1, 2, 3, 4] }), el("E3", { cut: [5, 6, 7, 8] })]));
    observe();
    await setTool("cutout");
    expect(places()).toHaveLength(3);
    // the middle tile (E2)
    const removes = panel().querySelectorAll(".elem-shelf__remove");
    removes[1]!.click();
    await settle();
    expect(kit.session.steps).toBe(1);
    expect(elements().map((e) => e.id)).toEqual(["E1", "E3"]);
    expect(places()).toHaveLength(2);
    panel().querySelector(".elem-shelf__clear")!.click();
    await settle();
    expect(kit.session.steps).toBe(2);
    expect("elements" in kit.session.project).toBe(false);
    expect(kit.session.history[1]!.elements!.map((e) => e.id)).toEqual(["E1", "E3"]);
    expect(places()).toHaveLength(0);
    expect(panel().querySelector(".elem-shelf__empty")).not.toBeNull();
  });
});
