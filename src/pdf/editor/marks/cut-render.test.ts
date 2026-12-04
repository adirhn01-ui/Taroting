/* eslint-disable @typescript-eslint/no-explicit-any */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CutShape, PdfElement } from "../../../core/types";
import * as cutOutline from "../../../core/cut-outline";
import type { PdfDoc, PdfEditorCtx } from "../../types";
import { CANVAS_MAX_AREA, CANVAS_MAX_SIDE } from "../../view/math";
import { capPieceScale, createCutRenderer, fairShare, fillSampleRect, modeColor, outlineMask, pieceBacking, pieceRenderTransform, setCutIo, type CutIo } from "./cut-render";
import { setOutlineKit } from "./geom";

describe("a piece's render transform", () => {
  it("stretches the cut onto the canvas", () => {
    expect(pieceRenderTransform([50, 60, 200, 100], 600, 200)).toEqual([3, 0, 0, 2, -150, -120]);
    expect(pieceRenderTransform([0, 0, 100, 50], 100, 100)).toEqual([1, 0, 0, 2, 0, 0]);
  });
});

describe("a piece's backing size", () => {
  it("is the frame at this zoom and device ratio", () => {
    expect(pieceBacking(100, 50, 2, 1.5, Infinity)).toEqual({ bw: 300, bh: 150 });
  });
  it("keeps the strip's caps: 8192 on a side, 16.7 MP in all", () => {
    const side = pieceBacking(10000, 100, 1, 1, Infinity);
    expect(side.bw).toBeLessThanOrEqual(CANVAS_MAX_SIDE);
    expect(side.bw).toBeGreaterThanOrEqual(8191);
    const area = pieceBacking(5000, 5000, 1, 1, Infinity);
    expect(area.bw * area.bh).toBeLessThanOrEqual(CANVAS_MAX_AREA);
    expect(area.bw).toBeGreaterThan(4000);
  });
  it("shrinks uniformly to what is left of the budget", () => {
    const b = pieceBacking(1000, 500, 1, 1, 125_000);
    expect(b.bw * b.bh).toBeLessThanOrEqual(125_000);
    expect(b.bw).toBe(500);
    expect(b.bh).toBe(250);
  });
  it("is never under 1 × 1", () => {
    expect(pieceBacking(1000, 500, 1, 1, 0)).toEqual({ bw: 1, bh: 1 });
    expect(pieceBacking(1000, 500, 1, 1, -5)).toEqual({ bw: 1, bh: 1 });
    expect(pieceBacking(0, 0, 1, 1, Infinity)).toEqual({ bw: 1, bh: 1 });
  });
});

describe("a piece kept to its page's sharpness", () => {
  it("a magnified piece: the page at the piece's scale fits the strip's canvas area", () => {
    // a 50 × 20 pt cut drawn 1200 × 480 (scale 24) from a Letter page
    const cut: [number, number, number, number] = [30, 40, 50, 20];
    const b = capPieceScale(1200, 480, cut, 612, 792);
    expect(612 * 792 * (b.bw / 50) * (b.bh / 20)).toBeLessThanOrEqual(CANVAS_MAX_AREA);
    // as large as the cap allows, the proportions kept
    expect(612 * 792 * ((b.bw + 1) / 50) * ((b.bh + 1) / 20)).toBeGreaterThan(CANVAS_MAX_AREA);
    expect(b.bw / b.bh).toBeCloseTo(1200 / 480, 1);
  });
  it("a piece under the cap comes back unchanged", () => {
    expect(capPieceScale(300, 150, [0, 10, 100, 50], 612, 792)).toEqual({ bw: 300, bh: 150 });
  });
  it("is never under 1 × 1", () => {
    expect(capPieceScale(8000, 3, [0, 0, 1, 1], 612, 792, 100)).toEqual({ bw: 1, bh: 1 });
  });
});

