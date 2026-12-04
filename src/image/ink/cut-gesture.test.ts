// The Cut out draft (cut-gesture.ts CutDraft): every rule of how the four
// shapes are made, without a DOM. The target is 300 × 200 (not square) and
// most presses are away from 0, so a mixed-up axis or a lost offset shows.

import { describe, expect, it } from "vitest";
import { LASSO_TOLERANCE_CSS, outlineFromPoints } from "../../core/cut-outline";
import { cutShapePoints } from "../../core/cut-shape";
import type { CutShapeKind } from "../../core/types";
import { CutDraft, DOUBLE_MS, LASSO_RAW_MAX } from "./cut-gesture";

const W = 300;
const H = 200;

/** press at a, pointer to b, let go at b (perCss 1 unless given). */
function drag(kind: CutShapeKind, a: [number, number], b: [number, number], shift = false, per = 1): CutDraft {
  const d = new CutDraft(kind, W, H);
  d.down(a[0], a[1], 0, per, false);
  d.move((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, shift, per);
  expect(d.up(b[0], b[1], 10, shift, per)).toBe("done");
  return d;
}

/** a lasso through the given points, let go at the last one */
function lasso(pts: [number, number][], per = 1, w = W, h = H): CutDraft {
  const d = new CutDraft("lasso", w, h);
  d.down(pts[0]![0], pts[0]![1], 0, per, false);
  for (const p of pts.slice(1)) d.move(p[0], p[1], false, per);
  const last = pts[pts.length - 1]!;
  expect(d.up(last[0], last[1], 99, false, per)).toBe("done");
  return d;
}

const circle = (cx: number, cy: number, r: number, n: number, noise = 0): [number, number][] =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * 2 * Math.PI;
    const rr = r + noise * Math.sin(i * 7.3);
    return [cx + rr * Math.cos(a), cy + rr * Math.sin(a)];
  });

/** one click (press, release at the same spot) at time t */
function click(d: CutDraft, x: number, y: number, t: number, per = 1, touch = false): string {
  d.down(x, y, t, per, touch);
  return d.up(x, y, t, false, per);
}

/** a polygon with these corners, clicked a second apart */
function polygon(corners: [number, number][], per = 1): CutDraft {
  const d = new CutDraft("polygon", W, H);
  corners.forEach(([x, y], i) => expect(click(d, x, y, i * 1000, per)).toBe("open"));
  return d;
}

