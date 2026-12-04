// What the Cut out shapes cost an editor that does not use them: nothing.
// The outline code, the shared gesture and the shape chooser are reached
// only through import(); each is mocked here with a factory that counts its
// one load and hands back the real module. A factory runs once per file, so
// this file holds only these tests, in this order (the counts accumulate).

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { DEFAULT_SETTINGS } from "../../../core/types";
import type { PdfToolId } from "../../types";
import { FakeElement, makeKit, project, showPages, type Kit } from "./testkit.test-util";

const loads = vi.hoisted(() => ({ outline: 0, gesture: 0, chooser: 0 }));
vi.mock("../../../core/cut-outline", async (orig) => {
  loads.outline++;
  return await orig();
});
vi.mock("../../../image/ink/cut-gesture", async (orig) => {
  loads.gesture++;
  return await orig();
});
vi.mock("../../../image/ink/cut-shape-panel", async (orig) => {
  loads.chooser++;
  return await orig();
});
vi.mock("../../../fonts", async () => (await import("./fonts-stand-in.test-util")).fontsStandIn());
vi.mock("../../../ui/toast", () => ({ toast: { error: () => {}, refuse: () => {}, info: () => {} } }));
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
const { setOutlineKit } = await import("./geom");
// Elements loads with the Cut out code: imported here first, so that load
// resolves inside settle()
await import("./elements");

/** pdf.js for pieces: every render resolves at once; samples read white */
function quietCutIo(): Parameters<typeof setCutIo>[0] {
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
      (c as any).getContext = () => ({ getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }) });
      return c as unknown as HTMLCanvasElement;
    },
  };
}

let kit: Kit;
let parts: { dispose(): void }[] = [];

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  await kit.flush();
}
async function mount(annots: PdfAnnot[] = []): Promise<void> {
  kit = makeKit(project({ P1: annots }));
  parts = [toolsPart(kit.ctx, kit.hosts), inspectorPart(kit.ctx, kit.hosts)];
  showPages(kit);
  await settle();
}
const setTool = async (tool: PdfToolId): Promise<void> => {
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
const piece = (id: string, x: number, y: number, extra: object = {}): PdfAnnot => ({ id, t: "cutout", x, y, w: 120, h: 40, src: "src", page: 0, cut: [30, 50, 120, 40], ...extra }) as PdfAnnot;
const fill = (id: string, of: string, extra: object = {}): PdfAnnot => ({ id, t: "cutfill", x: 30, y: 50, w: 120, h: 40, of, c: "#ffffff", ...extra }) as PdfAnnot;

beforeEach(() => {
  settingsStore.set({ ...DEFAULT_SETTINGS, pdfSignatures: [] });
  setCutIo(quietCutIo());
});
afterEach(() => {
  for (const p of parts) p.dispose();
  parts = [];
  setCutIo(null);
  setOutlineKit(null);
  vi.unstubAllGlobals();
});

describe("the Cut out shape code loads only when it is needed", () => {
  it("an editor that never picks Cut out loads none of the Cut out shape code", async () => {
    await mount([fill("f", "c"), piece("c", 300, 400)]);
    const tools: PdfToolId[] = ["select", "pen", "pencil", "marker", "eraser", "shape", "text", "whiteout", "highlight", "signature"];
    for (const t of tools) {
      await setTool(t);
      drag([
        [100, 100],
        [180, 140],
        [220, 170],
      ]);
      kit.keydown("Escape");
      kit.keydown("Enter");
      await settle();
    }
    expect(loads).toEqual({ outline: 0, gesture: 0, chooser: 0 });
  });

  it("a project whose cuts are all rectangles never loads the outline code", async () => {
    await mount([fill("f1", "c1"), piece("c1", 300, 400), fill("f2", "c2"), piece("c2", 100, 600)]);
    await setTool("select");
    expect((kit.view.overlay("P1") as unknown as FakeElement).querySelectorAll(".pdfmk-cutout")).toHaveLength(2);
    // selected, hit and moved
    drag([
      [360, 420],
      [380, 440],
      [400, 460],
    ]);
    await settle();
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: "c1" }]);
    expect(kit.session.steps).toBe(1);
    expect(loads.outline).toBe(0);
  });

  it("a project with one shaped piece loads the outline code once and nothing else", async () => {
    const shape = { k: "ellipse" };
    await mount([fill("f", "c", { shape }), piece("c", 300, 400, { shape })]);
    await settle();
    expect(loads).toEqual({ outline: 1, gesture: 0, chooser: 0 });
    const box = (kit.view.overlay("P1") as unknown as FakeElement).querySelector('[data-id="c"] .pdfmk-cutout__box')!;
    expect(box.style.clipPath).toMatch(/^path\(nonzero/);
  });

  it("picking Cut out loads the gesture and the shape chooser, once", async () => {
    await mount();
    await setTool("cutout");
    expect(loads).toEqual({ outline: 1, gesture: 1, chooser: 1 });
    expect(kit.view.el.classList.contains("pdfmk-cur-cross")).toBe(true);
    expect((kit.hosts.inspector as unknown as FakeElement).querySelectorAll(".ink-preset")).toHaveLength(4);
    await setTool("select");
    await setTool("cutout");
    expect(loads).toEqual({ outline: 1, gesture: 1, chooser: 1 });
  });
});