describe("a piece's share of the budget", () => {
  it("all of it when the pieces fit", () => {
    expect(fairShare({ bw: 400, bh: 300 }, 900_000, 1_000_000)).toEqual({ bw: 400, bh: 300 });
  });
  it("the same scale for every piece when they don't, the total within the room", () => {
    const a = fairShare({ bw: 4000, bh: 3000 }, 12_000_000 + 2_000_000, 7_000_000);
    const b = fairShare({ bw: 2000, bh: 1000 }, 12_000_000 + 2_000_000, 7_000_000);
    expect(a.bw / 4000).toBeCloseTo(b.bw / 2000, 3);
    expect(a.bh / 3000).toBeCloseTo(b.bh / 1000, 2);
    expect(a.bw * a.bh + b.bw * b.bh).toBeLessThanOrEqual(7_000_000);
  });
  it("is never under 1 × 1", () => {
    expect(fairShare({ bw: 400, bh: 300 }, 120_000, 0)).toEqual({ bw: 1, bh: 1 });
  });
});

describe("where a new cut's fill is sampled", () => {
  it("an interior region: grown by the margin on every side, the region left out", () => {
    // min side 100 → 8 pt
    const { rect, inner } = fillSampleRect([100, 200, 300, 100], 612, 792);
    expect(rect).toEqual([92, 192, 316, 116]);
    expect(inner).toEqual([100, 200, 300, 100]);
  });
  it("the margin is 3..12 pt", () => {
    expect(fillSampleRect([100, 100, 10, 10], 612, 792).rect).toEqual([97, 97, 16, 16]);
    expect(fillSampleRect([100, 100, 400, 400], 612, 792).rect).toEqual([88, 88, 424, 424]);
  });
  it("a region at the page's edge is clamped to the page", () => {
    const { rect, inner } = fillSampleRect([0, 700, 100, 92], 612, 792);
    expect(rect).toEqual([0, 693, 107, 99]);
    expect(inner).toEqual([0, 700, 100, 92]);
  });
  it("a whole-page region: the band just inside the edge counts", () => {
    const { rect, inner } = fillSampleRect([0, 0, 612, 792], 612, 792);
    expect(rect).toEqual([0, 0, 612, 792]);
    expect(inner).toEqual([12, 12, 588, 768]);
  });
});

describe("the page's own colour", () => {
  /** w × h px: rows of white, grey "text" and red, a black centre block */
  function image(): { data: Uint8ClampedArray; w: number; h: number } {
    const w = 20;
    const h = 20;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        // 14 rows white (70 %), 5 rows grey (25 %), 1 row red (5 %)
        const c = y < 14 ? [255, 255, 255] : y < 19 ? [128, 128, 128] : [220, 30, 30];
        // the excluded centre is black: counted, it would win
        const centre = x >= 4 && x < 16 && y >= 4 && y < 16;
        const [r, g, b] = centre ? [0, 0, 0] : c;
        data[i] = r!;
        data[i + 1] = g!;
        data[i + 2] = b!;
        data[i + 3] = 255;
      }
    }
    return { data, w, h };
  }

  it("is the most common colour outside the region, not the mean", () => {
    const { data, w, h } = image();
    // the region [5, 5, 10, 10] grown by 1 px covers the black block
    expect(modeColor(data, w, h, [5, 5, 10, 10])).toBe("#ffffff");
  });
  it("counts the excluded area when it is not left out (the black block wins)", () => {
    // a 20 × 20 picture whose black centre is the biggest single colour
    const w = 20;
    const h = 20;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const x = i % w;
      const y = Math.floor(i / w);
      const black = x >= 2 && x < 18 && y >= 2 && y < 18;
      const v = black ? 0 : 255;
      data.set([v, v, v, 255], i * 4);
    }
    expect(modeColor(data, w, h, [0, 0, 0, 0])).toBe("#000000");
    expect(modeColor(data, w, h, [3, 3, 14, 14])).toBe("#ffffff");
  });
  it("is the mean of the winning bin", () => {
    const data = new Uint8ClampedArray([240, 240, 240, 255, 242, 242, 242, 255, 10, 10, 10, 255]);
    expect(modeColor(data, 3, 1, [0, 0, 0, 0])).toBe("#f1f1f1");
  });
  it("null when every pixel is left out", () => {
    const { data, w, h } = image();
    expect(modeColor(data, w, h, [0, 0, 20, 20])).toBeNull();
  });
});