describe("CutDraft — rectangle and ellipse", () => {
  it("rectangle: drag gives the clamped box; Shift gives a square from the press corner, kept square when clamped", () => {
    expect(drag("rect", [50, 40], [130, 100]).result(1)).toEqual({ box: [50, 40, 80, 60] });
    // dragged up and left: the box is still x, y, w, h
    expect(drag("rect", [100, 100], [20, 60]).result(1)).toEqual({ box: [20, 60, 80, 40] });
    // off the target: follows its edge
    expect(drag("rect", [250, 150], [400, 300]).result(1)).toEqual({ box: [250, 150, 50, 50] });
    // Shift: the longer side wins, from the press corner
    expect(drag("rect", [50, 40], [130, 70], true).result(1)).toEqual({ box: [50, 40, 80, 80] });
    // Shift near the right edge: 100 tall wanted, 40 wide is all there is
    expect(drag("rect", [260, 100], [290, 400], true).result(1)).toEqual({ box: [260, 100, 40, 40] });
    // Shift towards the left edge
    expect(drag("rect", [30, 100], [-50, 120], true).result(1)).toEqual({ box: [0, 100, 30, 30] });
    // Shift read on the last move / the release, not kept from the press
    const d = new CutDraft("rect", W, H);
    d.down(50, 40, 0, 1, false);
    d.move(130, 70, true, 1);
    d.up(130, 70, 5, false, 1);
    expect(d.result(1)).toEqual({ box: [50, 40, 80, 30] });
  });

  it("ellipse: same box, shape ellipse; Shift a circle", () => {
    expect(drag("ellipse", [50, 40], [130, 100]).result(1)).toEqual({ box: [50, 40, 80, 60], shape: { k: "ellipse" } });
    expect(drag("ellipse", [50, 40], [130, 70], true).result(1)).toEqual({ box: [50, 40, 80, 80], shape: { k: "ellipse" } });
    expect(drag("ellipse", [260, 100], [290, 400], true).result(1)).toEqual({ box: [260, 100, 40, 40], shape: { k: "ellipse" } });
  });

  it("a drag under CUT_MIN_CSS on a side cuts nothing", () => {
    expect(drag("rect", [10, 10], [13, 80]).result(1)).toBeNull();
    expect(drag("ellipse", [10, 10], [80, 13.9]).result(1)).toBeNull();
    expect(drag("rect", [10, 10], [14, 14]).result(1)).toEqual({ box: [10, 10, 4, 4] });
  });

  it("the minimum follows perCss (4 CSS px at any zoom)", () => {
    // 3 units across: 3 CSS px at 100 % (too small), 6 CSS px at 200 %
    expect(drag("rect", [10, 10], [13, 80], false, 1).result(1)).toBeNull();
    expect(drag("rect", [10, 10], [13, 80], false, 0.5).result(0.5)).toEqual({ box: [10, 10, 3, 70] });
    // zoomed out to 50 %: 6 units is only 3 CSS px
    expect(drag("rect", [10, 10], [16, 80], false, 2).result(2)).toBeNull();
  });

  it("Escape during a rectangle drag drops it; later move and up do nothing", () => {
    const d = new CutDraft("rect", W, H);
    d.down(50, 40, 0, 1, false);
    d.move(120, 90, false, 1);
    expect(d.key("Escape", false)).toBe("dropped");
    d.move(150, 120, false, 1);
    expect(d.up(150, 120, 5, false, 1)).toBe("dropped");
    expect(d.result(1)).toBeNull();
    expect(d.preview(1)).toEqual({ path: "", guide: null, first: null });
    // other keys during a drag are not the draft's (Ctrl+Z still undoes behind it)
    const e = new CutDraft("rect", W, H);
    e.down(50, 40, 0, 1, false);
    expect(e.key("Backspace", false)).toBeNull();
    expect(e.key("z", true)).toBeNull();
    expect(e.key("Enter", false)).toBeNull();
  });

  it("the preview is the dashed box or ellipse as it stands", () => {
    const d = new CutDraft("rect", W, H);
    d.down(50, 40, 0, 1, false);
    d.move(130.456, 100, false, 1);
    expect(d.preview(1)).toEqual({ path: "M50 40L130.46 40L130.46 100L50 100Z", guide: null, first: null });
    const e = new CutDraft("ellipse", W, H);
    e.down(50, 40, 0, 1, false);
    e.move(130, 100, false, 1);
    expect(e.preview(1).path).toMatch(/^M130 70C/);
  });
});

