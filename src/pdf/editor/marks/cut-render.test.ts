import { describe, expect, it } from "vitest";
import { CANVAS_MAX_AREA, CANVAS_MAX_SIDE } from "../../view/math";
import { capPieceScale, fairShare, fillSampleRect, modeColor, pieceBacking, pieceRenderTransform } from "./cut-render";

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