describe("the page's own colour around a shaped cut (0.9.7)", () => {
  afterEach(() => {
    setOutlineKit(null);
    setCutIo(null);
    vi.unstubAllGlobals();
  });

  /** RGBA of w × h px, each pixel's colour from `at(x, y)` */
  function paint(w: number, h: number, at: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray {
    const d = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) d.set(at(x, y), (y * w + x) * 4);
    return d;
  }
  const W = 30;
  const H = 20;
  // the box is x 3..27, y 3..17; an ellipse fills its middle
  const inEllipse = (x: number, y: number): boolean => ((x + 0.5 - 15) / 12) ** 2 + ((y + 0.5 - 10) / 7) ** 2 <= 1;
  const inBox = (x: number, y: number): boolean => x >= 3 && x < 27 && y >= 3 && y < 17;
  /** the margin: a grey and blue weave, a little more grey than blue */
  const greyAt = (x: number, y: number): boolean => (x * 7 + y * 13) % 20 < 11;

  it("modeColor with a mask counts every pixel the mask leaves out, the box's corners included", () => {
    // the margin is mostly grey; the box's corners (outside the ellipse) are
    // blue and the ellipse black: counted with the corners, blue wins
    const data = paint(W, H, (x, y) => (inEllipse(x, y) ? [0, 0, 0, 255] : inBox(x, y) ? [0, 0, 255, 255] : greyAt(x, y) ? [128, 128, 128, 255] : [0, 0, 255, 255]));
    const mask = paint(W, H, (x, y) => (inEllipse(x, y) ? [0, 0, 0, 255] : [0, 0, 0, 0]));
    expect(modeColor(data, W, H, [3, 3, 24, 14], mask)).toBe("#0000ff");
    // the rectangle rule leaves the whole box out: the margin's grey wins
    expect(modeColor(data, W, H, [3, 3, 24, 14])).toBe("#808080");
  });

  it("modeColor with a mask that covers everything is null", () => {
    const data = paint(W, H, () => [255, 255, 255, 255]);
    const all = paint(W, H, () => [0, 0, 0, 1]);
    expect(modeColor(data, W, H, [0, 0, 0, 0], all)).toBeNull();
  });

  /** a canvas whose 2D context records what is drawn on it */
  function recordingCanvas(read: Uint8ClampedArray | null = null, throws = false) {
    const calls: unknown[][] = [];
    const g = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 0,
      setTransform: (...a: unknown[]) => calls.push(["setTransform", ...a]),
      fill: (...a: unknown[]) => {
        if (throws) throw new Error("no fill here");
        calls.push(["fill", g.fillStyle, ...a]);
      },
      stroke: (...a: unknown[]) => calls.push(["stroke", g.strokeStyle, g.lineWidth, ...a]),
      getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: read ?? new Uint8ClampedArray(w * h * 4) }),
    };
    const canvas = { width: 0, height: 0, removed: false, getContext: () => g, remove() { canvas.removed = true; } };
    return { canvas, calls };
  }
  class FakePath {
    ops: unknown[][] = [];
    moveTo(...a: number[]): void { this.ops.push(["M", ...a]); }
    lineTo(...a: number[]): void { this.ops.push(["L", ...a]); }
    bezierCurveTo(...a: number[]): void { this.ops.push(["C", ...a]); }
    closePath(): void { this.ops.push(["Z"]); }
  }
  const tri: CutShape = { k: "polygon", p: cutOutline.encodeOutline(new Float64Array([0, 0, 1, 0, 0, 1]), 3) };

  it("outlineMask fills the outline with the fill rule and strokes it 2 px wide in sample space", () => {
    vi.stubGlobal("Path2D", FakePath);
    const { canvas, calls } = recordingCanvas();
    const s = 0.5;
    const out = outlineMask(cutOutline, canvas as unknown as HTMLCanvasElement, 40, 30, s, [90, 190, 80, 60], [100, 200, 60, 40], tri);
    expect(out).toBeInstanceOf(Uint8ClampedArray);
    expect(out!.length).toBe(40 * 30 * 4);
    expect(calls[0]).toEqual(["setTransform", s, 0, 0, s, -45, -95]);
    const fill = calls[1]!;
    expect(fill.slice(0, 1)).toEqual(["fill"]);
    expect(fill[1]).toBe("#000");
    expect(fill[3]).toBe("nonzero");
    // the outline in page space: the region's own corners
    expect((fill[2] as FakePath).ops).toEqual([["M", 100, 200], ["L", 160, 200], ["L", 100, 240], ["Z"]]);
    expect(calls[2]!.slice(0, 3)).toEqual(["stroke", "#000", 2 / s]);
    expect(calls[2]![3]).toBe(fill[2]);
    // freed
    expect([canvas.width, canvas.height, canvas.removed]).toEqual([0, 0, true]);
  });

  it("outlineMask is null without Path2D or when the context throws, and frees its canvas", () => {
    vi.stubGlobal("Path2D", undefined);
    const a = recordingCanvas();
    expect(outlineMask(cutOutline, a.canvas as unknown as HTMLCanvasElement, 40, 30, 1, [0, 0, 40, 30], [5, 5, 20, 20], tri)).toBeNull();
    expect(a.canvas.removed).toBe(true);
    vi.stubGlobal("Path2D", FakePath);
    const b = recordingCanvas(null, true);
    expect(outlineMask(cutOutline, b.canvas as unknown as HTMLCanvasElement, 40, 30, 1, [0, 0, 40, 30], [5, 5, 20, 20], tri)).toBeNull();
    expect([b.canvas.width, b.canvas.height, b.canvas.removed]).toEqual([0, 0, true]);
  });

  it("sampleFill with a shape counts the box's corners outside an ellipse; without one, today's answer", async () => {
    vi.stubGlobal("Path2D", FakePath);
    // a 300 × 200 page; the cut [100, 50, 100, 100]: margin 8, sample rect
    // [92, 42, 116, 116] at s = 1.379… → 160 × 160 px
    const region: [number, number, number, number] = [100, 50, 100, 100];
    const { rect } = fillSampleRect(region, 300, 200);
    const s = Math.min(2, 160 / Math.max(rect[2], rect[3]));
    const cw = Math.round(rect[2] * s);
    const ch = Math.round(rect[3] * s);
    const bx = (region[0] - rect[0]) * s;
    const by = (region[1] - rect[1]) * s;
    const bw = region[2] * s;
    const bh = region[3] * s;
    const ell = (x: number, y: number): boolean => ((x + 0.5 - bx - bw / 2) / (bw / 2)) ** 2 + ((y + 0.5 - by - bh / 2) / (bh / 2)) ** 2 <= 1;
    const box = (x: number, y: number): boolean => x >= bx && x < bx + bw && y >= by && y < by + bh;
    // the margin: grey on its left 70 %, blue on the rest; the box's corners blue, the ellipse black
    const page = paint(cw, ch, (x, y) => (ell(x, y) ? [0, 0, 0, 255] : box(x, y) ? [0, 0, 255, 255] : x < cw * 0.7 ? [128, 128, 128, 255] : [0, 0, 255, 255]));
    const mask = paint(cw, ch, (x, y) => (ell(x, y) ? [0, 0, 0, 255] : [0, 0, 0, 0]));
    let made = 0;
    const io: CutIo = {
      page: async () => ({
        getViewport: (o) => ({ width: 300 * o.scale, height: 200 * o.scale }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
        cleanup() {},
      }),
      disabled: async () => 7,
      dpr: () => 1,
      // the first canvas is the page sample, the second the outline's mask
      canvas: () => recordingCanvas(made++ % 2 === 0 ? page : mask).canvas as unknown as HTMLCanvasElement,
    };
    setCutIo(io);
    const r = createCutRenderer({} as PdfEditorCtx, () => {});
    const doc = { numPages: 1 } as PdfDoc;
    expect(await r.sampleFill(doc, 0, region)).toBe("#808080");
    expect(made).toBe(1);
    // a shape before the outline code is loaded: the rectangle rule
    made = 0;
    expect(await r.sampleFill(doc, 0, region, { k: "ellipse" })).toBe("#808080");
    expect(made).toBe(1);
    setOutlineKit(cutOutline);
    made = 0;
    expect(await r.sampleFill(doc, 0, region, { k: "ellipse" })).toBe("#0000ff");
    expect(made).toBe(2);
    r.dispose();
  });
});

