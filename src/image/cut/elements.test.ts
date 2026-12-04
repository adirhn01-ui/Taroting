import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClipAdjust, MediaInfo, PdfElement, PhotoElement, ProjectFile } from "../../core/types";
import { createBlankImageProject } from "../../core/image-project";
import { encodeOutline, outlineFromPoints, type CutOutline } from "../../core/cut-outline";
import { CUT_SHAPE_TOTAL_POINTS } from "../../core/cut-shape";
import { ADJUST_IDENTITY } from "../adjust/plan";
import { layerToCanvas } from "../geom";
import { CUT_SHAPE_CHOICES } from "../ink/cut-shape-panel";
import {
  addDrawingLayer,
  addPhotoLayer,
  findLayer,
  holesOf,
  layersOf,
  pieceFillOf,
  setLayerAdjust,
  setLayerTransform,
  validateImageProject,
} from "../layers";
import { cutLayer, isRefusal } from "./cut-model";
import { drawPhotoThumb, keepPhotoElement, photoElementOf, placePhotoElement, samePhotoElement, shapeWord } from "./elements";

// A canvas whose sides differ from every photo's (and odd, so its centre is a
// half pixel), a photo that is not square, turned, flipped and scaled, so a
// mapping that forgets a turn, swaps an axis or drops an offset shows.
const W = 641;
const H = 361;

const photoInfo = (w = 400, h = 300, path = "C:\\pics\\Harbour.jpg"): MediaInfo => ({
  path,
  size: 9876,
  mtimeMs: 11,
  kind: "image",
  duration: 0,
  width: w,
  height: h,
  hasAudio: false,
  oriented: true,
});

const blank = (): ProjectFile => createBlankImageProject("Img", W, H, "#ffffff");

function withPhoto(p: ProjectFile, w?: number, h?: number, path?: string): { p: ProjectFile; id: string } {
  const a = addPhotoLayer(p, photoInfo(w, h, path));
  return { p: a.project, id: a.trackId };
}

/** An irregular polygon around (cx, cy): no symmetry a swapped axis could hide behind. */
function polygonAt(cx: number, cy: number): CutOutline {
  const pts = [cx - 31, cy - 12, cx + 7, cy - 27, cx + 29, cy + 3, cx + 11, cy + 22, cx - 19, cy + 17];
  return outlineFromPoints("polygon", pts, 5, 0)!;
}

const made = (r: ReturnType<typeof cutLayer>): { project: ProjectFile; trackId: string } => {
  if (isRefusal(r)) throw new Error(`refused: ${r.refused}`);
  return r;
};

const BRIGHTER: ClipAdjust = { ...ADJUST_IDENTITY, brightness: 12, warmth: -7 };

/** A turned, flipped, scaled, adjusted photo with a polygon cut out of it. */
function cutFixture(): { p: ProjectFile; photo: string; piece: string } {
  const base = withPhoto(blank());
  let p = setLayerTransform(base.p, base.id, { rotate: 90, flipH: true, scale: 0.62, x: 13, y: -7 });
  p = setLayerAdjust(p, base.id, BRIGHTER);
  const r = made(cutLayer(p, base.id, polygonAt(W / 2 + 13, H / 2 - 7)));
  return { p: r.project, photo: base.id, piece: r.trackId };
}

/** A hand-made element: its numbers differ on every axis. */
function element(over: Partial<PhotoElement> = {}): PhotoElement {
  return {
    id: "el-1",
    t: "photo",
    media: { path: "C:\\pics\\Harbour.jpg", size: 9876, mtimeMs: 11, width: 400, height: 300, oriented: true },
    adjust: BRIGHTER,
    box: [50.5, 40, 120, 70],
    shape: polygonAt(0, 0).shape!,
    look: { scale: 0.5, sy: 1.5, rotate: 90, flipV: true },
    ...over,
  };
}

