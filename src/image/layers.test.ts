import { describe, expect, it } from "vitest";
import type { Clip, ClipHole, ClipTransform, CutBox, CutShape, MediaInfo, MediaRef, ProjectFile, Stroke, Track } from "../core/types";
import { createBlankImageProject, createPhotoImageProject, createPhotosImageProject } from "../core/image-project";
import { checkInvariants, defaultAudio } from "../core/project";
import { ELEMENTS_MAX } from "../core/types";
import { encodePoints, strokeCount } from "./strokes";
import { layerCorners, layerToCanvas } from "./geom";
import {
  addDrawingLayer,
  addGeneratorLayer,
  addPhotoLayer,
  alignToPixels,
  appendStrokeTo,
  cleanClip,
  cleanCutBox,
  cleanPhotoElements,
  cropImage,
  drawingTarget,
  duplicateLayer,
  eraseStrokes,
  findLayer,
  flipImage,
  hasCuts,
  holesOf,
  insertLayer,
  isPiece,
  layerClip,
  layersOf,
  moveLayer,
  newCutBudget,
  nextPieceName,
  nextSelectionAfterRemove,
  opacityOf,
  pieceFillOf,
  removeLayer,
  renameLayer,
  resizeCanvas,
  rotateImage,
  setBackground,
  setLayerAdjust,
  setLayerHidden,
  setLayerTransform,
  setPieceFill,
  validateImageProject,
  type Layer,
} from "./layers";

const W = 641;
const H = 361;

const photo = (w = 200, h = 100, path = "C:\\pics\\Cat on mat.jpg"): MediaInfo => ({
  path,
  size: 4321,
  mtimeMs: 7,
  kind: "image",
  duration: 0,
  width: w,
  height: h,
  hasAudio: false,
  oriented: true,
});

const blank = (w = W, h = H): ProjectFile => createBlankImageProject("Img", w, h, "#ffffff");
const clean = (p: ProjectFile): void => expect(checkInvariants(p)).toEqual([]);
const pen = (x: number, y: number, c = "#112233"): Stroke => ({
  t: "pen",
  c,
  w: 5,
  o: 1,
  p: encodePoints(new Float32Array([x, y, 0.5, x + 3, y + 4, 0.75])),
});
const ids = (p: ProjectFile): string[] => layersOf(p).map((l) => l.name);
const drawingChunks = (l: Layer): Stroke[][] =>
  (l.media.generator as Extract<MediaRef["generator"], { type: "drawing" }>).chunks;

/** Photo (cropped, rotated, flipped) under a drawing layer with its own pose:
 *  every axis of the image-level maths gets a different number. */
function posed(): { p: ProjectFile; photoId: string; drawId: string } {
  let p = blank();
  const a = addPhotoLayer(p, photo());
  p = setLayerTransform(a.project, a.trackId, {
    x: 37,
    y: -19,
    scale: 0.73,
    rotate: 90,
    flipH: true,
    crop: { x: 10, y: 5, w: 150, h: 80 },
  });
  const d = addDrawingLayer(p);
  p = setLayerTransform(d.project, d.trackId, { x: -50, y: 22, rotate: 180, flipV: true, scale: 1.3 });
  return { p, photoId: a.trackId, drawId: d.trackId };
}

const transformOf = (p: ProjectFile, trackId: string): ClipTransform => findLayer(p, trackId)!.transform;
/** An upright, uncropped, unflipped layer at 100%, exactly centred. */
const setRot = (): ClipTransform => ({ x: 0, y: 0, scale: 1, rotate: 0, flipH: false, flipV: false, opacity: 1 });

describe("layersOf", () => {
  it("lists one-clip video tracks top first, with kind and name, skipping the empty placeholder", () => {
    let p = blank();
    expect(layersOf(p)).toEqual([]);
    p = addPhotoLayer(p, photo()).project;
    p = addGeneratorLayer(p, { type: "solid", color: "#336699" }, W, H, "Solid #336699").project;
    p = addDrawingLayer(p).project;
    const layers = layersOf(p);
    expect(layers.map((l) => [l.index, l.kind, l.name])).toEqual([
      [0, "drawing", "Drawing 1"],
      [1, "solid", "Solid"],
      [2, "photo", "Cat on mat"],
    ]);
    expect(p.timeline.tracks).toHaveLength(3); // the placeholder is gone
    clean(p);
  });

  it("is memoized on (timeline, media) identity, and a stroke replaces it", () => {
    const { p, drawId } = posed();
    expect(layersOf(p)).toBe(layersOf(p));
    expect(layersOf({ ...p })).toBe(layersOf(p)); // same timeline + media
    const q = appendStrokeTo(p, drawId, pen(1, 2));
    expect(q.timeline).toBe(p.timeline);
    expect(layersOf(q)).not.toBe(layersOf(p));
  });
});

describe("adding layers", () => {
  it("a drawing layer covers the canvas at scale 1, and names count up", () => {
    const a = addDrawingLayer(blank());
    const l = findLayer(a.project, a.trackId)!;
    expect(l.media).toMatchObject({ kind: "image", path: "Drawing", width: W, height: H });
    expect(l.media.generator).toEqual({ type: "drawing", chunks: [] });
    expect(l.transform).toMatchObject({ scale: 1, x: 0, y: 0, rotate: 0 });
    expect(l.clip).toMatchObject({ timelineStart: 0, srcIn: 0, srcOut: 1, speed: 1 });
    const b = addDrawingLayer(renameLayer(a.project, a.trackId, "Drawing 2"));
    expect(findLayer(b.project, b.trackId)!.name).toBe("Drawing 3");
    clean(b.project);
  });

  it("inserts directly above `above`, and at the top without one", () => {
    let p = blank();
    const bottom = addPhotoLayer(p, photo(10, 10, "C:\\a\\bottom.png"));
    const top = addPhotoLayer(bottom.project, photo(10, 10, "C:\\a\\top.png"));
    const mid = addDrawingLayer(top.project, { above: bottom.trackId });
    expect(ids(mid.project)).toEqual(["top", "Drawing 1", "bottom"]);
    const up = addDrawingLayer(mid.project, { above: "no such track" });
    expect(ids(up.project)[0]).toBe("Drawing 2");
    p = up.project;
    clean(p);
  });

  it("a photo sits at native pixels, scaled down only to fit, never up", () => {
    const big = addPhotoLayer(blank(), photo(1282, 300));
    expect(findLayer(big.project, big.trackId)!.transform.scale).toBe(0.5);
    const tall = addPhotoLayer(blank(), photo(100, 1444));
    expect(findLayer(tall.project, tall.trackId)!.transform.scale).toBe(0.25);
    const small = addPhotoLayer(blank(), photo(36, 64));
    const l = findLayer(small.project, small.trackId)!;
    expect(l.transform.scale).toBe(1);
    expect(l.media).toMatchObject({ width: 36, height: 64, oriented: true, path: "C:\\pics\\Cat on mat.jpg" });
    expect(l.media.id).not.toBe("");
  });

  it("refuses anything that is not a still", () => {
    expect(() => addPhotoLayer(blank(), { ...photo(), kind: "video" })).toThrow();
    expect(() => addPhotoLayer(blank(), { ...photo(), generator: { type: "solid", color: "#000000" } })).toThrow();
  });

  it("text and solid layers keep their box and label, named for their kind", () => {
    const gen = { type: "text", text: "Hi", fontFamily: "Arial", sizePx: 40, color: "#ffffff", bold: false, italic: true } as const;
    const t = addGeneratorLayer(blank(), gen, 94, 50, "Text — Hi");
    const l = findLayer(t.project, t.trackId)!;
    expect([l.kind, l.name, l.media.path, l.media.width, l.media.height]).toEqual(["text", "Text", "Text — Hi", 94, 50]);
    const s = addGeneratorLayer(blank(), { type: "solid", color: "#123456" }, 0, NaN, "Solid #123456");
    expect(findLayer(s.project, s.trackId)!.media).toMatchObject({ width: W, height: H });
  });
});

