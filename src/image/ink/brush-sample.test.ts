// The preset list's sample stroke (brush-sample.ts): its points, width rule,
// paper, and what it asks the canvas to paint (a recording context; node has
// no canvas, so Path2D is a stand-in that only counts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScratch } from "./paint";
import { paintBrushSample, sampleWidth, samplePaper, samplePoints, type SampleLook } from "./brush-sample";

describe("samplePoints", () => {
  it("is 24 points across the 96x24 box with the pressure rising then falling", () => {
    const pts = samplePoints();
    expect(pts.length).toBe(72);
    const xs = Array.from({ length: 24 }, (_, i) => pts[i * 3]!);
    const ps = Array.from({ length: 24 }, (_, i) => pts[i * 3 + 2]!);
    expect(xs[0]).toBeCloseTo(6, 5);
    expect(xs[23]).toBeCloseTo(90, 5);
    for (let i = 1; i < 24; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
    for (let i = 0; i < 24; i++) {
      const y = pts[i * 3 + 1]!;
      expect(y).toBeGreaterThanOrEqual(6 - 1e-5);
      expect(y).toBeLessThanOrEqual(18 + 1e-5);
    }
    expect(ps[0]).toBeCloseTo(0.35, 5);
    expect(ps[23]).toBeCloseTo(0.35, 5);
    for (let i = 1; i <= 11; i++) expect(ps[i]!).toBeGreaterThan(ps[i - 1]!);
    for (let i = 13; i < 24; i++) expect(ps[i]!).toBeLessThan(ps[i - 1]!);
    expect(Math.max(...ps)).toBeLessThanOrEqual(1);
  });
});

describe("sampleWidth", () => {
  it("grows with the size and never passes 14", () => {
    const sizes = [0.5, 1, 2, 4, 8, 16, 32, 64, 128, 1000];
    const ws = sizes.map(sampleWidth);
    for (let i = 1; i < ws.length; i++) expect(ws[i]!).toBeGreaterThanOrEqual(ws[i - 1]!);
    expect(ws[0]!).toBeGreaterThan(1.5);
    expect(ws[3]!).toBeLessThan(ws[6]!);
    expect(sampleWidth(1000)).toBe(14);
    expect(sampleWidth(1e9)).toBe(14);
    expect(sampleWidth(Number.NaN)).toBe(1.5);
    expect(sampleWidth(4)).toBeCloseTo(1.5 + 2.2 * Math.log2(5), 10);
  });
});

describe("samplePaper", () => {
  it("is dark under a very light ink and light otherwise", () => {
    expect(samplePaper("#ffffff")).toBe("#2a2a2a");
    expect(samplePaper("#ffff99")).toBe("#2a2a2a");
    expect(samplePaper("#000000")).toBe("#f4f4f4");
    expect(samplePaper("#ffd400")).toBe("#f4f4f4");
    expect(samplePaper("bogus")).toBe("#f4f4f4");
  });
});

/** A 2D context that records what it is asked to do. */
function recorder() {
  const calls: string[] = [];
  const g: Record<string, unknown> = {
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    canvas: { width: 0, height: 0 },
    setTransform: (...a: number[]) => calls.push(`setTransform ${a.join(",")}`),
    getTransform: () => ({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }),
    clearRect: () => calls.push("clearRect"),
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    fill: () => calls.push(`fill ${String(g.fillStyle)} a=${String(g.globalAlpha)} op=${String(g.globalCompositeOperation)}`),
    stroke: () => calls.push(`stroke ${String(g.strokeStyle)} a=${String(g.globalAlpha)} op=${String(g.globalCompositeOperation)}`),
    fillRect: () => calls.push(`fillRect ${String(g.fillStyle)} op=${String(g.globalCompositeOperation)}`),
    beginPath: () => {},
    arc: () => {},
    drawImage: () => calls.push(`drawImage a=${String(g.globalAlpha)} op=${String(g.globalCompositeOperation)}`),
  };
  return { g, calls };
}

class FakePath {
  moveTo(): void {}
  lineTo(): void {}
  closePath(): void {}
  quadraticCurveTo(): void {}
  bezierCurveTo(): void {}
  arc(): void {}
  arcTo(): void {}
  rect(): void {}
  ellipse(): void {}
}

describe("paintBrushSample", () => {
  beforeEach(() => vi.stubGlobal("Path2D", FakePath));
  afterEach(() => vi.unstubAllGlobals());

  const look = (over: Partial<SampleLook> = {}): SampleLook => ({
    kind: "pen",
    color: "#112233",
    size: 4,
    opacity: 1,
    pressure: "size",
    grain: true,
    ...over,
  });

  it("is a no-op without a 2D context", () => {
    const canvas = { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;
    expect(() => paintBrushSample(canvas, look(), 2, createScratch())).not.toThrow();
  });

  it("sizes the canvas to 96x24 CSS px times the dpr, paints the mark, then the paper under it", () => {
    const { g, calls } = recorder();
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    (g.canvas as { width: number }).width = 192;
    paintBrushSample(canvas, look(), 2, createScratch());
    expect([canvas.width, canvas.height]).toEqual([192, 48]);
    expect(calls).toContain("setTransform 2,0,0,2,0,0");
    const mark = calls.findIndex((c) => c.startsWith("fill #112233"));
    const paper = calls.findIndex((c) => c.startsWith("fillRect #f4f4f4 op=destination-over"));
    expect(mark).toBeGreaterThan(-1);
    expect(paper).toBeGreaterThan(mark);
    expect(calls[mark]).toBe("fill #112233 a=1 op=source-over");
  });

  it("paints the marker at its opacity, destination-over, before the paper", () => {
    const { g, calls } = recorder();
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    paintBrushSample(canvas, look({ kind: "marker", color: "#ffd400", opacity: 0.4, pressure: "off" }), 1, createScratch());
    const mark = calls.findIndex((c) => c.startsWith("stroke #ffd400"));
    expect(calls[mark]).toBe("stroke #ffd400 a=0.4 op=destination-over");
    expect(calls.findIndex((c) => c.startsWith("fillRect"))).toBeGreaterThan(mark);
  });

  it("fades by the mean pressure when the preset's pressure drives opacity", () => {
    const { g, calls } = recorder();
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    paintBrushSample(canvas, look({ pressure: "opacity", opacity: 1 }), 1, createScratch());
    const pts = samplePoints();
    let sum = 0;
    for (let i = 0; i < 24; i++) sum += pts[i * 3 + 2]!;
    const expected = 0.3 + 0.7 * (sum / 24);
    const mark = calls.find((c) => c.startsWith("fill #112233"))!;
    expect(Number(/a=([\d.]+)/.exec(mark)![1])).toBeCloseTo(expected, 6);
  });

  it("the PDF pencil (no grain) is one plain fill at its opacity, never through the scratch", () => {
    const { g, calls } = recorder();
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    const scratch = { get: vi.fn(() => { throw new Error("unused"); }), release: () => {} };
    paintBrushSample(canvas, look({ kind: "pencil", pressure: "off", opacity: 0.5, grain: false }), 1, scratch);
    expect(scratch.get).not.toHaveBeenCalled();
    expect(calls).toContain("fill #112233 a=0.5 op=source-over");
    expect(calls.some((c) => c.startsWith("drawImage"))).toBe(false);
  });

  it("the image pencil (grain) is cut by the grain in the scratch and composited once at its opacity", () => {
    // grainTile() builds its tile on an OffscreenCanvas, which node lacks.
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        width: number;
        height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return {
            createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: () => {},
          };
        }
      },
    );
    const { g, calls } = recorder();
    // deviceBox clips to the target: an empty target would paint nothing.
    (g.canvas as { width: number; height: number }).width = 96;
    (g.canvas as { width: number; height: number }).height = 24;
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    const sc = recorder();
    sc.g.canvas = { width: 200, height: 200 };
    sc.g.createPattern = () => ({ grain: true });
    const scratch = { get: vi.fn(() => sc.g as unknown as OffscreenCanvasRenderingContext2D), release: () => {} };
    paintBrushSample(canvas, look({ kind: "pencil", pressure: "off", opacity: 0.5, grain: true }), 1, scratch);
    expect(scratch.get).toHaveBeenCalledTimes(1);
    const fill = sc.calls.indexOf("fill #112233 a=1 op=source-over");
    const cut = sc.calls.findIndex((c) => c.startsWith("fillRect") && c.endsWith("op=destination-in"));
    expect(fill).toBeGreaterThan(-1);
    expect(cut).toBeGreaterThan(fill);
    // the cut is filled with the grain pattern (the last style the scratch took)
    expect(sc.g.fillStyle).toEqual({ grain: true });
    expect(calls.filter((c) => c.startsWith("drawImage"))).toEqual(["drawImage a=0.5 op=source-over"]);
    expect(calls.some((c) => c.startsWith("fill #112233"))).toBe(false);
  });

  it("an invalid colour paints black rather than whatever the context held", () => {
    const { g, calls } = recorder();
    const canvas = { width: 0, height: 0, getContext: () => g } as unknown as HTMLCanvasElement;
    paintBrushSample(canvas, look({ color: "red" }), 1, createScratch());
    expect(calls.some((c) => c.startsWith("fill #000000"))).toBe(true);
  });
});