/** The canvas point a layer draws its window centre at. */
function windowCentre(p: ProjectFile, trackId: string): { x: number; y: number } {
  const l = findLayer(p, trackId)!;
  const c = l.transform.crop!;
  const [a, b, cc, d, e, f] = layerToCanvas(l.transform, l.media.width!, l.media.height!, W, H);
  const x = c.x + c.w / 2;
  const y = c.y + c.h / 2;
  return { x: a * x + cc * y + e, y: b * x + d * y + f };
}

/** The canvas box a layer's window covers. */
function canvasExtent(p: ProjectFile, trackId: string): { w: number; h: number } {
  const l = findLayer(p, trackId)!;
  const c = l.transform.crop!;
  const [a, b, cc, d, e, f] = layerToCanvas(l.transform, l.media.width!, l.media.height!, W, H);
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [
    [c.x, c.y],
    [c.x + c.w, c.y],
    [c.x, c.y + c.h],
    [c.x + c.w, c.y + c.h],
  ] as const) {
    xs.push(a * x + cc * y + e);
    ys.push(b * x + d * y + f);
  }
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

describe("photoElementOf", () => {
  it("reads media identity, adjust, box, shape, look; no win when it equals box ∩ picture", () => {
    const { p, piece } = cutFixture();
    const l = findLayer(p, piece)!;
    const e = photoElementOf(p, piece, "el-9")!;
    expect(e).toEqual({
      id: "el-9",
      t: "photo",
      media: { path: "C:\\pics\\Harbour.jpg", size: 9876, mtimeMs: 11, width: 400, height: 300, oriented: true },
      adjust: BRIGHTER,
      box: l.clip.piece!.box,
      shape: l.clip.piece!.shape,
      look: { scale: 0.62, rotate: 90, flipH: true },
    });
    expect("win" in e).toBe(false);
    // what a cut writes, a load keeps as it is: the project comes back itself
    const q = { ...p, elements: [e] };
    expect(validateImageProject(q).project).toBe(q);
  });

  it("keeps the window of a piece cut from a cropped layer", () => {
    const base = withPhoto(blank());
    const p = setLayerTransform(base.p, base.id, { scale: 0.8, crop: { x: 20, y: 10, w: 150, h: 250 } });
    // the crop's right edge is at canvas x W/2 + (170 - 95)·0.8: the polygon straddles it
    const r = made(cutLayer(p, base.id, polygonAt(W / 2 + 60, H / 2)));
    const l = findLayer(r.project, r.trackId)!;
    const e = photoElementOf(r.project, r.trackId, "el-2")!;
    expect(e.win).toEqual(l.transform.crop);
    expect(e.win!.x + e.win!.w).toBeCloseTo(170, 9);
    expect(e.win!.w).toBeLessThan(e.box[2]);
    const q = { ...r.project, elements: [e] };
    expect(validateImageProject(q).project).toBe(q);
  });

  it("records a piece's squish", () => {
    const { p, piece } = cutFixture();
    const e = photoElementOf(setLayerTransform(p, piece, { sy: 1.37 }), piece, "el-3")!;
    expect(e.look).toEqual({ scale: 0.62, sy: 1.37, rotate: 90, flipH: true });
  });

  it("returns null for a layer that is not a piece", () => {
    const { p, photo } = cutFixture();
    const d = addDrawingLayer(p);
    expect(photoElementOf(p, photo, "el-1")).toBeNull();
    expect(photoElementOf(d.project, d.trackId, "el-1")).toBeNull();
    expect(photoElementOf(p, "no-such-layer", "el-1")).toBeNull();
  });
});

