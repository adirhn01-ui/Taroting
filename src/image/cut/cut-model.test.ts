import { describe, expect, it } from "vitest";
import type { ClipHole, CutBox, MediaInfo, ProjectFile } from "../../core/types";
import { createBlankImageProject } from "../../core/image-project";
import { checkInvariants } from "../../core/project";
import { decodeOutline, outlineFromBox, outlineFromPoints, type CutOutline } from "../../core/cut-outline";
import { layerToCanvas } from "../geom";
import {
  CUT_HOLES_MAX,
  addDrawingLayer,
  addGeneratorLayer,
  addPhotoLayer,
  findLayer,
  layersOf,
  setLayerAdjust,
  setLayerHidden,
  setLayerTransform,
  validateImageProject,
} from "../layers";
import { addPieceLayer, cutLayer, isRefusal, mapShapeToLayer, pickCutTarget, type UnitMap } from "./cut-model";

// A canvas whose sides differ from every photo's, odd so its centre is a half
// pixel: a mapping that forgets an offset or swaps an axis shows.
const W = 641;
const H = 361;

const photoInfo = (w: number, h: number, path = "C:\\pics\\Harbour.jpg"): MediaInfo => ({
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

function withPhoto(p: ProjectFile, w = 400, h = 300, path?: string): { p: ProjectFile; id: string } {
  const a = addPhotoLayer(p, photoInfo(w, h, path));
  return { p: a.project, id: a.trackId };
}

/** canvas points of an outline: its box corners walked through its unit square */
function canvasPoints(o: { box: CutBox; uv: ArrayLike<number> }): number[] {
  const [x, y, w, h] = o.box;
  const out: number[] = [];
  for (let i = 0; i < o.uv.length; i += 2) out.push(x + o.uv[i]! * w, y + o.uv[i + 1]! * h);
  return out;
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

describe("cutLayer", () => {
  it("lands the piece exactly where it was cut, under every turn and flip, a scale, a squish and a crop", () => {
    for (const rotate of [0, 90, 180, 270] as const) {
      for (const flipH of [false, true]) {
        const base = withPhoto(blank());
        const p = setLayerTransform(base.p, base.id, {
          rotate,
          flipH,
          flipV: rotate === 90, // one combination with both flips
          scale: 0.37,
          sy: 1.6,
          x: 13,
          y: -7,
          crop: { x: 20, y: 10, w: 300, h: 250 },
        });
        const o = polygonAt(W / 2 + 13, H / 2 - 7);
        const r = made(cutLayer(p, base.id, o));
        const piece = findLayer(r.project, r.trackId)!;
        const t = piece.transform;
        expect([t.rotate, t.flipH, t.flipV, t.scale, t.sy], `${rotate}/${flipH}`).toEqual([rotate, flipH, rotate === 90, 0.37, 1.6]);
        // every corner of the piece's outline, drawn through the piece's own
        // map, lands on the corner that was drawn on the canvas
        const [bx, by, bw, bh] = piece.clip.piece!.box;
        const uv = decodeOutline((piece.clip.piece!.shape as { p: string }).p)!;
        const m = layerToCanvas(t, 400, 300, W, H);
        const landed: number[] = [];
        for (let i = 0; i < uv.length; i += 2) {
          const lx = bx + uv[i]! * bw;
          const ly = by + uv[i + 1]! * bh;
          landed.push(m[0] * lx + m[2] * ly + m[4], m[1] * lx + m[3] * ly + m[5]);
        }
        const drawn = canvasPoints({ box: o.box, uv: decodeOutline((o.shape as { p: string }).p)! });
        // the same points, though maybe starting at another corner and running
        // the other way (a flip reverses the ring): compare as a set
        const key = (a: number[]): string[] => {
          const s: string[] = [];
          for (let i = 0; i < a.length; i += 2) s.push(`${a[i]!.toFixed(6)},${a[i + 1]!.toFixed(6)}`);
          return s.sort();
        };
        expect(key(landed), `${rotate}/${flipH}`).toEqual(key(drawn));
        // the piece shows exactly its box (the outline is inside the photo)
        expect(t.crop, `${rotate}/${flipH}`).toEqual({ x: bx, y: by, w: bw, h: bh });
        // the spot holds the same outline in the same box
        const src = findLayer(r.project, base.id)!;
        expect(src.clip.holes, `${rotate}/${flipH}`).toEqual([{ of: r.trackId, box: piece.clip.piece!.box, shape: piece.clip.piece!.shape }]);
        expect(checkInvariants(r.project)).toEqual([]);
      }
    }
  });

  it("adds one layer directly above the photo, named Cut-out N, and a Transparent spot on the photo", () => {
    let { p, id } = withPhoto(blank());
    p = addDrawingLayer(p).project; // a layer above, so "above the photo" is not "the top"
    const r = made(cutLayer(p, id, outlineFromBox("ellipse", [300, 150, 40, 30])));
    const names = layersOf(r.project).map((l) => l.name);
    expect(names).toEqual(["Drawing 1", "Cut-out 1", "Harbour"]);
    const piece = findLayer(r.project, r.trackId)!;
    expect(piece.clip.piece!.shape).toEqual({ k: "ellipse" });
    const hole = findLayer(r.project, id)!.clip.holes!;
    expect(hole).toHaveLength(1);
    expect(hole[0]!.of).toBe(r.trackId);
    expect("c" in hole[0]!).toBe(false);
    // the project still validates as it is: nothing to repair
    const v = validateImageProject(r.project);
    expect(v.project.timeline.tracks.map((t) => t.clips[0]?.holes?.length ?? 0)).toEqual([0, 0, 1]);
    // a second cut is Cut-out 2
    const r2 = made(cutLayer(r.project, id, outlineFromBox("rect", [250, 120, 20, 20])));
    expect(findLayer(r2.project, r2.trackId)!.name).toBe("Cut-out 2");
  });

  it("the piece shares the photo's file and copies its adjust, with ids of its own", () => {
    let { p, id } = withPhoto(blank());
    const adj = { exposure: 0, brightness: 17, contrast: -9, highlights: 0, shadows: 0, saturation: 4, hue: 0, warmth: 0, tint: 0 };
    p = setLayerAdjust(p, id, adj);
    const r = made(cutLayer(p, id, outlineFromBox("rect", [300, 150, 40, 30])));
    const src = findLayer(r.project, id)!;
    const piece = findLayer(r.project, r.trackId)!;
    expect(piece.media.path).toBe(src.media.path);
    expect([piece.media.size, piece.media.mtimeMs, piece.media.width, piece.media.height]).toEqual([9876, 11, 400, 300]);
    expect(piece.media.id).not.toBe(src.media.id);
    expect(piece.clipId).not.toBe(src.clipId);
    expect(piece.trackId).not.toBe(src.trackId);
    expect(piece.clip.adjust).toEqual(src.clip.adjust);
    expect(piece.clip.adjust!.brightness).toBe(17);
  });

  it("a cut across an earlier spot carries that spot; one elsewhere does not", () => {
    let { p, id } = withPhoto(blank());
    const first = made(cutLayer(p, id, outlineFromBox("rect", [300, 150, 40, 30])));
    p = first.project;
    // colour the first spot, so the carried copy must keep `c` too
    const tracks = p.timeline.tracks.map((t) =>
      t.id === id ? { ...t, clips: [{ ...t.clips[0]!, holes: [{ ...t.clips[0]!.holes![0]!, c: "#336699" }] }] } : t,
    );
    p = { ...p, timeline: { ...p.timeline, tracks } };
    const across = made(cutLayer(p, id, outlineFromBox("rect", [320, 160, 40, 30])));
    const carried = findLayer(across.project, across.trackId)!.clip.holes!;
    expect(carried).toHaveLength(1);
    expect(carried[0]).toEqual(findLayer(p, id)!.clip.holes![0]);
    expect(carried[0]!.c).toBe("#336699");
    // the photo now holds both spots, the new one last
    expect(findLayer(across.project, id)!.clip.holes!.map((h) => h.of)).toEqual([first.trackId, across.trackId]);
    const apart = made(cutLayer(p, id, outlineFromBox("rect", [240, 100, 10, 10])));
    expect(findLayer(apart.project, apart.trackId)!.clip.holes).toBeUndefined();
  });

  it("refuses a piece, a photo full of spots, and an outline that misses the photo", () => {
    const { p, id } = withPhoto(blank());
    const r = made(cutLayer(p, id, outlineFromBox("rect", [300, 150, 40, 30])));
    expect(cutLayer(r.project, r.trackId, outlineFromBox("rect", [305, 155, 10, 10]))).toEqual({ refused: "piece" });
    // off the photo (the photo is 400 × 300 at fit-down on a 641 × 361 canvas)
    expect(cutLayer(p, id, outlineFromBox("rect", [2, 2, 10, 10]))).toEqual({ refused: "nothing" });
    // CUT_HOLES_MAX spots already
    const holes: ClipHole[] = Array.from({ length: CUT_HOLES_MAX }, (_, i) => ({ of: `t${i}`, box: [0, 0, 5, 5] }));
    const full = {
      ...p,
      timeline: { ...p.timeline, tracks: p.timeline.tracks.map((t) => (t.id === id ? { ...t, clips: [{ ...t.clips[0]!, holes }] } : t)) },
    };
    expect(cutLayer(full, id, outlineFromBox("rect", [300, 150, 40, 30]))).toEqual({ refused: "full" });
    // one spot fewer: allowed
    const almost = {
      ...p,
      timeline: {
        ...p.timeline,
        tracks: p.timeline.tracks.map((t) => (t.id === id ? { ...t, clips: [{ ...t.clips[0]!, holes: holes.slice(1) }] } : t)),
      },
    };
    expect(isRefusal(cutLayer(almost, id, outlineFromBox("rect", [300, 150, 40, 30])))).toBe(false);
  });

  it("a cut thinner than one of the photo's pixels makes nothing", () => {
    // a big photo shown small: 4000 px across 400 canvas px is 10 photo px per
    // canvas px, so make it the other way round: a small photo blown up
    let { p, id } = withPhoto(blank(), 40, 30);
    p = setLayerTransform(p, id, { scale: 8 });
    expect(cutLayer(p, id, outlineFromBox("rect", [W / 2 - 2, H / 2 - 2, 4, 4]))).toEqual({ refused: "small" });
    expect(isRefusal(cutLayer(p, id, outlineFromBox("rect", [W / 2 - 8, H / 2 - 8, 16, 16])))).toBe(false);
  });
});

describe("pickCutTarget", () => {
  /** two overlapping photos: `low` under `high` */
  function two(): { p: ProjectFile; low: string; high: string } {
    const a = withPhoto(blank(), 400, 300, "C:\\pics\\Low.jpg");
    const b = withPhoto(a.p, 300, 200, "C:\\pics\\High.jpg");
    return { p: b.p, low: a.id, high: b.id };
  }
  const mid = outlineFromBox("rect", [W / 2 - 10, H / 2 - 10, 20, 20]);

  it("the selected photo first, else the topmost photo under the outline", () => {
    const { p, low, high } = two();
    expect(pickCutTarget(p, low, mid)).toBe(low);
    expect(pickCutTarget(p, null, mid)).toBe(high);
    expect(pickCutTarget(p, high, mid)).toBe(high);
    // the selected photo is not under the outline: the topmost one that is
    const moved = setLayerTransform(p, low, { x: 400 });
    expect(pickCutTarget(moved, low, mid)).toBe(high);
  });

  it("text, drawing, colour, hidden and 0 % layers neither take a cut nor block one", () => {
    let { p, low, high } = two();
    p = setLayerHidden(p, high, true);
    const c = withPhoto(p, 300, 200, "C:\\pics\\Clear.jpg");
    p = setLayerTransform(c.p, c.id, { opacity: 0 });
    p = addDrawingLayer(p).project;
    p = addGeneratorLayer(p, { type: "solid", color: "#336699" }, W, H, "Solid #336699").project;
    const gen = { type: "text", text: "Hi", fontFamily: "Arial", sizePx: 40, color: "#ffffff", bold: false, italic: false } as const;
    const t = addGeneratorLayer(p, gen, 200, 100, "Text — Hi");
    p = t.project;
    expect(pickCutTarget(p, t.trackId, mid)).toBe(low);
    expect(pickCutTarget(p, null, mid)).toBe(low);
    expect(pickCutTarget(p, high, mid)).toBe(low);
  });

  it("a piece is never cut: only pieces under the outline is its own refusal", () => {
    const { p, id } = withPhoto(blank());
    const r = made(cutLayer(p, id, outlineFromBox("rect", [300, 150, 40, 30])));
    // the photo under it hidden: only the piece is left there
    const only = setLayerHidden(r.project, id, true);
    expect(pickCutTarget(only, r.trackId, outlineFromBox("rect", [305, 155, 10, 10]))).toEqual({ refused: "piece" });
    // with the photo shown, the cut goes to the photo (the piece is passed over)
    expect(pickCutTarget(r.project, r.trackId, outlineFromBox("rect", [305, 155, 10, 10]))).toBe(id);
    // nothing at all there
    expect(pickCutTarget(only, null, outlineFromBox("rect", [2, 2, 5, 5]))).toEqual({ refused: "nothing" });
  });
});

describe("mapShapeToLayer", () => {
  const poly = polygonAt(100, 100).shape!;
  const maps: UnitMap[] = [];
  // all eight: (u, v) or (v, u), each side flipped or not
  for (const swap of [false, true]) {
    for (const fu of [false, true]) {
      for (const fv of [false, true]) {
        const a = swap ? 0 : fu ? -1 : 1;
        const b = swap ? (fu ? -1 : 1) : 0;
        const c = swap ? (fv ? -1 : 1) : 0;
        const d = swap ? 0 : fv ? -1 : 1;
        maps.push({ a, b, c, d, ou: fu ? 1 : 0, ov: fv ? 1 : 0 });
      }
    }
  }

  it("moves every stored point exactly onto the grid, by the map's own formula", () => {
    const src = decodeOutline((poly as { p: string }).p)!;
    for (const m of maps) {
      const out = mapShapeToLayer(poly, m)!;
      expect(out.k).toBe("polygon");
      const got = decodeOutline((out as { p: string }).p)!;
      for (let i = 0; i < src.length; i += 2) {
        const U = Math.round(src[i]! * 65535);
        const V = Math.round(src[i + 1]! * 65535);
        expect(Math.round(got[i]! * 65535)).toBe(m.ou * 65535 + m.a * U + m.b * V);
        expect(Math.round(got[i + 1]! * 65535)).toBe(m.ov * 65535 + m.c * U + m.d * V);
      }
    }
  });

  it("a map and its inverse give back the very same string", () => {
    // the inverse of an orthogonal integer map is its transpose, moved back
    const inv = (m: UnitMap): UnitMap => ({
      a: m.a,
      b: m.c,
      c: m.b,
      d: m.d,
      ou: -(m.a * m.ou + m.c * m.ov) + 0,
      ov: -(m.b * m.ou + m.d * m.ov) + 0,
    });
    for (const m of maps) {
      const there = mapShapeToLayer(poly, m)!;
      // only the identity leaves the points where they were
      if (!(m.a === 1 && m.d === 1)) expect(there).not.toEqual(poly);
      expect(mapShapeToLayer(there, inv(m))).toEqual(poly);
    }
  });

  it("an ellipse, no shape and the identity come back as they are", () => {
    const id: UnitMap = { a: 1, b: 0, c: 0, d: 1, ou: 0, ov: 0 };
    const e = { k: "ellipse" } as const;
    expect(mapShapeToLayer(e, maps[7]!)).toBe(e);
    expect(mapShapeToLayer(undefined, maps[7]!)).toBeUndefined();
    expect(mapShapeToLayer(poly, id)).toBe(poly);
  });
});

describe("addPieceLayer", () => {
  const media = (w: number, h: number) => {
    const { id: _id, ...m } = { id: "x", ...photoInfo(w, h) };
    return m;
  };
  const at = { above: null, transform: { rotate: 0 as const, flipH: false, flipV: false, scale: 1, x: 5, y: -3, opacity: 1 } };

  it("with no window, shows the box where it meets the picture", () => {
    const r = addPieceLayer(blank(), { media: media(50, 40), box: [-10, -20, 100, 80] }, at)!;
    const l = findLayer(r.project, r.trackId)!;
    expect(l.transform.crop).toEqual({ x: 0, y: 0, w: 50, h: 40 });
    expect(l.clip.piece).toEqual({ box: [-10, -20, 100, 80] });
    expect([l.transform.x, l.transform.y]).toEqual([5, -3]);
    expect(l.name).toBe("Cut-out 1");
    // a window narrows it further, never past the box
    const w = addPieceLayer(blank(), { media: media(50, 40), box: [-10, -20, 100, 80], window: { x: 30, y: 30, w: 100, h: 5 } }, at)!;
    expect(findLayer(w.project, w.trackId)!.transform.crop).toEqual({ x: 30, y: 30, w: 20, h: 5 });
  });

  it("is null when the box misses the picture or the picture has no size", () => {
    expect(addPieceLayer(blank(), { media: media(50, 40), box: [60, 0, 10, 10] }, at)).toBeNull();
    expect(addPieceLayer(blank(), { media: { ...media(50, 40), width: undefined }, box: [0, 0, 10, 10] }, at)).toBeNull();
  });
});