describe("removing, moving, hiding, renaming, duplicating", () => {
  it("removeLayer drops the clip and its media; the last one leaves an empty track", () => {
    const { p, photoId, drawId } = posed();
    const one = removeLayer(p, drawId);
    expect(ids(one)).toEqual(["Cat on mat"]);
    expect(one.media).toHaveLength(1);
    const none = removeLayer(setLayerHidden(one, photoId, true), photoId);
    expect(none.media).toEqual([]);
    expect(none.timeline.tracks).toEqual([{ id: photoId, kind: "video", name: "Cat on mat", muted: false, clips: [] }]);
    clean(none);
    expect(removeLayer(none, photoId)).toBe(none);
    expect(removeLayer(p, "nope")).toBe(p);
  });

  it("moveLayer reorders by layer index, clamps, and is a no-op in place", () => {
    let p = blank();
    for (const n of ["c", "b", "a"]) p = addPhotoLayer(p, photo(10, 10, `C:\\x\\${n}.png`)).project;
    const [a, b, c] = layersOf(p).map((l) => l.trackId);
    expect(ids(p)).toEqual(["a", "b", "c"]);
    expect(moveLayer(p, b!, 1)).toBe(p);
    expect(moveLayer(p, "nope", 0)).toBe(p);
    expect(ids(moveLayer(p, a!, 2))).toEqual(["b", "c", "a"]);
    expect(ids(moveLayer(p, c!, 0))).toEqual(["c", "a", "b"]);
    expect(ids(moveLayer(p, a!, 99))).toEqual(["b", "c", "a"]);
    expect(ids(moveLayer(p, c!, -5))).toEqual(["c", "a", "b"]);
    clean(moveLayer(p, a!, 2));
  });

  it("nextSelectionAfterRemove: the layer below takes the row, else the one above", () => {
    // Four layers, so the middle, top and bottom cases each land on a
    // DIFFERENT survivor: with three, top and bottom would both give the
    // middle one, and an above-first rule would still pass the middle case.
    let p = blank();
    for (const n of ["d", "c", "b", "a"]) p = addPhotoLayer(p, photo(10, 10, `C:\\x\\${n}.png`)).project;
    expect(ids(p)).toEqual(["a", "b", "c", "d"]);
    const id = (n: string): string => layersOf(p).find((l) => l.name === n)!.trackId;

    expect(nextSelectionAfterRemove(p, id("c"))).toBe(id("d")); // middle → below
    expect(nextSelectionAfterRemove(p, id("a"))).toBe(id("b")); // top → below
    expect(nextSelectionAfterRemove(p, id("d"))).toBe(id("c")); // bottom → above
    // Read before the commit: the project itself is untouched.
    expect(ids(p)).toEqual(["a", "b", "c", "d"]);

    const only = addPhotoLayer(blank(), photo()).project;
    expect(nextSelectionAfterRemove(only, layersOf(only)[0]!.trackId)).toBeNull();
    expect(nextSelectionAfterRemove(p, "nope")).toBeNull();
  });

  it("opacityOf clamps to 0..1 and reads a non-finite opacity as fully opaque", () => {
    const { p, photoId } = posed();
    const l = findLayer(p, photoId)!;
    const at = (opacity: number): number => opacityOf({ ...l, transform: { ...l.transform, opacity } });
    expect(at(0.35)).toBe(0.35);
    expect(at(1.7)).toBe(1);
    expect(at(-0.2)).toBe(0);
    expect(at(Number.NaN)).toBe(1);
    expect(at(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("hidden is written as true and DELETED when shown again, never false", () => {
    const { p, photoId } = posed();
    const hid = setLayerHidden(p, photoId, true);
    expect(findLayer(hid, photoId)!.hidden).toBe(true);
    expect(hid.timeline.tracks.find((t) => t.id === photoId)!.hidden).toBe(true);
    expect(setLayerHidden(hid, photoId, true)).toBe(hid);
    const shown = setLayerHidden(hid, photoId, false);
    expect("hidden" in shown.timeline.tracks.find((t) => t.id === photoId)!).toBe(false);
    expect(setLayerHidden(p, photoId, false)).toBe(p);
  });

  it("renameLayer trims and refuses empty or unchanged names", () => {
    const { p, photoId } = posed();
    expect(ids(renameLayer(p, photoId, "  Sky  "))).toContain("Sky");
    expect(renameLayer(p, photoId, "   ")).toBe(p);
    expect(renameLayer(p, photoId, "Cat on mat")).toBe(p);
  });

  it("duplicateLayer makes new track, clip and media ids, directly above, sharing strokes", () => {
    const { p: base, drawId } = posed();
    const p = appendStrokeTo(base, drawId, pen(4, 5));
    const d = duplicateLayer(p, drawId);
    const src = findLayer(d.project, drawId)!;
    const dup = findLayer(d.project, d.trackId)!;
    expect(dup.index).toBe(src.index - 1);
    expect(dup.name).toBe("Drawing 1 copy");
    expect(new Set([dup.trackId, dup.clipId, dup.mediaId]).has(src.trackId)).toBe(false);
    expect(dup.clipId).not.toBe(src.clipId);
    expect(dup.mediaId).not.toBe(src.mediaId);
    expect(drawingChunks(dup)).toBe(drawingChunks(src));
    expect(dup.transform).toEqual(src.transform);
    clean(d.project);

    const only = createPhotoImageProject("One", photo());
    const [l] = layersOf(only);
    const two = duplicateLayer(only, l!.trackId);
    expect(layersOf(two.project)).toHaveLength(2);
    expect(two.project.media).toHaveLength(2);
    expect(duplicateLayer(only, "nope").project).toBe(only);
  });
});

describe("transform and adjustments", () => {
  it("setLayerTransform patches, removes a crop on `crop: undefined`, and is a no-op when equal", () => {
    const { p, photoId } = posed();
    expect(setLayerTransform(p, photoId, { x: 37, crop: { x: 10, y: 5, w: 150, h: 80 } })).toBe(p);
    const moved = setLayerTransform(p, photoId, { x: 38 });
    expect(transformOf(moved, photoId)).toMatchObject({ x: 38, y: -19, scale: 0.73 });
    const uncropped = setLayerTransform(p, photoId, { crop: undefined });
    expect("crop" in transformOf(uncropped, photoId)).toBe(false);
    expect(setLayerTransform(p, "nope", { x: 1 })).toBe(p);
  });

  it("setLayerAdjust is photo-only, sanitized, and identity deletes the field", () => {
    const { p, photoId, drawId } = posed();
    const adj = { exposure: 0, brightness: 12.6, contrast: -300, highlights: 0, shadows: 0, saturation: 0, hue: 0, warmth: 0, tint: 0 };
    const a = setLayerAdjust(p, photoId, adj);
    expect(findLayer(a, photoId)!.clip.adjust).toMatchObject({ brightness: 13, contrast: -100 });
    expect(setLayerAdjust(a, photoId, { ...adj })).toBe(a);
    const back = setLayerAdjust(a, photoId, { ...adj, brightness: 0, contrast: 0 });
    expect("adjust" in findLayer(back, photoId)!.clip).toBe(false);
    expect(setLayerAdjust(p, photoId, undefined)).toBe(p);
    expect(setLayerAdjust(p, drawId, adj)).toBe(p);
  });
});

describe("strokes on layers", () => {
  it("appendStrokeTo grows a drawing layer and leaves the old snapshot alone", () => {
    const { p, photoId, drawId } = posed();
    const s = pen(10, 20);
    const q = appendStrokeTo(p, drawId, s);
    expect(drawingChunks(findLayer(q, drawId)!)).toEqual([[s]]);
    expect(drawingChunks(findLayer(p, drawId)!)).toEqual([]);
    expect(appendStrokeTo(p, photoId, s)).toBe(p);
    expect(appendStrokeTo(p, "nope", s)).toBe(p);
    clean(q);
  });

  it("eraseStrokes removes across layers in one mutation, and nothing hit is a no-op", () => {
    let { p } = posed();
    const second = addDrawingLayer(p);
    p = second.project;
    const first = layersOf(p).find((l) => l.name === "Drawing 1")!.trackId;
    const s1 = pen(1, 1);
    const s2 = pen(2, 2);
    const s3 = pen(3, 3);
    p = appendStrokeTo(appendStrokeTo(p, first, s1), first, s2);
    p = appendStrokeTo(p, second.trackId, s3);
    const q = eraseStrokes(p, new Map([[first, new Set([s1])], [second.trackId, new Set([s3])]]));
    expect(drawingChunks(findLayer(q, first)!)).toEqual([[s2]]);
    expect(drawingChunks(findLayer(q, second.trackId)!)).toEqual([]);
    expect(eraseStrokes(p, new Map([[first, new Set([pen(1, 1)])]]))).toBe(p);
    expect(eraseStrokes(p, new Map())).toBe(p);
  });
});

describe("whole-image operations", () => {
  /** Every layer's corners after an operation must be the corners before it,
   *  carried through the same operation applied to canvas points by hand —
   *  so a consistently wrong sign cannot pass the way an undo/redo pair can. */
  function expectCorners(
    before: ProjectFile,
    after: ProjectFile,
    map: (x: number, y: number) => [number, number],
  ): void {
    for (const l of layersOf(before)) {
      const w = l.media.width!;
      const h = l.media.height!;
      const from = layerCorners(l.transform, w, h, before.timeline.width, before.timeline.height);
      const to = layerCorners(transformOf(after, l.trackId), w, h, after.timeline.width, after.timeline.height);
      from.forEach(([x, y], i) => {
        const [ex, ey] = map(x, y);
        expect(to[i]![0], `${l.name} corner ${i} x`).toBeCloseTo(ex, 9);
        expect(to[i]![1], `${l.name} corner ${i} y`).toBeCloseTo(ey, 9);
      });
    }
  }

  it("rotate +90 turns the picture clockwise and swaps the canvas (641×361 → 361×641)", () => {
    const { p, photoId } = posed();
    const r = rotateImage(p, 90);
    expect([r.timeline.width, r.timeline.height]).toEqual([H, W]);
    expect(transformOf(r, photoId)).toMatchObject({ rotate: 180, x: 19, y: 37, flipH: true });
    expectCorners(p, r, (x, y) => [H - y, x]);
    clean(r);
  });

  it("rotate −90 turns it anticlockwise", () => {
    const { p, photoId } = posed();
    const r = rotateImage(p, -90);
    expect(transformOf(r, photoId)).toMatchObject({ rotate: 0, x: -19, y: -37 });
    expectCorners(p, r, (x, y) => [y, W - x]);
  });

  it("+90 then −90, four +90s, and each flip twice all come back exactly", () => {
    const { p } = posed();
    const same = (q: ProjectFile): void => {
      expect(q.timeline.width).toBe(W);
      expect(q.timeline.height).toBe(H);
      expect(q.timeline.tracks).toEqual(p.timeline.tracks);
    };
    same(rotateImage(rotateImage(p, 90), -90));
    same(rotateImage(rotateImage(rotateImage(rotateImage(p, 90), 90), 90), 90));
    same(flipImage(flipImage(p, "h"), "h"));
    same(flipImage(flipImage(p, "v"), "v"));
  });

  it("flips mirror every layer about the canvas centre", () => {
    const { p, photoId, drawId } = posed();
    const h = flipImage(p, "h");
    // 90° + flipH: the angle reverses (270) as the flip toggles off.
    expect(transformOf(h, photoId)).toMatchObject({ rotate: 270, flipH: false, flipV: false, x: -37, y: -19 });
    expect(transformOf(h, drawId)).toMatchObject({ rotate: 180, flipH: true, flipV: true, x: 50, y: 22 });
    expectCorners(p, h, (x, y) => [W - x, y]);
    const v = flipImage(p, "v");
    expect(transformOf(v, photoId)).toMatchObject({ rotate: 270, flipH: true, flipV: true, x: 37, y: 19 });
    expectCorners(p, v, (x, y) => [x, H - y]);
  });

  it("crop re-centres layers on the new canvas and keeps their scale", () => {
    const { p, photoId } = posed();
    const c = cropImage(p, { x: 100, y: 40, w: 301, h: 211 });
    expect([c.timeline.width, c.timeline.height]).toEqual([301, 211]);
    // x = 37 − (100 + 150.5 − 320.5), y = −19 − (40 + 105.5 − 180.5)
    expect(transformOf(c, photoId)).toMatchObject({ x: 107, y: 16, scale: 0.73, rotate: 90 });
    expectCorners(p, c, (x, y) => [x - 100, y - 40]);
    clean(c);
  });

  it("crop clamps a rect that hangs off the canvas, rounds it, and ignores the whole canvas", () => {
    const { p } = posed();
    const c = cropImage(p, { x: -20.4, y: 300.6, w: 100, h: 500 });
    expect([c.timeline.width, c.timeline.height]).toEqual([80, 60]);
    expectCorners(p, c, (x, y) => [x, y - 301]);
    expect(cropImage(p, { x: 0, y: 0, w: W, h: H })).toBe(p);
    expect(cropImage(p, { x: -5, y: -5, w: W + 10, h: H + 10 })).toBe(p);
    expect(cropImage(p, { x: NaN, y: 0, w: 10, h: 10 })).toBe(p);
    // Never below 1 × 1.
    const tiny = cropImage(p, { x: 700, y: 400, w: 5, h: 5 });
    expect([tiny.timeline.width, tiny.timeline.height]).toEqual([1, 1]);
  });

  it("resizeCanvas anchors at the centre, to the whole pixel, and keeps any integer side", () => {
    const { p, photoId } = posed();
    // 641 → 1000 is an ODD change (359): the old picture lands trunc(359/2) =
    // 179 px in, so every layer shifts −0.5 against the new centre. 361 → 99
    // is even (−262): no shift.
    const r = resizeCanvas(p, 1000.4, 99);
    expect([r.timeline.width, r.timeline.height]).toEqual([1000, 99]);
    expect(transformOf(r, photoId)).toMatchObject({ x: 36.5, y: -19, scale: 0.73, rotate: 90 });
    expectCorners(p, r, (x, y) => [x + 179, y - 131]);
    // An even change on both axes leaves every transform exactly as it was.
    const even = resizeCanvas(p, W + 10, H - 4);
    expect(transformOf(even, photoId)).toBe(transformOf(p, photoId));
    expectCorners(p, even, (x, y) => [x + 5, y - 2]);
    expect(resizeCanvas(p, W, H)).toBe(p);
    expect(resizeCanvas(p, NaN, 5)).toBe(p);
    expect(resizeCanvas(p, 70000, 0).timeline).toMatchObject({ width: 65535, height: 1 });
  });

  it("with no layers: a square canvas has nothing to turn; others still swap", () => {
    const sq = blank(500, 500);
    expect(rotateImage(sq, 90)).toBe(sq);
    expect(flipImage(sq, "h")).toBe(sq);
    const wide = rotateImage(blank(), -90);
    expect([wide.timeline.width, wide.timeline.height]).toEqual([H, W]);
  });
});

describe("whole pixels at 100% (a soft export otherwise)", () => {
  /** The layer's top-left in canvas px (the matrix's translation), which is
   *  where every source pixel boundary lands relative to. */
  const origin = (p: ProjectFile, trackId: string): [number, number] => {
    const l = findLayer(p, trackId)!;
    const m = layerToCanvas(l.transform, l.media.width!, l.media.height!, p.timeline.width, p.timeline.height);
    return [m[4], m[5]];
  };
  const whole = (p: ProjectFile, trackId: string): void => {
    const [e, f] = origin(p, trackId);
    expect(Number.isInteger(e), `x origin ${e}`).toBe(true);
    expect(Number.isInteger(f), `y origin ${f}`).toBe(true);
  };

  it("an added photo lands on whole pixels, the nudge differing per axis", () => {
    // 641×361 canvas. 200×100: odd across, odd down. 201×100: even across.
    const a = addPhotoLayer(blank(), photo(200, 100));
    expect(transformOf(a.project, a.trackId)).toMatchObject({ x: 0.5, y: 0.5, scale: 1 });
    whole(a.project, a.trackId);
    const b = addPhotoLayer(blank(), photo(201, 100));
    expect(transformOf(b.project, b.trackId)).toMatchObject({ x: 0, y: 0.5 });
    whole(b.project, b.trackId);
    // Scaled down to fit: resampled anyway, so exactly centred.
    const big = addPhotoLayer(blank(), photo(1282, 300));
    expect(transformOf(big.project, big.trackId)).toMatchObject({ x: 0, y: 0, scale: 0.5 });
  });

  it("text and solid layers land on whole pixels too", () => {
    const gen = { type: "text", text: "Hi", fontFamily: "Arial", sizePx: 40, color: "#ffffff", bold: false, italic: false } as const;
    const t = addGeneratorLayer(blank(), gen, 94, 50, "Text — Hi");
    expect(transformOf(t.project, t.trackId)).toMatchObject({ x: 0.5, y: 0.5 });
    whole(t.project, t.trackId);
    const s = addGeneratorLayer(blank(640, 361), { type: "solid", color: "#123456" }, 98, 60, "Solid");
    expect(transformOf(s.project, s.trackId)).toMatchObject({ x: 0, y: 0.5 });
    whole(s.project, s.trackId);
  });

  it("alignToPixels agrees with createPhotosImageProject for a later picture", () => {
    const made = createPhotosImageProject("Two", [photo(641, 361, "C:\\a\\canvas.png"), photo(200, 101, "C:\\a\\later.png")]);
    const later = layersOf(made)[0]!;
    expect(later.name).toBe("later");
    const aligned = alignToPixels(
      { ...later.transform, x: 0, y: 0 },
      200,
      101,
      made.timeline.width,
      made.timeline.height,
    );
    expect([later.transform.x, later.transform.y]).toEqual([aligned.x, aligned.y]);
    expect([later.transform.x, later.transform.y]).toEqual([0.5, 0]);
    whole(made, later.trackId);
  });

  it("alignToPixels reads rotation and crop, and leaves a scaled or aligned layer alone", () => {
    // Rotated 90°: across the canvas the layer spans its HEIGHT (100, odd
    // against 641), down it its WIDTH (201, even against 361).
    const t = { ...setRot(), rotate: 90 as const };
    const r = alignToPixels(t, 201, 100, W, H);
    const m = layerToCanvas(r, 201, 100, W, H);
    expect(Number.isInteger(m[4]) && Number.isInteger(m[5])).toBe(true);
    expect([r.x, r.y]).toEqual([0.5, 0]);
    // A crop 51 px wide centres on 25.5: the nudge follows the crop, not the box.
    const c = alignToPixels({ ...setRot(), crop: { x: 3, y: 0, w: 51, h: 100 } }, 201, 100, W, H);
    expect([c.x, c.y]).toEqual([0, 0.5]);
    const scaled = { ...setRot(), scale: 0.5 };
    expect(alignToPixels(scaled, 200, 100, W, H)).toBe(scaled);
    const done = { ...setRot(), x: 0.5, y: 0.5 };
    expect(alignToPixels(done, 200, 100, W, H)).toBe(done);
  });

  it("a resize by an odd amount on both axes keeps whole-pixel layers whole", () => {
    let p = blank();
    const a = addPhotoLayer(p, photo(200, 100));
    p = setLayerTransform(a.project, a.trackId, { x: 37.5, y: -18.5 }); // moved, still whole
    whole(p, a.trackId);
    // Each row: the size, and where the old picture's top-left lands in the
    // new canvas — half the change rounded toward zero (an odd grow adds its
    // pixel on the right/bottom, an odd shrink trims it from there).
    const rows = [
      [W + 3, H - 7, 1, -3],
      [W - 1, H + 1, 0, 0],
      [W + 2, H + 5, 1, 2],
    ] as const;
    for (const [w, h, dx, dy] of rows) {
      const r = resizeCanvas(p, w, h);
      whole(r, a.trackId);
      const [e0, f0] = origin(p, a.trackId);
      const [e1, f1] = origin(r, a.trackId);
      expect([e1 - e0, f1 - f0]).toEqual([dx, dy]);
    }
  });

  it("a resize and its reverse are an exact round trip, and an odd shrink trims the right/bottom", () => {
    // A: moved off centre, on whole pixels. B: flush with the top-left corner
    // (201×100 at x −220, y −130.5 on 641×361 → top-left at 0,0), the layer
    // that would lose its first column and row to a left/top trim.
    let p = blank();
    const a = addPhotoLayer(p, photo(200, 100));
    p = setLayerTransform(a.project, a.trackId, { x: 37.5, y: -18.5 });
    const b = addPhotoLayer(p, photo(201, 100));
    p = setLayerTransform(b.project, b.trackId, { x: -220, y: -130.5 });
    expect(origin(p, b.trackId)).toEqual([0, 0]);
    const pose = (q: ProjectFile, id: string): number[] => {
      const t = transformOf(q, id);
      return [t.x, t.y, ...origin(q, id)];
    };
    // Each row: the size, and B's top-left there. A 1 px shrink comes off the
    // right/bottom, so B keeps its first column and row; a 5 px one takes 2
    // from the top and 3 from the bottom.
    const rows = [
      [W + 1, H + 1, 0, 0],
      [W - 1, H - 1, 0, 0],
      [W + 3, H - 5, 1, -2],
    ] as const;
    for (const [w, h, bx, by] of rows) {
      const there = resizeCanvas(p, w, h);
      expect(origin(there, b.trackId)).toEqual([bx, by]);
      const back = resizeCanvas(there, W, H);
      expect([back.timeline.width, back.timeline.height]).toEqual([W, H]);
      expect(pose(back, a.trackId)).toEqual(pose(p, a.trackId));
      expect(pose(back, b.trackId)).toEqual(pose(p, b.trackId));
    }
  });
});

describe("setBackground", () => {
  it("stores transparent or a normalized colour; unreadable or unchanged is a no-op", () => {
    const p = blank();
    expect(setBackground(p, "#ABC").image).toEqual({ background: "#aabbcc" });
    expect(setBackground(p, "transparent").image).toEqual({ background: "transparent" });
    expect(setBackground(p, "red")).toBe(p);
    expect(setBackground(p, "#FFFFFF")).toBe(p);
  });
});

describe("drawingTarget", () => {
  /** Top → bottom: D1 (drawing), T (text), D2 (HIDDEN drawing), P (photo). */
  function stack(): { p: ProjectFile; d1: string; t: string; d2: string; ph: string } {
    let p = blank();
    const ph = addPhotoLayer(p, photo());
    const d2 = addDrawingLayer(ph.project);
    const t = addGeneratorLayer(d2.project, { type: "solid", color: "#000000" }, 10, 10, "Solid");
    const d1 = addDrawingLayer(t.project);
    p = setLayerHidden(d1.project, d2.trackId, true);
    return { p, d1: d1.trackId, t: t.trackId, d2: d2.trackId, ph: ph.trackId };
  }

  it("skips a hidden drawing above the selection and finds the nearest visible one", () => {
    const { p, d1, d2, ph } = stack();
    expect(drawingTarget(p, ph)).toEqual({ trackId: d1 });
    expect(drawingTarget(p, d2)).toEqual({ trackId: d1 });
    expect(drawingTarget(p, d1)).toEqual({ trackId: d1 });
    expect(drawingTarget(p, null)).toEqual({ trackId: d1 });
    expect(drawingTarget(p, "not a layer")).toEqual({ trackId: d1 });
  });

  it("returns the selection itself when it is a visible drawing, even with another above", () => {
    const { p, d1, d2 } = stack();
    const shown = setLayerHidden(p, d2, false);
    expect(drawingTarget(shown, d2)).toEqual({ trackId: d2 });
    expect(drawingTarget(shown, null)).toEqual({ trackId: d1 });
  });

  it("skips a 0%-opacity drawing as it skips a hidden one (nothing drawn there shows)", () => {
    const { p, d1, d2, ph } = stack();
    // D2 visible again but at 0%: selected, it is NOT the target — D1 above is.
    const faded = setLayerTransform(setLayerHidden(p, d2, false), d2, { opacity: 0 });
    expect(drawingTarget(faded, d2)).toEqual({ trackId: d1 });
    // A barely visible one still is a target.
    const faint = setLayerTransform(faded, d2, { opacity: 0.01 });
    expect(drawingTarget(faint, d2)).toEqual({ trackId: d2 });
    // The topmost drawing at 0% with nothing selected: the next visible one.
    const topGone = setLayerTransform(faint, d1, { opacity: 0 });
    expect(drawingTarget(topGone, null)).toEqual({ trackId: d2 });
    // No drawable drawing at all: a new layer above the selection.
    const none = setLayerTransform(topGone, d2, { opacity: 0 });
    expect(drawingTarget(none, ph)).toEqual({ create: { above: ph } });
  });

  it("creates one directly above the selection (top without one) when none is drawable", () => {
    const { p, d1, ph } = stack();
    const none = setLayerHidden(p, d1, true);
    expect(drawingTarget(none, ph)).toEqual({ create: { above: ph } });
    expect(drawingTarget(none, null)).toEqual({ create: { above: null } });
    expect(drawingTarget(blank(), null)).toEqual({ create: { above: null } });
  });
});

describe("validateImageProject", () => {
  const P = encodePoints(new Float32Array([5, 6, 0.4, 9, 12, 0.9]));
  const s1: Stroke = { t: "pen", c: "#aa0011", w: 3, o: 1, p: P };
  const bad = { t: "pen", c: "#aa0011", w: 3, o: 1, p: "@@@@@@@@@@@@@@@@" };
  const s3: Stroke = { t: "rect", c: "#00ff88", w: 2, a: [1, 2], b: [40, 30] };
  const tf = (patch: Partial<ClipTransform> = {}): ClipTransform => ({
    rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1, ...patch,
  });
  const clip = (id: string, mediaId: string, patch: Partial<Clip> = {}): Clip => ({
    id, mediaId, timelineStart: 0, srcIn: 0, srcOut: 1, speed: 1, transform: tf(), audio: defaultAudio(), ...patch,
  });
  const track = (id: string, name: string, clips: Clip[], kind: Track["kind"] = "video"): Track => ({
    id, kind, name, muted: false, clips,
  });
  const photoRef: MediaRef = { id: "m-photo", ...photo() };
  const drawRef = (chunks: unknown): MediaRef =>
    ({ id: "m-draw", path: "Drawing", size: 0, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: W, height: H, generator: { type: "drawing", chunks } }) as MediaRef;
  const project = (media: MediaRef[], tracks: Track[], image: unknown = { background: "#ffffff" }): ProjectFile =>
    ({ ...blank(), media, timeline: { ...blank().timeline, tracks }, image }) as ProjectFile;

  it("puts a crafted file into the layer model, dropping exactly one bad stroke", () => {
    const audioRef: MediaRef = { id: "m-aud", path: "C:\\a\\x.mp3", size: 1, mtimeMs: 1, kind: "audio", duration: 9, hasAudio: true };
    const input = project(
      [photoRef, drawRef([[s1, bad, s3]]), audioRef],
      [
        track("t1", "Cat", [
          clip("c1", "m-photo", { timelineStart: 3, srcIn: 1, srcOut: 5, speed: 2, transform: tf({ scale: 0, x: 4 }), keyframes: { opacity: [{ t: 0, v: 1 }] } }),
          clip("c2", "m-photo", { timelineStart: 9 }),
        ]),
        track("t2", "Cat again", [clip("c3", "m-photo", { transform: tf({ y: -8 }) })]),
        track("t3", "Ink", [clip("c4", "m-draw")]),
        track("ta", "Audio", [clip("c5", "m-aud")], "audio"),
      ],
      { background: "red" },
    );
    const out = validateImageProject(input);
    expect(out.droppedStrokes).toBe(1);
    const copyId = out.project.timeline.tracks[1]!.clips[0]!.mediaId;
    expect(copyId).not.toBe("m-photo");
    expect(out.project.media).toEqual([photoRef, drawRef([[s1, s3]]), { ...photoRef, id: copyId }]);
    expect(out.project.timeline.tracks).toEqual([
      track("t1", "Cat", [clip("c1", "m-photo", { transform: tf({ x: 4 }) })]),
      track("t2", "Cat again", [clip("c3", copyId, { transform: tf({ y: -8 }) })]),
      track("t3", "Ink", [clip("c4", "m-draw")]),
    ]);
    expect(out.project.image).toEqual({ background: "transparent" });
    expect(out.notes).toEqual([
      "Removed 1 audio track.",
      "Removed 1 extra clip.",
      "Skipped 1 damaged stroke.",
    ]);
    expect(input.media).toHaveLength(3); // the input is not touched
    clean(out.project);
  });

  it("hands a clean project back as the same reference, also after a JSON round trip", () => {
    const { p: posedP, photoId, drawId } = posed();
    let p = appendStrokeTo(posedP, drawId, pen(3, 4, "#abcdef"));
    p = setLayerAdjust(p, photoId, { exposure: 0, brightness: 20, contrast: 0, highlights: 0, shadows: 0, saturation: -30, hue: 45, warmth: 0, tint: 0 });
    p = setLayerHidden(p, photoId, true);
    p = setBackground(p, "#101010");
    p = { ...p, image: { ...p.image!, export: { format: "webp", quality: 80, size: { w: 300, h: 200 } } } };
    const r = validateImageProject(p);
    expect(r.project).toBe(p);
    expect(r).toMatchObject({ droppedStrokes: 0, notes: [] });
    const raw = JSON.parse(JSON.stringify(p)) as ProjectFile;
    expect(validateImageProject(raw).project).toBe(raw);
    const photoOnly = createPhotoImageProject("Ph", photo(36, 64));
    expect(validateImageProject(photoOnly).project).toBe(photoOnly);
    const empty = blank();
    expect(validateImageProject(empty).project).toBe(empty);
  });

  it("drops layers that are not stills or have no media, and media no layer uses", () => {
    const vid: MediaRef = { id: "m-vid", path: "C:\\v.mp4", size: 1, mtimeMs: 1, kind: "video", duration: 3, hasAudio: false, width: 64, height: 36 };
    const orphan = { ...drawRef([[bad]]), id: "m-orphan" };
    const out = validateImageProject(
      project([photoRef, vid, orphan], [
        track("t1", "Vid", [clip("c1", "m-vid")]),
        track("t2", "Ghost", [clip("c2", "m-gone")]),
        track("t3", "Cat", [clip("c3", "m-photo")]),
      ]),
    );
    expect(out.project.media).toEqual([photoRef]);
    expect(out.project.timeline.tracks.map((t) => t.id)).toEqual(["t3"]);
    expect(out.notes).toEqual(["Removed 2 layers that are not an image."]);
    expect(out.droppedStrokes).toBe(0); // the orphan was dropped whole, not read
  });

  it("repairs a layer's transform into something a canvas can draw", () => {
    const t = tf({ opacity: 1.5, rotate: 45 as 0, scale: 1e9, x: NaN, crop: { x: -1, y: 0, w: 5, h: 5 } });
    const out = validateImageProject(project([photoRef], [track("t1", "Cat", [clip("c1", "m-photo", { transform: t })])]));
    expect(out.project.timeline.tracks[0]!.clips[0]!.transform).toEqual(tf({ opacity: 1, rotate: 0, scale: 1e4, x: 0 }));
    expect(out.notes).toEqual([]); // repairs, not removals
    const low = validateImageProject(project([photoRef], [track("t1", "Cat", [clip("c1", "m-photo", { transform: tf({ scale: 1e-9, opacity: -2 }) })])]));
    expect(low.project.timeline.tracks[0]!.clips[0]!.transform).toMatchObject({ scale: 1e-4, opacity: 0 });
    const none = validateImageProject(project([photoRef], [track("t1", "Cat", [clip("c1", "m-photo", { transform: undefined })])]));
    expect(none.project.timeline.tracks[0]!.clips[0]!.transform).toEqual(tf());
  });

  it("reads malformed new fields as absent", () => {
    const hid = { ...track("t1", "Cat", [clip("c1", "m-photo", { adjust: 5 as never })]), hidden: "yes" } as unknown as Track;
    const ink = track("t2", "Ink", [clip("c2", "m-draw", { adjust: { brightness: 50 } as never })]);
    const out = validateImageProject(project([photoRef, drawRef([])], [ink, hid], null));
    const [t2, t1] = out.project.timeline.tracks;
    expect("hidden" in t1!).toBe(false);
    expect("adjust" in t1!.clips[0]!).toBe(false);
    expect("adjust" in t2!.clips[0]!).toBe(false); // adjustments are for photos only
    expect(out.project.image).toEqual({ background: "transparent" });

    const adj = validateImageProject(
      project([photoRef], [track("t1", "Cat", [clip("c1", "m-photo", { adjust: { brightness: 20.4, hue: 999, junk: 1 } as never })])]),
    );
    expect(adj.project.timeline.tracks[0]!.clips[0]!.adjust).toEqual({
      exposure: 0, brightness: 20, contrast: 0, highlights: 0, shadows: 0, saturation: 0, hue: 180, warmth: 0, tint: 0,
    });
  });

  it("re-chunks damaged drawing data: non-arrays, empty and oversized chunks", () => {
    const many = Array.from({ length: 300 }, (_, i) => pen(i, i));
    const out = validateImageProject(project([drawRef([[], "junk", many, [s1]])], [track("t1", "Ink", [clip("c1", "m-draw")])]));
    const chunks = (out.project.media[0]!.generator as { chunks: Stroke[][] }).chunks;
    expect(chunks.map((c) => c.length)).toEqual([256, 44, 1]);
    expect(chunks[2]).toEqual([s1]);
    expect(strokeCount(chunks)).toBe(301);
    expect(out.notes).toEqual(["Skipped damaged drawing data."]);
    const notArray = validateImageProject(project([drawRef("x")], [track("t1", "Ink", [clip("c1", "m-draw")])]));
    expect((notArray.project.media[0]!.generator as { chunks: Stroke[][] }).chunks).toEqual([]);
    expect(notArray.notes).toEqual(["Skipped damaged drawing data."]);
  });

  it("normalizes the image block and the canvas silently", () => {
    const out = validateImageProject({
      ...project([], [track("t0", "Layer", [])], {
        background: "#ABC",
        export: { format: "jpeg", quality: 250.7, size: { w: 300.4, h: 0 } },
        keep: 1,
      }),
      timeline: { ...blank().timeline, width: 641.6, height: 0, tracks: [track("t0", "Layer", []), track("t9", "Spare", [])] },
    });
    expect(out.project.image).toEqual({ background: "#aabbcc", export: { format: "jpeg", quality: 100, size: { w: 300, h: 1 } }, keep: 1 });
    expect([out.project.timeline.width, out.project.timeline.height]).toEqual([642, 1]);
    expect(out.project.timeline.tracks.map((t) => t.id)).toEqual(["t0"]);
    expect(out.notes).toEqual([]);
    const badFormat = validateImageProject(project([], [track("t0", "Layer", [])], { background: "transparent", export: { format: "gif", quality: 5, size: 50 } }));
    expect(badFormat.project.image).toEqual({ background: "transparent" });
    // A PDF export (0.9.5) is remembered like the picture formats.
    const pdf = validateImageProject(project([], [track("t0", "Layer", [])], { background: "transparent", export: { format: "pdf", quality: 100, size: 25 } }));
    expect(pdf.project.image).toEqual({ background: "transparent", export: { format: "pdf", quality: 100, size: 25 } });
  });

  it("gives a generator an unusable box the canvas size, and drops an empty placeholder once layers exist", () => {
    const solid: MediaRef = { id: "m-s", path: "Solid", size: 0, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: 0, generator: { type: "solid", color: "#000000" } };
    const out = validateImageProject(project([solid], [track("t0", "Layer", []), track("t1", "Solid", [clip("c1", "m-s")])]));
    expect(out.project.media[0]).toMatchObject({ width: W, height: H });
    expect(out.project.timeline.tracks.map((t) => t.id)).toEqual(["t1"]);
  });
});

/* ------------------------------------------------------------------ */
/* Cut out (0.9.7): pieces, spots, squish                              */
/* ------------------------------------------------------------------ */

describe("Cut out in the layer model", () => {
  /** An outline of `n` points in the stored form (little-endian Uint16 pairs,
   *  base64), with values that differ on both axes. */
  const outline = (n: number, k: "polygon" | "lasso" = "polygon"): Extract<CutShape, { p: string }> => {
    const b = new Uint8Array(n * 4);
    const dv = new DataView(b.buffer);
    for (let i = 0; i < n; i++) {
      dv.setUint16(i * 4, (i * 997 + 11) % 65536, true);
      dv.setUint16(i * 4 + 2, (i * 313 + 7) % 65536, true);
    }
    let s = "";
    for (const x of b) s += String.fromCharCode(x);
    return { k, p: btoa(s) };
  };
  const tf = (patch: Partial<ClipTransform> = {}): ClipTransform => ({
    rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1, ...patch,
  });
  const photoClip = (patch: Partial<Clip> = {}): Clip => ({
    id: "c", mediaId: "m", timelineStart: 0, srcIn: 0, srcOut: 1, speed: 1, transform: tf(), audio: defaultAudio(), ...patch,
  });
  /** A 400×300 photo; not the canvas size, not square. */
  const pic: MediaRef = { id: "m", ...photo(400, 300) };

  /** A photo with a piece cut from it above it: the piece's box is not at
   *  the origin and not square, its outline a lasso, the source's spot the
   *  same box and outline. */
  function cutProject(): { p: ProjectFile; srcId: string; pieceId: string; shape: CutShape } {
    const a = addPhotoLayer(blank(), photo(400, 300));
    const src = findLayer(a.project, a.trackId)!;
    const shape = outline(5, "lasso");
    const box: CutBox = [30.5, 40, 120, 70];
    const ins = insertLayer(
      a.project,
      "Cut-out 1",
      { ...src.media, id: "piece-media" },
      { ...src.transform, crop: { x: 30.5, y: 40, w: 120, h: 70 } },
      a.trackId,
      { piece: { box, shape } },
    );
    const s = findLayer(ins.project, a.trackId)!;
    const p = withClipOf(ins.project, a.trackId, { ...s.clip, holes: [{ of: ins.trackId, box, shape }] });
    return { p, srcId: a.trackId, pieceId: ins.trackId, shape };
  }
  function withClipOf(p: ProjectFile, trackId: string, clip: Clip): ProjectFile {
    return {
      ...p,
      timeline: { ...p.timeline, tracks: p.timeline.tracks.map((t) => (t.id === trackId ? { ...t, clips: [clip] } : t)) },
    };
  }

  it("a 0.9.6 image project cleans to the same object, with no new key", () => {
    const { p: posedP, photoId, drawId } = posed();
    let p = appendStrokeTo(posedP, drawId, pen(3, 4));
    p = setLayerAdjust(p, photoId, { exposure: 0, brightness: 20, contrast: 0, highlights: 0, shadows: 0, saturation: -30, hue: 45, warmth: 0, tint: 0 });
    p = addGeneratorLayer(p, { type: "solid", color: "#336699" }, 90, 40, "Solid").project;
    const raw = JSON.parse(JSON.stringify(p)) as ProjectFile;
    const r = validateImageProject(raw);
    expect(r.project).toBe(raw);
    expect(JSON.stringify(r.project)).toBe(JSON.stringify(p));
    expect(JSON.stringify(r.project)).not.toMatch(/"(piece|holes|sy)"/);
    expect(hasCuts(raw)).toBe(false);
  });

  it("a clean project with a piece and its spot is handed back as the same reference", () => {
    const { p } = cutProject();
    const raw = JSON.parse(JSON.stringify(p)) as ProjectFile;
    const r = validateImageProject(raw);
    expect(r.project).toBe(raw);
    expect(r.notes).toEqual([]);
    expect(hasCuts(raw)).toBe(true);
  });

  it("cleanClip keeps a valid piece and holes and fixes a missing crop", () => {
    const shape = outline(4);
    const c = photoClip({
      piece: { box: [-20, 250, 100, 80], shape },
      holes: [{ of: "t-1", box: [5, 6, 7, 8], c: "none" }, { of: "t-2", box: [1, 2, 3, 4], shape: { k: "ellipse" }, c: "#a0b0c0" }],
    });
    const out = cleanClip(c, pic, newCutBudget());
    // The window is the box clipped to the 400×300 picture: x from 0 (not
    // −20), y up to 300 (not 330).
    expect(out.transform!.crop).toEqual({ x: 0, y: 250, w: 80, h: 50 });
    expect(out.piece).toBe(c.piece);
    expect(out.holes).toBe(c.holes);
    // Already windowed: same reference.
    expect(cleanClip(out, pic, newCutBudget())).toBe(out);
  });

  it("a piece whose box misses the picture becomes a plain photo", () => {
    const out = cleanClip(photoClip({ piece: { box: [500, 10, 50, 50] } }), pic, newCutBudget());
    expect(out.piece).toBeUndefined();
    expect("piece" in out).toBe(false);
    expect(out.transform!.crop).toBeUndefined();
  });

  it("cleanClip keeps a box of 6e8 source px and drops one of 2e9", () => {
    const big = cleanClip(photoClip({ transform: tf({ crop: { x: 0, y: 0, w: 10, h: 10 } }), piece: { box: [-6e8, 0, 6e8, 6e8] } }), pic, newCutBudget());
    expect(big.piece!.box).toEqual([-6e8, 0, 6e8, 6e8]);
    expect(cleanCutBox([0, 0, 2e9, 5])).toBeNull();
    expect(cleanCutBox([2e9, 0, 5, 5])).toBeNull();
    expect(cleanCutBox([0, -2e9, 5, 5])).toBeNull();
    const huge = cleanClip(photoClip({ piece: { box: [0, 0, 2e9, 5] } }), pic, newCutBudget());
    expect(huge.piece).toBeUndefined();
    for (const bad of [[1, 2, 3], [1, 2, 3, 4, 5], [1, 2, 0, 4], [1, 2, 3, -4], [1, NaN, 3, 4], ["1", 2, 3, 4], { 0: 1, 1: 2, 2: 3, 3: 4, length: 4 }, null]) {
      expect(cleanCutBox(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("validateImageProject drops a hole whose piece is gone, and a hole of the layer it sits on", () => {
    const { p, srcId, pieceId } = cutProject();
    // The piece also holds a spot of itself; the source a spot of a piece
    // that no longer exists (deleted in an older Taroting).
    const piece = findLayer(p, pieceId)!;
    const src = findLayer(p, srcId)!;
    let q = withClipOf(p, pieceId, { ...piece.clip, holes: [{ of: pieceId, box: [1, 2, 3, 4] }] });
    q = withClipOf(q, srcId, { ...src.clip, holes: [{ of: "gone", box: [9, 9, 9, 9] }, ...src.clip.holes!] });
    const out = validateImageProject(JSON.parse(JSON.stringify(q)) as ProjectFile).project;
    expect(findLayer(out, pieceId)!.clip.holes).toBeUndefined();
    expect("holes" in findLayer(out, pieceId)!.clip).toBe(false);
    expect(findLayer(out, srcId)!.clip.holes!.map((h) => h.of)).toEqual([pieceId]);
    // A spot whose piece is a photo without `piece` is dangling too.
    const plain = withClipOf(p, pieceId, (() => { const c = { ...piece.clip }; delete c.piece; return c; })());
    expect(findLayer(validateImageProject(plain).project, srcId)!.clip.holes).toBeUndefined();
  });

  it("cleanClip caps holes at 64 and drops bad entries one by one", () => {
    const good = (i: number): ClipHole => ({ of: `t${i}`, box: [i, i, 10, 10] });
    const holes: unknown[] = [];
    for (let i = 0; i < 70; i++) holes.push(good(i));
    holes[3] = { of: "", box: [1, 1, 1, 1] };
    holes[4] = { of: "x".repeat(65), box: [1, 1, 1, 1] };
    holes[5] = { of: "t5", box: [1, 1, 0, 1] };
    holes[6] = "nope";
    holes[7] = { of: "t7", box: [1, 1, 1, 1], c: "red" };
    holes[8] = { of: "t8", box: [1, 1, 1, 1], c: "#ABCDEF", extra: 1 };
    const out = cleanClip(photoClip({ holes: holes as ClipHole[] }), pic, newCutBudget()).holes!;
    // 64 kept, of which 4 were bad: 60 left; nothing past the 64th survives.
    expect(out).toHaveLength(60);
    expect(out.map((h) => h.of)).not.toContain("t64");
    expect(out.find((h) => h.of === "t7")).toEqual({ of: "t7", box: [1, 1, 1, 1] });
    expect(out.find((h) => h.of === "t8")).toEqual({ of: "t8", box: [1, 1, 1, 1], c: "#abcdef" });
    expect(out[0]).toBe(holes[0]);
    expect(cleanClip(photoClip({ holes: [] }), pic, newCutBudget()).holes).toBeUndefined();
    expect(cleanClip(photoClip({ holes: "x" as unknown as ClipHole[] }), pic, newCutBudget()).holes).toBeUndefined();
  });

  it("cleanClip leaves out a bad outline and keeps the cut as its box", () => {
    const box: CutBox = [10, 20, 30, 40];
    for (const shape of [{ k: "lasso", p: "a" }, { k: "star" }, { k: "polygon", p: outline(2).p }, "x", { k: "lasso", p: "!".repeat(8) }]) {
      const out = cleanClip(photoClip({ piece: { box, shape: shape as CutShape }, holes: [{ of: "t", box, shape: shape as CutShape }] }), pic, newCutBudget());
      expect(out.piece, JSON.stringify(shape)).toEqual({ box });
      expect(out.holes, JSON.stringify(shape)).toEqual([{ of: "t", box }]);
    }
    // An ellipse is cleaned to exactly its kind.
    const e = cleanClip(photoClip({ piece: { box, shape: { k: "ellipse", p: "junk" } as unknown as CutShape } }), pic, newCutBudget());
    expect(e.piece).toEqual({ box, shape: { k: "ellipse" } });
  });

  it("the outline budget is shared by the whole project, top layer first", () => {
    const { p, pieceId } = cutProject();
    // Four more photos, each with 64 spots of the piece, every spot holding a
    // 1000-point outline: 256,000 points against a budget of 200,000.
    const big = outline(1000);
    let q = p;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const a = addPhotoLayer(q, photo(400, 300, `C:\\pics\\p${i}.jpg`));
      const l = findLayer(a.project, a.trackId)!;
      const holes: ClipHole[] = [];
      for (let j = 0; j < 64; j++) holes.push({ of: pieceId, box: [j, 0, 10, 10], shape: big });
      q = withClipOf(a.project, a.trackId, { ...l.clip, holes });
      ids.push(a.trackId);
    }
    const out = validateImageProject(JSON.parse(JSON.stringify(q)) as ProjectFile).project;
    const shaped = (id: string): number => findLayer(out, id)!.clip.holes!.filter((h) => h.shape !== undefined).length;
    // Layers were added on top, so ids[3] is the topmost and spends first.
    expect([shaped(ids[3]!), shaped(ids[2]!), shaped(ids[1]!), shaped(ids[0]!)]).toEqual([64, 64, 64, 8]);
    // Every spot is kept; the ones past the budget as their box.
    expect(findLayer(out, ids[0]!)!.clip.holes).toHaveLength(64);
    // The piece's own 5-point lasso sits below the four photos: spent out.
    expect(findLayer(out, pieceId)!.clip.piece!.shape).toBeUndefined();
    // cleanClip with an explicit budget spends from it.
    const budget = { left: 1500 };
    expect(cleanClip(photoClip({ piece: { box: [0, 0, 5, 5], shape: big } }), pic, budget).piece!.shape).toBe(big);
    expect(budget.left).toBe(500);
    expect(cleanClip(photoClip({ piece: { box: [0, 0, 5, 5], shape: big } }), pic, budget).piece!.shape).toBeUndefined();
    expect(budget.left).toBe(500);
  });

  it("cleanClip removes piece and holes from text, drawing and colour layers", () => {
    const c = photoClip({ piece: { box: [1, 2, 3, 4] }, holes: [{ of: "t", box: [1, 2, 3, 4] }] });
    const out = cleanClip(c, null, newCutBudget());
    expect("piece" in out || "holes" in out).toBe(false);
    // Through the loader: a solid layer carrying both comes out without them.
    const solid: MediaRef = { id: "m-s", path: "Solid", size: 0, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: 50, height: 60, generator: { type: "solid", color: "#000000" } };
    const proj = { ...blank(), media: [solid], timeline: { ...blank().timeline, tracks: [{ id: "t1", kind: "video", name: "S", muted: false, clips: [{ ...c, mediaId: "m-s" }] }] } } as ProjectFile;
    const v = validateImageProject(proj).project.timeline.tracks[0]!.clips[0]!;
    expect("piece" in v || "holes" in v).toBe(false);
  });

  it("cleanTransform keeps a finite sy and deletes 1 and garbage", () => {
    const sy = (raw: unknown, scale = 1): unknown =>
      cleanClip(photoClip({ transform: { ...tf({ scale }), sy: raw as number } }), pic, newCutBudget()).transform!.sy;
    expect(sy(1.6)).toBe(1.6);
    expect(sy(0.25, 2)).toBe(0.25);
    for (const bad of [1, 1 + 1e-12, 0, -2, NaN, Infinity, "2", null]) expect(sy(bad), String(bad)).toBeUndefined();
    // Outside the guard once multiplied by the scale.
    expect(sy(2e4)).toBeUndefined();
    expect(sy(1e-3, 0.01)).toBeUndefined();
    expect(sy(1e-3, 1)).toBe(1e-3);
    // A clean squish keeps the clip's reference.
    const c = photoClip({ transform: tf({ sy: 3 }) });
    expect(cleanClip(c, pic, newCutBudget())).toBe(c);
  });

  it("removeLayer of a piece takes its spots off every layer", () => {
    const { p, srcId, pieceId } = cutProject();
    // A later layer that carries the piece's spot as well, beside a spot of
    // some other piece that must stay.
    const a = addPhotoLayer(p, photo(400, 300));
    const l = findLayer(a.project, a.trackId)!;
    const q = withClipOf(a.project, a.trackId, { ...l.clip, holes: [{ of: pieceId, box: [1, 1, 5, 5] }, { of: "other", box: [2, 2, 5, 5] }] });
    const out = removeLayer(q, pieceId);
    expect(findLayer(out, pieceId)).toBeUndefined();
    expect("holes" in findLayer(out, srcId)!.clip).toBe(false);
    expect(findLayer(out, a.trackId)!.clip.holes).toEqual([{ of: "other", box: [2, 2, 5, 5] }]);
    // Removing the source keeps the piece (it has its own MediaRef).
    const noSrc = removeLayer(p, srcId);
    expect(findLayer(noSrc, pieceId)!.clip.piece).toBeDefined();
    expect(noSrc.media.some((m) => m.id === "piece-media")).toBe(true);
    clean(out);
  });

  it("duplicateLayer of a piece keeps its outline and makes no spot", () => {
    const { p, srcId, pieceId, shape } = cutProject();
    const d = duplicateLayer(p, pieceId);
    const copy = findLayer(d.project, d.trackId)!;
    expect(copy.clip.piece).toEqual({ box: [30.5, 40, 120, 70], shape });
    expect(isPiece(copy)).toBe(true);
    expect(findLayer(d.project, srcId)!.clip.holes!.map((h) => h.of)).toEqual([pieceId]);
    expect(pieceFillOf(d.project, d.trackId)).toBeNull();
  });

  it("setPieceFill sets every spot of the piece, also on a later piece", () => {
    const { p, srcId, pieceId } = cutProject();
    // A second piece cut across the first one's spot carries it.
    const ins = insertLayer(p, "Cut-out 2", { ...findLayer(p, srcId)!.media, id: "m2" }, tf(), srcId, {
      piece: { box: [20, 30, 50, 50] },
      holes: [{ of: pieceId, box: [30.5, 40, 120, 70] }, { of: "other", box: [1, 1, 1, 1], c: "none" }],
    });
    // (The second piece needs a spot of its own for the loader; not here.)
    expect(pieceFillOf(ins.project, pieceId)).toBe("transparent");
    const red = setPieceFill(ins.project, pieceId, "#FF0000");
    expect(findLayer(red, srcId)!.clip.holes![0]!.c).toBe("#ff0000");
    expect(findLayer(red, ins.trackId)!.clip.holes!.map((h) => h.c)).toEqual(["#ff0000", "none"]);
    expect(pieceFillOf(red, pieceId)).toBe("#ff0000");
    const none = setPieceFill(red, pieceId, "none");
    expect(pieceFillOf(none, pieceId)).toBe("none");
    const back = setPieceFill(none, pieceId, undefined);
    expect("c" in findLayer(back, srcId)!.clip.holes![0]!).toBe(false);
    expect(pieceFillOf(back, pieceId)).toBe("transparent");
    // No change, an unreadable colour, a piece without spots: same reference.
    expect(setPieceFill(back, pieceId, undefined)).toBe(back);
    expect(setPieceFill(back, pieceId, "not a colour")).toBe(back);
    expect(setPieceFill(back, ins.trackId, "#00ff00")).toBe(back);
    // The other piece's spot was never touched.
    expect(findLayer(back, ins.trackId)!.clip.holes![1]).toEqual({ of: "other", box: [1, 1, 1, 1], c: "none" });
  });

  it("pieceFillOf is null for a piece without a spot", () => {
    const { p, srcId, pieceId } = cutProject();
    const src = findLayer(p, srcId)!;
    const c = { ...src.clip };
    delete c.holes;
    expect(pieceFillOf(withClipOf(p, srcId, c), pieceId)).toBeNull();
    expect(pieceFillOf(p, "nobody")).toBeNull();
  });

  it("setLayerTransform with sy undefined removes sy", () => {
    const { p, pieceId } = cutProject();
    const squished = setLayerTransform(p, pieceId, { sy: 1.75 });
    expect(transformOf(squished, pieceId).sy).toBe(1.75);
    const back = setLayerTransform(squished, pieceId, { sy: undefined, scale: 1 });
    expect("sy" in transformOf(back, pieceId)).toBe(false);
    // Asking to remove a squish that is not there changes nothing.
    expect(setLayerTransform(back, pieceId, { sy: undefined })).toBe(back);
  });

  it("alignToPixels leaves a squished layer alone", () => {
    // 200 px wide on a 641 px canvas at 100% sits on a half pixel; unsquished
    // it is nudged, squished it is not.
    const t = { ...setRot(), sy: 1.5 };
    expect(alignToPixels(setRot(), 200, 101, W, H)).not.toEqual(setRot());
    expect(alignToPixels(t, 200, 101, W, H)).toBe(t);
  });

  it("hasCuts is false for every 0.9.6 fixture and does not throw on garbage", () => {
    expect(hasCuts(blank())).toBe(false);
    expect(hasCuts(posed().p)).toBe(false);
    expect(hasCuts(createPhotoImageProject("Ph", photo()))).toBe(false);
    for (const g of [null, undefined, 5, "x", {}, { timeline: null }, { timeline: { tracks: 3 } }, { timeline: { tracks: [null, 4, { clips: "x" }, { clips: [null, 7] }] } }]) {
      expect(hasCuts(g as unknown as ProjectFile), JSON.stringify(g)).toBe(false);
    }
    expect(hasCuts({ timeline: { tracks: [{ clips: [{ holes: [] }] }] } } as unknown as ProjectFile)).toBe(true);
    expect(hasCuts(cutProject().p)).toBe(true);
  });

  it("nextPieceName skips a name in use", () => {
    const { p, pieceId } = cutProject();
    // One piece, already named "Cut-out 1": the next is 2 unless 2 is taken.
    expect(nextPieceName(p)).toBe("Cut-out 2");
    const a = addPhotoLayer(p, photo());
    const taken = renameLayer(a.project, a.trackId, "Cut-out 2");
    expect(nextPieceName(taken)).toBe("Cut-out 3");
    expect(nextPieceName(blank())).toBe("Cut-out 1");
    expect(isPiece(findLayer(p, pieceId)!)).toBe(true);
  });

  it("insertLayer places a piece directly above its source with its cut keys", () => {
    const { p, srcId, pieceId } = cutProject();
    const ls = layersOf(p);
    expect(ls.map((l) => l.trackId)).toEqual([pieceId, srcId]);
    const piece = ls[0]!;
    expect(piece.clip.piece!.box).toEqual([30.5, 40, 120, 70]);
    expect("holes" in piece.clip || "adjust" in piece.clip).toBe(false);
    expect(holesOf(piece)).toEqual([]);
    expect(holesOf(ls[1]!)).toHaveLength(1);
    expect(isPiece(ls[1]!)).toBe(false);
    clean(p);
    // An empty spot list is not written.
    expect("holes" in layerClip("m", tf(), { holes: [] })).toBe(false);
  });
});

describe("the Elements shelf of an image project on load (0.9.7)", () => {
  /** An outline of `n` points in the stored form, values differing on both axes. */
  const outline = (n: number, k: "polygon" | "lasso" = "lasso"): Extract<CutShape, { p: string }> => {
    const b = new Uint8Array(n * 4);
    const dv = new DataView(b.buffer);
    for (let i = 0; i < n; i++) {
      dv.setUint16(i * 4, (i * 997 + 11) % 65536, true);
      dv.setUint16(i * 4 + 2, (i * 313 + 7) % 65536, true);
    }
    let s = "";
    for (const x of b) s += String.fromCharCode(x);
    return { k, p: btoa(s) };
  };
  const ADJ = { exposure: 0, brightness: 20, contrast: 0, highlights: 0, shadows: 0, saturation: -30, hue: 45, warmth: 0, tint: 0 };
  /** A clean element of a 400×300 photo: a box that is not square and not at
   *  the origin, a window narrower than it, a squished, turned, flipped look. */
  const el = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: "e1",
    t: "photo",
    media: { path: "C:\\pics\\Cat on mat.jpg", size: 4321, mtimeMs: 7, width: 400, height: 300, oriented: true },
    adjust: ADJ,
    box: [30.5, 40, 120, 70],
    shape: outline(9),
    win: { x: 30.5, y: 40, w: 120, h: 60 },
    look: { scale: 0.75, sy: 1.5, rotate: 90, flipH: true },
    ...over,
  });
  const media = (over: Record<string, unknown>) => ({ ...(el().media as object), ...over });
  const look = (over: Record<string, unknown>) => ({ ...(el().look as object), ...over });
  /** One photo layer on a 641×361 canvas, as a file hands it over. */
  const withElements = (elements: unknown, p: ProjectFile = addPhotoLayer(blank(), photo(400, 300)).project): ProjectFile =>
    JSON.parse(JSON.stringify({ ...p, elements })) as ProjectFile;
  const load = (elements: unknown, p?: ProjectFile): ProjectFile => validateImageProject(withElements(elements, p)).project;
  const idsOf = (p: ProjectFile): string[] | undefined => p.elements?.map((e) => e.id);

  it("validateImageProject returns the same project for a clean photo element", () => {
    const raw = withElements([el(), el({ id: "e2", adjust: undefined, shape: { k: "ellipse" }, win: undefined, look: { scale: 2, rotate: 0 } })]);
    const r = validateImageProject(raw);
    expect(r.project).toBe(raw);
    expect(r.project.elements).toBe(raw.elements);
    // without the key: the same object, and no key appears
    const plain = withElements(undefined);
    expect(validateImageProject(plain).project).toBe(plain);
    expect("elements" in validateImageProject(plain).project).toBe(false);
  });

  it("a repair elsewhere in the project carries a clean shelf over by reference", () => {
    const raw = withElements([el()]);
    raw.image = { background: "#ABC" } as ProjectFile["image"];
    const r = validateImageProject(raw);
    expect(r.project).not.toBe(raw);
    expect(r.project.elements).toBe(raw.elements);
  });

  it.each([
    ["a pdf entry", el({ t: "pdf" })],
    ["an empty path", el({ media: media({ path: "" }) })],
    ["a control character in the path", el({ media: media({ path: "C:\\pics\\a\u0007.jpg" }) })],
    ["a URL path", el({ media: media({ path: "https://example.com/a.jpg" }) })],
    ["a path past the longest Windows name", el({ media: media({ path: "C:\\" + "a".repeat(32_766) }) })],
    ["zero width", el({ media: media({ width: 0 }) })],
    ["a width that is not whole", el({ media: media({ width: 400.5 }) })],
    ["a height past 65535", el({ media: media({ height: 65_536 }) })],
    ["a negative size", el({ media: media({ size: -1 }) })],
    ["no mtime", el({ media: media({ mtimeMs: undefined }) })],
    ["no media", el({ media: undefined })],
    ["a bad box", el({ box: [30.5, 40, 0, 70] })],
    ["a box of 3", el({ box: [30.5, 40, 120] })],
    ["a bad id", el({ id: "e 1" })],
    ["a reserved id", el({ id: "constructor" })],
    ["no look", el({ look: undefined })],
    ["a scale of 0", el({ look: look({ scale: 0 }) })],
    ["a non-record", 7],
  ])("photo elements: drops %s", (_why, bad) => {
    const r = validateImageProject(withElements([el({ id: "ok" }), bad]));
    expect(idsOf(r.project)).toEqual(["ok"]);
    expect(r.project.elements![0]).toStrictEqual(el({ id: "ok" }));
    // nothing usable: the key goes, and the fix is written back
    const only = validateImageProject(withElements([bad]));
    expect(only.project).not.toBe(withElements([bad]));
    expect("elements" in only.project).toBe(false);
  });

  it("photo elements: a list that is not an array, or empty, leaves no key", () => {
    for (const raw of [{ 0: el() }, "x", null, []]) expect("elements" in load(raw)).toBe(false);
  });

  it("photo elements: of two equal ids the newer is kept; the newest 100 are read", () => {
    const out = load([el({ look: look({ scale: 3 }) }), el({ id: "e2" }), el({ look: look({ scale: 4 }) })]);
    expect(idsOf(out)).toEqual(["e2", "e1"]);
    expect(out.elements![1]).toMatchObject({ look: { scale: 4 } });
    const many = Array.from({ length: 1000 }, (_, i) => el({ id: `e${i}` }));
    expect(idsOf(load(many))).toEqual(many.slice(-ELEMENTS_MAX).map((e) => e.id));
    // the last 100 unusable: nothing before them is read
    expect("elements" in load([...many.slice(0, 900), ...Array.from({ length: 100 }, () => null)])).toBe(false);
  });

  it("photo elements: a bad adjustment, outline or flag is left out alone, unknown keys are not copied", () => {
    const out = load([
      el({ adjust: { exposure: 0, brightness: 0 }, shape: { k: "star" }, look: look({ flipH: 1, flipV: "yes", rotate: 45 }), evil: 1, media: media({ oriented: 1, noAutorotate: true, kind: "video" }) }),
    ]);
    expect(out.elements).toStrictEqual([
      {
        id: "e1",
        t: "photo",
        media: { path: "C:\\pics\\Cat on mat.jpg", size: 4321, mtimeMs: 7, width: 400, height: 300, noAutorotate: true },
        box: [30.5, 40, 120, 70],
        win: { x: 30.5, y: 40, w: 120, h: 60 },
        look: { scale: 0.75, sy: 1.5, rotate: 0 },
      },
    ]);
  });

  it("photo elements: win clamped into the picture and the box, a win outside the box left out", () => {
    const winOf = (over: Record<string, unknown>) => (load([el(over)]).elements![0] as { win?: unknown }).win;
    // past both: clipped to the box
    expect(winOf({ win: { x: 0, y: 0, w: 1000, h: 1000 } })).toStrictEqual({ x: 30.5, y: 40, w: 120, h: 70 });
    // a box reaching past the picture's corner: clipped to the picture too
    expect(winOf({ box: [350, 250, 120, 70], win: { x: 340, y: 260, w: 500, h: 500 } })).toStrictEqual({ x: 350, y: 260, w: 50, h: 40 });
    // outside the box, or no size, or not numbers: left out, the element kept
    expect(winOf({ win: { x: 200, y: 200, w: 10, h: 10 } })).toBeUndefined();
    expect(winOf({ win: { x: 30.5, y: 40, w: 0, h: 10 } })).toBeUndefined();
    expect(winOf({ win: { x: "30.5", y: 40, w: 10, h: 10 } })).toBeUndefined();
    expect(winOf({ win: [30.5, 40, 10, 10] })).toBeUndefined();
  });

  it("photo elements: sy within 1e-9 of 1 left out, scale outside the guard drops it", () => {
    const lookOf = (l: Record<string, unknown>): unknown => {
      const kept = load([el({ look: look(l) })]).elements?.[0];
      return kept?.t === "photo" ? kept.look : undefined;
    };
    expect(lookOf({ sy: 1 + 1e-10 })).toStrictEqual({ scale: 0.75, rotate: 90, flipH: true });
    expect(lookOf({ sy: 1 + 1e-6 })).toStrictEqual({ scale: 0.75, sy: 1 + 1e-6, rotate: 90, flipH: true });
    // a squish that takes scale × sy out of the guard is left out, the element kept
    expect(lookOf({ sy: 1e5 })).toStrictEqual({ scale: 0.75, rotate: 90, flipH: true });
    expect(lookOf({ sy: -2 })).toStrictEqual({ scale: 0.75, rotate: 90, flipH: true });
    // the scale itself outside the guard, or not a number: the element goes
    for (const scale of [1e-5, 2e4, Number.NaN, "1", -0.75]) expect(lookOf({ scale })).toBeUndefined();
    expect(lookOf({ scale: 1e-4 })).toMatchObject({ scale: 1e-4 });
  });

  it("photo elements: the budget left after the layers' pieces and holes is what they may spend", () => {
    // four photo layers, each a piece with a 999-point lasso and 49 spots of
    // the next layer's piece, each 999 points: 200 outlines, 199,800 points
    const lasso = outline(999);
    const box: CutBox = [30.5, 40, 120, 70];
    const ids = ["t0", "t1", "t2", "t3"];
    const tracks: Track[] = ids.map((id, i) => ({
      id,
      kind: "video",
      name: `Cut-out ${i + 1}`,
      muted: false,
      clips: [
        {
          id: `c${i}`, mediaId: `m${i}`, timelineStart: 0, srcIn: 0, srcOut: 1, speed: 1, audio: defaultAudio(),
          transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1, crop: { x: 30.5, y: 40, w: 120, h: 70 } },
          piece: { box, shape: lasso },
          holes: Array.from({ length: 49 }, (): ClipHole => ({ of: ids[(i + 1) % 4]!, box, shape: lasso })),
        },
      ],
    }));
    // a fifth layer holds a 100-point spot of a piece that does not exist:
    // cleaning spends it, then drops it, so it leaves the shelf its points
    tracks.push({
      id: "t4", kind: "video", name: "Cat", muted: false,
      clips: [{ id: "c4", mediaId: "m4", timelineStart: 0, srcIn: 0, srcOut: 1, speed: 1, audio: defaultAudio(),
        transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 },
        holes: [{ of: "gone", box, shape: outline(100) }] }],
    });
    const base = blank();
    const p = {
      ...base,
      media: [0, 1, 2, 3, 4].map((i) => ({ id: `m${i}`, ...photo(400, 300) })),
      timeline: { ...base.timeline, tracks },
    } as ProjectFile;
    // three 80-point elements, oldest first: 200 left fits the newest two
    const out = load([el({ id: "old", shape: outline(80) }), el({ id: "mid", shape: outline(80) }), el({ id: "new", shape: outline(80) })], p);
    for (const l of layersOf(out).slice(0, 4)) {
      expect(l.clip.piece!.shape).toStrictEqual(lasso);
      expect(holesOf(l)).toHaveLength(49);
      for (const h of holesOf(l)) expect(h.shape).toStrictEqual(lasso);
    }
    expect(holesOf(layersOf(out)[4]!)).toHaveLength(0);
    expect(idsOf(out)).toEqual(["old", "mid", "new"]);
    expect("shape" in out.elements![0]!).toBe(false);
    expect((out.elements![1] as { shape?: CutShape }).shape).toStrictEqual(outline(80));
    expect((out.elements![2] as { shape?: CutShape }).shape).toStrictEqual(outline(80));
    // and the same element is otherwise kept whole
    expect(out.elements![0]).toStrictEqual(JSON.parse(JSON.stringify(el({ id: "old", shape: undefined }))));
  });

  it("cleanPhotoElements alone: oldest first, fresh entries when anything changed", () => {
    const a = el({ id: "a" });
    const b = el({ id: "b", look: look({ sy: 1 }) });
    const out = cleanPhotoElements([a, b], Infinity)!;
    expect(out.map((e) => e.id)).toEqual(["a", "b"]);
    expect(out[0]).not.toBe(a);
    expect(out[1]!.look).toStrictEqual({ scale: 0.75, rotate: 90, flipH: true });
    const clean = [a];
    expect(cleanPhotoElements(clean, Infinity)).toBe(clean);
    expect(cleanPhotoElements("x", Infinity)).toBeUndefined();
  });
});