describe("samePhotoElement", () => {
  it("is the same file, box, outline, window, look and adjustments", () => {
    const a = element();
    expect(samePhotoElement(element({ id: "other" }), a)).toBe(true);
    const changed: Partial<PhotoElement>[] = [
      { media: { ...a.media, path: "C:\\pics\\Other.jpg" } },
      { media: { ...a.media, size: 9877 } },
      { media: { ...a.media, mtimeMs: 12 } },
      { box: [50.5, 40, 120, 71] },
      { shape: { k: "ellipse" } },
      { shape: outlineFromPoints("polygon", [0, 0, 10, 1, 9, 9, 1, 7], 4, 0)!.shape! },
      { shape: undefined },
      { win: { x: 60, y: 40, w: 100, h: 70 } },
      { look: { ...a.look, scale: 0.51 } },
      { look: { ...a.look, sy: undefined } },
      { look: { ...a.look, rotate: 270 } },
      { look: { ...a.look, flipH: true } },
      { adjust: { ...BRIGHTER, brightness: 13 } },
      { adjust: undefined },
    ];
    for (const c of changed) expect(samePhotoElement(element(c), a)).toBe(false);
    const pdf: PdfElement = { id: "el-1", t: "pdf", src: "s1", page: 0, cut: [50.5, 40, 120, 70] };
    expect(samePhotoElement(pdf, a)).toBe(false);
  });
});

describe("keepPhotoElement", () => {
  it("keeps the new piece's element; the same cut again moves it, under its old id", () => {
    const { p, photo, piece } = cutFixture();
    const k = keepPhotoElement(p, piece);
    expect(k.pushedOut).toBe(0);
    expect(k.project.elements).toHaveLength(1);
    const first = k.project.elements![0] as PhotoElement;
    expect(first.box).toEqual(findLayer(p, piece)!.clip.piece!.box);
    // another photo's cut, then the very same cut again
    const other = withPhoto(k.project, 300, 200, "C:\\pics\\Other.jpg");
    const r2 = made(cutLayer(other.p, other.id, polygonAt(W / 2, H / 2)));
    const k2 = keepPhotoElement(r2.project, r2.trackId);
    expect(k2.project.elements!.map((e) => e.id)).toEqual([first.id, expect.any(String)]);
    const again = made(cutLayer(k2.project, photo, polygonAt(W / 2 + 13, H / 2 - 7)));
    const k3 = keepPhotoElement(again.project, again.trackId);
    expect(k3.project.elements!.map((e) => e.id)).toEqual([k2.project.elements![1]!.id, first.id]);
  });

  it("is p itself for a layer that is not a piece", () => {
    const { p, photo } = cutFixture();
    expect(keepPhotoElement(p, photo)).toEqual({ project: p, pushedOut: 0 });
  });

  it("spends only what the layers' pieces and spots leave of the outline budget", () => {
    const { p, photo, piece } = cutFixture();
    expect(keepPhotoElement(p, piece).project.elements![0]!.shape?.k).toBe("polygon");
    // the photo's spots hold the whole budget: the element is kept as its box
    const ring = new Float64Array(2000);
    for (let i = 0; i < 1000; i++) {
      const a = (i / 1000) * Math.PI * 2;
      ring[i * 2] = 0.5 + 0.5 * Math.cos(a);
      ring[i * 2 + 1] = 0.5 + 0.5 * Math.sin(a);
    }
    const big = { k: "lasso" as const, p: encodeOutline(ring, 1000) };
    const n = CUT_SHAPE_TOTAL_POINTS / 1000;
    const l = findLayer(p, photo)!;
    const heavy = {
      ...p,
      timeline: {
        ...p.timeline,
        tracks: p.timeline.tracks.map((t) =>
          t.id === photo ? { ...t, clips: [{ ...l.clip, holes: [...holesOf(l), ...Array.from({ length: n }, () => ({ of: "gone", box: [0, 0, 5, 5] as [number, number, number, number], shape: big }))] }] } : t,
        ),
      },
    };
    const kept = keepPhotoElement(heavy, piece).project.elements![0]!;
    expect(kept.shape).toBeUndefined();
    expect((kept as PhotoElement).box).toEqual(findLayer(p, piece)!.clip.piece!.box);
  });
});