describe("an element's thumbnail (0.9.7)", () => {
  afterEach(() => {
    setOutlineKit(null);
    setCutIo(null);
    vi.unstubAllGlobals();
  });

  /** a canvas whose 2D context records every call made on it */
  function recCanvas() {
    const calls: unknown[][] = [];
    const g: Record<string, unknown> = { globalCompositeOperation: "source-over" };
    for (const m of ["save", "restore", "setTransform", "translate", "rotate", "drawImage"]) g[m] = (...a: unknown[]) => calls.push([m, ...a]);
    g.fill = (...a: unknown[]) => calls.push(["fill", g.globalCompositeOperation, ...a]);
    const canvas = { width: 0, height: 0, className: "", removed: false, calls, getContext: () => g, remove() { canvas.removed = true; } };
    return canvas;
  }
  type Rec = ReturnType<typeof recCanvas>;
  class FakePath {
    ops: unknown[][] = [];
    moveTo(...a: number[]): void { this.ops.push(["M", ...a]); }
    lineTo(...a: number[]): void { this.ops.push(["L", ...a]); }
    bezierCurveTo(...a: number[]): void { this.ops.push(["C", ...a]); }
    closePath(): void { this.ops.push(["Z"]); }
  }

  /** pdf.js and canvases for a pageW × pageH page; every render is recorded */
  function rig(pageW = 600, pageH = 800, gate: Promise<void> | null = null) {
    const made: Rec[] = [];
    const renders: Record<string, any>[] = [];
    let cleaned = 0;
    const io: CutIo = {
      page: async () => ({
        getViewport: (o) => ({ width: pageW * o.scale, height: pageH * o.scale }),
        render: (o) => {
          renders.push(o);
          return { promise: gate ?? Promise.resolve(), cancel() {} };
        },
        cleanup: () => cleaned++,
      }),
      disabled: async () => 7,
      dpr: () => 1,
      canvas: () => {
        const c = recCanvas();
        made.push(c);
        return c as unknown as HTMLCanvasElement;
      },
    };
    setCutIo(io);
    const doc = { numPages: 3 } as PdfDoc;
    const docs = new Map([["S", doc]]);
    const ctx = { docs, session: { project: { pdf: { pages: [] } } }, view: { overlay: () => null, state: { get: () => ({ zoom: 1 }) } } } as unknown as PdfEditorCtx;
    return { r: createCutRenderer(ctx, () => {}), made, renders, docs, cleaned: () => cleaned };
  }
  const el = (extra: Partial<PdfElement> = {}): PdfElement => ({ id: "E", t: "pdf", src: "S", page: 2, cut: [30, 50, 120, 40], ...extra });

  it("thumb renders the cut through pieceRenderTransform at the fitted size", async () => {
    const { r, made, renders, cleaned } = rig();
    const c = (await r.thumb(el(), 160)) as unknown as Rec;
    // the longer side (120 pt) fills 160 px: 160 × 53
    expect([c.width, c.height]).toEqual([160, 53]);
    expect(renders).toHaveLength(1);
    expect(renders[0]!.transform).toEqual(pieceRenderTransform([30, 50, 120, 40], 160, 53));
    expect(renders[0]!.annotationMode).toBe(7);
    expect(renders[0]!.background).toBe("rgba(0,0,0,0)");
    expect(renders[0]!.canvas).toBe(c);
    expect(c.removed).toBe(false);
    // its page proxy is let go: no piece reads that page
    expect(cleaned()).toBe(1);
    expect(made).toHaveLength(1);
    r.dispose();
  });

  it("thumb clips a shaped element to its outline and turns it as its page was shown", async () => {
    vi.stubGlobal("Path2D", FakePath);
    setOutlineKit(cutOutline);
    const { r, made, renders } = rig();
    const tri: CutShape = { k: "polygon", p: cutOutline.encodeOutline(new Float64Array([0, 0, 1, 0, 0, 1]), 3) };
    // a tall cut (40 × 120 pt) on a page shown turned a quarter: drawn
    // upright at 33 × 100, then turned to 100 × 33
    const c = (await r.thumb(el({ cut: [30, 50, 40, 120], shape: tri, rot: 90 }), 100)) as unknown as Rec;
    const [drawn, turned] = made;
    expect(c).toBe(turned);
    expect(renders[0]!.canvas).toBe(drawn);
    expect(renders[0]!.transform).toEqual(pieceRenderTransform([30, 50, 40, 120], 33, 100));
    expect([turned!.width, turned!.height]).toEqual([100, 33]);
    const fill = drawn!.calls.find((x) => x[0] === "fill")!;
    expect(fill[1]).toBe("destination-in");
    expect((fill[2] as FakePath).ops).toEqual([["M", 0, 0], ["L", 33, 0], ["L", 0, 100], ["Z"]]);
    expect(fill[3]).toBe("nonzero");
    expect(turned!.calls).toEqual([
      ["translate", 50, 16.5],
      ["rotate", Math.PI / 2],
      ["drawImage", drawn, -16.5, -50],
    ]);
    // the first canvas is freed: only the turned one is handed out
    expect(drawn!.removed).toBe(true);
    expect(drawn!.width).toBe(0);
    r.dispose();
  });

  it("thumb caps the scale of a tiny cut on a big page", async () => {
    const { r, renders } = rig(14_400, 14_400);
    const cut: [number, number, number, number] = [10, 10, 2, 1];
    const c = (await r.thumb(el({ cut }), 160)) as unknown as Rec;
    const want = capPieceScale(160, 80, cut, 14_400, 14_400);
    expect(want.bw).toBeLessThan(160);
    expect([c.width, c.height]).toEqual([want.bw, want.bh]);
    expect(renders[0]!.transform).toEqual(pieceRenderTransform(cut, want.bw, want.bh));
    r.dispose();
  });

  it("thumb resolves null for a closed source, a page past the end, and after dispose", async () => {
    const { r, renders, docs } = rig();
    expect(await r.thumb(el({ src: "X" }), 160)).toBeNull();
    expect(await r.thumb(el({ page: 3 }), 160)).toBeNull();
    expect(renders).toHaveLength(0);
    // disposed while pdf.js answered: nothing handed out
    const late = r.thumb(el(), 160);
    r.dispose();
    expect(await late).toBeNull();
    expect(await r.thumb(el(), 160)).toBeNull();
    docs.clear();
  });

  it("thumb disposed while its page draws hands out nothing and frees the canvas", async () => {
    let open!: () => void;
    const { r, made, renders } = rig(600, 800, new Promise<void>((go) => (open = go)));
    const late = r.thumb(el(), 160);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    expect(renders).toHaveLength(1);
    r.dispose();
    open();
    expect(await late).toBeNull();
    expect(made[0]!.removed).toBe(true);
    expect(made[0]!.width).toBe(0);
  });
});

describe("the outline code stays out of this chunk", () => {
  it("cut-render.ts never imports cut-outline.ts: it reads it through geom.ts's kit", () => {
    const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "cut-render.ts"), "utf8");
    // no specifier of it at all: not static, not dynamic, not even a type
    expect(src).not.toMatch(/["'][^"']*cut-outline["']/);
    expect(src).toMatch(/\boutlineKit\(\)/);
  });
});