describe("CutDraft — lasso", () => {
  it("lasso: samples closer than LASSO_SPACING_CSS are dropped", () => {
    const d = new CutDraft("lasso", W, H);
    d.down(10, 10, 0, 1, false);
    d.move(10.6, 10, false, 1); // 0.6 CSS px: dropped
    d.move(11.2, 10, false, 1); // 1.2 from the last kept: kept
    d.move(11.9, 10, false, 1); // 0.7: dropped
    expect(d.preview(1).path).toBe("M10 10L11.2 10");
    // zoomed out to 50 %: 1 CSS px is 2 units
    const e = new CutDraft("lasso", W, H);
    e.down(10, 10, 0, 2, false);
    e.move(11.5, 10, false, 2);
    e.move(12.1, 10, false, 2);
    expect(e.preview(2).path).toBe("M10 10L12.1 10");
  });

  it("lasso: release closes the ring and thins it with 0.75 CSS px", () => {
    // samples ~5 units apart: every one is kept at either zoom
    const pts = circle(150, 100, 80, 100, 1.5);
    const flat = pts.flat();
    for (const per of [1, 2]) {
      const o = lasso(pts, per).result(per)!;
      const want = outlineFromPoints("lasso", flat, pts.length, LASSO_TOLERANCE_CSS * per)!;
      expect(o).toEqual(want);
      expect(o.shape?.k).toBe("lasso");
    }
    // the tolerance really moved with the zoom: fewer points at 2
    expect(cutShapePoints(lasso(pts, 2).result(2)!.shape)).toBeLessThan(cutShapePoints(lasso(pts, 1).result(1)!.shape));
  });

  it("lasso: the same hand movement at two zooms gives the same number of points", () => {
    // the same screen path, 2000 samples, mapped at 100 % and at 50 %
    const screen = circle(400, 400, 300, 2000, 2);
    const counts = [1, 2].map((per) => {
      const o = lasso(screen.map(([x, y]) => [x * per, y * per] as [number, number]), per, 2000, 2000).result(per)!;
      return cutShapePoints(o.shape);
    });
    expect(counts[0]).toBeGreaterThan(10);
    expect(counts[1]).toBe(counts[0]);
  });

  it("lasso: points outside the target are clamped to its edge", () => {
    const o = lasso(circle(20, 20, 60, 120)).result(1)!;
    expect(o.box[0]).toBe(0);
    expect(o.box[1]).toBe(0);
    expect(o.box[0] + o.box[2]).toBeLessThanOrEqual(80);
    // the far edge of a circle round the corner
    const p = lasso(circle(280, 190, 60, 120)).result(1)!;
    expect(p.box[0] + p.box[2]).toBe(W);
    expect(p.box[1] + p.box[3]).toBe(H);
  });

  it("lasso: a back-and-forth line cuts nothing", () => {
    const pts: [number, number][] = [];
    for (let x = 10; x <= 200; x += 2) pts.push([x, 100 + 0.5 * Math.sin(x)]);
    for (let x = 200; x >= 10; x -= 2) pts.push([x, 100 - 0.5 * Math.sin(x)]);
    expect(lasso(pts).result(1)).toBeNull();
    // the same length drawn as a loop cuts
    expect(lasso(circle(150, 100, 40, 100)).result(1)).not.toBeNull();
  });

  it("lasso: the raw buffer halves at LASSO_RAW_MAX and keeps going", () => {
    const d = new CutDraft("lasso", 1e6, 1e6);
    d.down(0, 500, 0, 1, false);
    const total = LASSO_RAW_MAX + 4000;
    for (let i = 1; i < total; i++) d.move(i * 1.5, 500 + 300 * Math.sin(i / 500), false, 1);
    const path = d.preview(1).path;
    const segs = path.split("L").length - 1;
    // halved once to 32768, then about every other later sample (1.5 apart,
    // the spacing now 2)
    expect(segs).toBeGreaterThan(LASSO_RAW_MAX / 2);
    expect(segs).toBeLessThan(LASSO_RAW_MAX / 2 + 4000);
    expect(path.startsWith("M0 500L3 ")).toBe(true); // every other early sample left
    expect(d.up(total * 1.5, 500, 1, false, 1)).toBe("done");
    expect(d.result(1)).not.toBeNull();
  });
});