describe("placePhotoElement", () => {
  it("centres the window at the point with the element's look", () => {
    const base = withPhoto(blank());
    const e = element();
    const out = placePhotoElement(base.p, e, 200, 150, null)!;
    const l = findLayer(out.project, out.trackId)!;
    expect(l.name).toBe("Cut-out 1");
    expect(l.transform).toMatchObject({ rotate: 90, flipH: false, flipV: true, scale: 0.5, sy: 1.5, opacity: 1 });
    expect(l.transform.crop).toEqual({ x: 50.5, y: 40, w: 120, h: 70 });
    expect(l.clip.piece).toEqual({ box: e.box, shape: e.shape });
    expect(l.clip.adjust).toEqual(BRIGHTER);
    expect(l.media).toMatchObject({ path: e.media.path, size: 9876, mtimeMs: 11, width: 400, height: 300, oriented: true, kind: "image" });
    const c = windowCentre(out.project, out.trackId);
    expect(c.x).toBeCloseTo(200, 9);
    expect(c.y).toBeCloseTo(150, 9);
    // a window narrower than the box is what shows
    const w = placePhotoElement(base.p, element({ win: { x: 60, y: 45, w: 50, h: 30 } }), 400, 100, null)!;
    expect(findLayer(w.project, w.trackId)!.transform.crop).toEqual({ x: 60, y: 45, w: 50, h: 30 });
    const cw = windowCentre(w.project, w.trackId);
    expect(cw.x).toBeCloseTo(400, 9);
    expect(cw.y).toBeCloseTo(100, 9);
  });

  it("fits a piece larger than the canvas", () => {
    const base = withPhoto(blank());
    // flat: 1200 × 900 on a 641 × 361 canvas
    const flat = placePhotoElement(base.p, element({ box: [0, 0, 400, 300], look: { scale: 3, rotate: 0 } }), 10, 20, null)!;
    const a = canvasExtent(flat.project, flat.trackId);
    expect(a.w).toBeLessThanOrEqual(W + 1e-9);
    expect(a.h).toBeCloseTo(H, 9);
    // turned and squished: the turned sides are what must fit
    const turned = placePhotoElement(base.p, element({ box: [0, 0, 400, 100], look: { scale: 2, sy: 2, rotate: 270 } }), 10, 20, null)!;
    const b = canvasExtent(turned.project, turned.trackId);
    expect(b.w).toBeLessThanOrEqual(W + 1e-9);
    expect(b.h).toBeCloseTo(H, 9);
    expect(b.w).toBeCloseTo(400 * (H / 800), 9);
    const c = windowCentre(turned.project, turned.trackId);
    expect(c.x).toBeCloseTo(10, 9);
    expect(c.y).toBeCloseTo(20, 9);
    // one that fits keeps its size
    const small = placePhotoElement(base.p, element({ look: { scale: 0.75, rotate: 0 } }), 10, 20, null)!;
    expect(findLayer(small.project, small.trackId)!.transform.scale).toBe(0.75);
  });

  it("puts the layer above the given layer, or on top", () => {
    const a = withPhoto(blank(), 400, 300, "C:\\pics\\Low.jpg");
    const b = withPhoto(a.p, 300, 200, "C:\\pics\\High.jpg");
    const above = placePhotoElement(b.p, element(), 100, 100, a.id)!;
    const ls = layersOf(above.project).map((l) => l.trackId);
    expect(ls).toEqual([b.id, above.trackId, a.id]);
    const top = placePhotoElement(b.p, element(), 100, 100, null)!;
    expect(layersOf(top.project).map((l) => l.trackId)).toEqual([top.trackId, b.id, a.id]);
  });

  it("a placed photo element adds no hole to any layer", () => {
    const { p, photo, piece } = cutFixture();
    const e = photoElementOf(p, piece, "el-1")!;
    const holesBefore = layersOf(p).map((l) => holesOf(l));
    const out = placePhotoElement(p, e, 300, 200, photo)!;
    const after = layersOf(out.project).filter((l) => l.trackId !== out.trackId);
    expect(after.map((l) => holesOf(l))).toEqual(holesBefore);
    expect(holesOf(findLayer(out.project, out.trackId)!)).toHaveLength(0);
    expect(pieceFillOf(out.project, out.trackId)).toBeNull();
    // and it is a piece like any other, with its own new media
    const l = findLayer(out.project, out.trackId)!;
    expect(l.clip.piece).toEqual({ box: e.box, shape: e.shape });
    expect(l.mediaId).not.toBe(findLayer(p, piece)!.mediaId);
  });
});

describe("shape words", () => {
  it("are the Cut out chooser's own labels", () => {
    const byId = Object.fromEntries(CUT_SHAPE_CHOICES.map((c) => [c.id, c.label]));
    expect(shapeWord(undefined)).toBe(byId.rect);
    expect(shapeWord({ k: "ellipse" })).toBe(byId.ellipse);
    expect(shapeWord(polygonAt(0, 0).shape)).toBe(byId.polygon);
    expect(shapeWord({ k: "lasso", p: (polygonAt(0, 0).shape as { p: string }).p })).toBe(byId.lasso);
  });
});

describe("drawPhotoThumb", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("draws the window from the decoded photo, clipped by the outline, then squished, flipped and turned", () => {
    const calls: unknown[][] = [];
    const rec = (name: string) => (...a: unknown[]) => void calls.push([name, ...a]);
    const g2d = () => ({
      drawImage: rec("drawImage"),
      fill: rec("fill"),
      translate: rec("translate"),
      rotate: rec("rotate"),
      scale: rec("scale"),
      getImageData: () => ({ data: new Uint8ClampedArray(0) }),
      putImageData: () => {},
      set globalCompositeOperation(v: string) {
        calls.push(["gco", v]);
      },
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
    });
    const pathPts: number[][] = [];
    class FakePath {
      moveTo(x: number, y: number) {
        pathPts.push([x, y]);
      }
      lineTo(x: number, y: number) {
        pathPts.push([x, y]);
      }
      bezierCurveTo(_a: number, _b: number, _c: number, _d: number, x: number, y: number) {
        pathPts.push([x, y]);
      }
      closePath() {}
    }
    class FakeOffscreen {
      constructor(public width: number, public height: number) {
        calls.push(["offscreen", width, height]);
      }
      getContext() {
        return g2d();
      }
    }
    const outCanvas = { width: 0, height: 0, getContext: () => g2d() };
    vi.stubGlobal("OffscreenCanvas", FakeOffscreen);
    vi.stubGlobal("Path2D", FakePath);
    vi.stubGlobal("document", { createElement: () => outCanvas });

    // the photo decoded at half size; the box partly past the picture's right edge
    const e = element({ box: [300, 50, 200, 100], adjust: undefined, look: { scale: 0.5, sy: 1.5, rotate: 90, flipH: true } });
    const bmp = { width: 200, height: 150 } as ImageBitmap;
    const out = drawPhotoThumb(e, bmp, 160)!;
    // window = [300, 50, 100, 100] (box ∩ picture); squished 1.5 tall: 100 × 150 → 107 × 160
    expect(calls[0]).toEqual(["offscreen", 107, 160]);
    expect(calls.find((c) => c[0] === "drawImage")).toEqual(["drawImage", bmp, 150, 25, 50, 50, 0, 0, 107, 160]);
    // the outline traced in the box's place: x from 0 to 200 · 1.07, y 0..160
    const xs = pathPts.map((q) => q[0]!);
    const ys = pathPts.map((q) => q[1]!);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(-1e-9);
    expect(Math.max(...xs)).toBeLessThanOrEqual(200 * 1.07 + 1e-9);
    expect(Math.max(...xs)).toBeGreaterThan(107);
    expect(Math.max(...ys)).toBeLessThanOrEqual(160 + 1e-9);
    expect(calls).toContainEqual(["gco", "destination-in"]);
    expect(calls).toContainEqual(["fill", expect.any(FakePath), "nonzero"]);
    // a quarter turn swaps the sides of what is returned
    expect([out.width, out.height]).toEqual([160, 107]);
    expect(calls).toContainEqual(["rotate", Math.PI / 2]);
    expect(calls).toContainEqual(["scale", -1, 1]);
  });
});