describe("CutDraft — polygon", () => {
  it("polygon: a corner is taken on release, at the release point", () => {
    const d = new CutDraft("polygon", W, H);
    expect(d.down(10, 10, 0, 1, false)).toBe("drawing");
    d.move(25, 18, false, 1);
    // while pressed, the coming corner follows the pointer
    expect(d.preview(1).first).toEqual({ x: 25, y: 18, hot: false });
    expect(d.up(30, 20, 5, false, 1)).toBe("open");
    expect(d.preview(1).path).toBe("M30 20");
    // a release off the target lands on its edge
    d.down(200, 50, 2000, 1, false);
    expect(d.up(500, 50, 2005, false, 1)).toBe("open");
    expect(d.preview(1).path).toBe("M30 20L300 50");
  });

  it("polygon: release near the first corner closes with 3 or more corners, is ignored with fewer", () => {
    const two = polygon([
      [10, 10],
      [100, 10],
    ]);
    expect(click(two, 14, 13, 5000)).toBe("open");
    expect(two.preview(1).path).toBe("M10 10L100 10");
    const three = polygon([
      [10, 10],
      [100, 10],
      [100, 100],
    ]);
    expect(click(three, 14, 13, 5000)).toBe("done"); // 5 CSS px from the first
    const o = three.result(1)!;
    expect(o.box).toEqual([10, 10, 90, 90]);
    expect(o.shape?.k).toBe("polygon");
    expect(cutShapePoints(o.shape)).toBe(3);
    // 9 CSS px away is a fourth corner
    const far = polygon([
      [10, 10],
      [100, 10],
      [100, 100],
    ]);
    expect(click(far, 19, 10, 5000)).toBe("open");
    // at 50 % the same 9 units are 4.5 CSS px: it closes
    const zoomed = polygon(
      [
        [10, 10],
        [100, 10],
        [100, 100],
      ],
      2,
    );
    expect(click(zoomed, 19, 10, 5000, 2)).toBe("done");
  });

  it("polygon: double-click closes without adding a corner; slow second click adds one", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
    ]);
    expect(click(d, 100, 100, 2000)).toBe("open"); // third corner
    expect(click(d, 102, 103, 2000 + DOUBLE_MS - 100)).toBe("done");
    expect(cutShapePoints(d.result(1)!.shape)).toBe(3);
    const slow = polygon([
      [10, 10],
      [100, 10],
    ]);
    click(slow, 100, 100, 2000);
    expect(click(slow, 102, 103, 2000 + DOUBLE_MS + 100)).toBe("open");
    expect(slow.preview(1).path).toBe("M10 10L100 10L100 100L102 103");
    // fast but too far apart is two corners
    const apart = polygon([
      [10, 10],
      [100, 10],
    ]);
    click(apart, 100, 100, 2000);
    expect(click(apart, 110, 100, 2100)).toBe("open");
    // a double-click with fewer than 3 corners adds nothing and stays open
    const short = polygon([[10, 10]]);
    click(short, 100, 10, 2000);
    expect(click(short, 101, 11, 2100)).toBe("open");
    expect(short.preview(1).path).toBe("M10 10L100 10");
  });

  it("polygon: touch uses the wider close and double radii", () => {
    const corners: [number, number][] = [
      [10, 10],
      [100, 10],
      [100, 100],
    ];
    // 12 CSS px from the first corner: a finger closes, a mouse adds a corner
    const finger = polygon(corners);
    expect(click(finger, 22, 10, 5000, 1, true)).toBe("done");
    const mouse = polygon(corners);
    expect(click(mouse, 22, 10, 5000, 1, false)).toBe("open");
    // a second tap 10 CSS px from the first: a double tap for a finger only
    const tap = polygon(corners.slice(0, 2));
    click(tap, 100, 100, 2000, 1, true);
    expect(click(tap, 108, 106, 2200, 1, true)).toBe("done");
    const clk = polygon(corners.slice(0, 2));
    click(clk, 100, 100, 2000);
    expect(click(clk, 108, 106, 2200)).toBe("open");
  });

  it("polygon: Enter closes; with 2 corners does nothing", () => {
    const two = polygon([
      [10, 10],
      [100, 10],
    ]);
    expect(two.key("Enter", false)).toBe("open");
    expect(two.preview(1).path).toBe("M10 10L100 10");
    const three = polygon([
      [10, 10],
      [100, 10],
      [60, 90],
    ]);
    expect(three.key("Enter", false)).toBe("done");
    expect(three.result(1)!.box).toEqual([10, 10, 90, 80]);
  });

  it("polygon: Backspace, Delete and Ctrl+Z take back the last corner; the last one drops it", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
      [100, 100],
    ]);
    expect(d.key("Backspace", false)).toBe("open");
    expect(d.preview(1).path).toBe("M10 10L100 10");
    expect(d.key("Delete", false)).toBe("open");
    expect(d.preview(1).path).toBe("M10 10");
    expect(d.key("z", false)).toBeNull(); // a plain z is not Undo
    expect(d.key("Z", true)).toBe("dropped");
    expect(d.result(1)).toBeNull();
  });

  it("polygon: Escape drops it", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
      [100, 100],
    ]);
    expect(d.key("Escape", false)).toBe("dropped");
    expect(d.key("Enter", false)).toBeNull();
    expect(d.down(50, 50, 9000, 1, false)).toBe("dropped");
  });

  it("polygon: other keys are not the draft's (key() returns null)", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
    ]);
    for (const k of ["p", "v", "c", "ArrowLeft", "Tab", " ", "y"]) expect(d.key(k, false), k).toBeNull();
    expect(d.key("y", true)).toBeNull(); // Redo is not taken
    expect(d.preview(1).path).toBe("M10 10L100 10");
  });

  it("polygon: the 1000th corner closes it", () => {
    const d = new CutDraft("polygon", 5000, 5000);
    for (let i = 0; i < 999; i++) {
      expect(click(d, 10 + (i % 40) * 100, 10 + Math.floor(i / 40) * 100, i * 1000)).toBe("open");
    }
    expect(click(d, 4500, 4500, 999 * 1000)).toBe("done");
    expect(cutShapePoints(d.result(1)!.shape)).toBe(1000);
  });

  it("polygon: a cancelled press drops only the coming corner", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
    ]);
    d.down(50, 50, 5000, 1, false);
    d.move(60, 60, false, 1);
    expect(d.pressCancelled()).toBe("open");
    expect(d.preview(1).path).toBe("M10 10L100 10");
    expect(click(d, 100, 100, 9000)).toBe("open");
    expect(d.preview(1).path).toBe("M10 10L100 10L100 100");
    // the very first press cancelled: there is nothing open
    const first = new CutDraft("polygon", W, H);
    first.down(10, 10, 0, 1, false);
    expect(first.pressCancelled()).toBe("dropped");
  });
});

describe("CutDraft — preview", () => {
  it("preview: lasso path grows by appending; guide runs to the start", () => {
    const d = new CutDraft("lasso", W, H);
    d.down(20, 30, 0, 1, false);
    d.move(40, 30, false, 1);
    const a = d.preview(1);
    d.move(60, 45.25, false, 1);
    const b = d.preview(1);
    expect(b.path.startsWith(a.path)).toBe(true);
    expect(b.path).toBe("M20 30L40 30L60 45.25");
    expect(b.guide).toBe("M60 45.25L20 30");
    expect(b.first).toBeNull();
    // a sample too close to be kept still moves the guide
    d.move(60.5, 45.25, false, 1);
    expect(d.preview(1).path).toBe(b.path);
    expect(d.preview(1).guide).toBe("M60.5 45.25L20 30");
    // after the release: the final smooth outline, closed, no guide
    d.move(30, 90, false, 1);
    d.up(30, 90, 5, false, 1);
    const done = d.preview(1);
    expect(done.guide).toBeNull();
    expect(done.path).toMatch(/^M.*C.*Z$/);
  });

  it("preview: polygon guide runs last corner → pointer → first; first is hot within the close radius", () => {
    const d = polygon([
      [10, 10],
      [100, 10],
    ]);
    d.hover(50, 80, 1);
    expect(d.preview(1)).toEqual({ path: "M10 10L100 10", guide: "M100 10L50 80L10 10", first: { x: 10, y: 10, hot: false } });
    click(d, 100, 100, 5000);
    d.hover(16, 10, 1); // 6 CSS px from the first, 3 corners: a release here closes
    expect(d.preview(1).first).toEqual({ x: 10, y: 10, hot: true });
    d.hover(22, 10, 1); // 12 CSS px: not at 100 %
    expect(d.preview(1).first?.hot).toBe(false);
    expect(d.preview(2).first?.hot).toBe(true); // 6 CSS px at 50 %
    // a hover outside the target follows its edge
    d.hover(-40, 500, 1);
    expect(d.preview(1).guide).toBe("M100 100L0 200L10 10");
  });
});
