import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CutShape, MediaRef, PdfAnnot } from "../../../core/types";
import * as cutOutline from "../../../core/cut-outline";
import { encodePoints } from "../../../image/strokes";
import { outlinePolygon, penHalfWidth } from "../../../image/ink/outline";
import { LINE_HEIGHT } from "../../export/layout";
import { FakeElement, installFakeDom } from "../fake-dom.test-util";
import { PIECE_CLIP, circleD, cutoutNode, inkD, markNode, n2, setTextMeasurer, signatureD, textLines } from "./render";
import { frameRect, setOutlineKit } from "./geom";

beforeEach(() => {
  const { doc } = installFakeDom((n, v) => vi.stubGlobal(n, v));
  (doc as unknown as { createElementNS: unknown }).createElementNS = (_ns: string, tag: string) => new FakeElement(tag);
  setTextMeasurer({ width: (_f, s) => [...s].length * 6 });
});
afterEach(() => {
  setTextMeasurer(null);
  vi.unstubAllGlobals();
});

const node = (a: PdfAnnot, media: MediaRef[] = []): FakeElement => markNode(a, media, (p) => `asset://${p}`) as unknown as FakeElement;
const pts = [10, 10, 1, 60, 20, 0.5, 120, 10, 1];

describe("saved marks as SVG", () => {
  it("pen and pencil: the image editor's filled outline", () => {
    const d = inkD("pen", 4, pts, 3);
    const o = outlinePolygon(pts, 3, penHalfWidth(4));
    expect(d.startsWith(`M${n2(o.ring[0]!)} ${n2(o.ring[1]!)}`)).toBe(true);
    expect((d.match(/Z/g) ?? []).length).toBe(o.ends.length);
    const a: PdfAnnot = { id: "i", t: "ink", kind: "pen", c: "#112233", w: 4, o: 1, p: encodePoints(new Float32Array(pts)) };
    const n = node(a);
    expect(n.tagName).toBe("PATH");
    expect(n.getAttribute("fill")).toBe("#112233");
    expect(n.getAttribute("data-id")).toBe("i");
  });

  it("marker: a round-capped centre line at its opacity, multiplied", () => {
    const a: PdfAnnot = { id: "m", t: "ink", kind: "marker", c: "#ffd400", w: 18, o: 0.4, p: encodePoints(new Float32Array(pts)) };
    const n = node(a);
    expect(n.getAttribute("d")).toBe("M10 10L60 20L120 10");
    expect(n.getAttribute("stroke-width")).toBe("18");
    expect(n.getAttribute("stroke-linecap")).toBe("round");
    expect(n.getAttribute("opacity")).toBe("0.4");
    expect(n.classList.contains("pdfmk-mark--multiply")).toBe(true);
  });

  it("a tap is a dot", () => {
    expect(inkD("marker", 10, [5, 5, 1], 1)).toBe(circleD(5, 5, 5));
  });

  it("highlight: its rects, multiplied at its opacity", () => {
    const n = node({ id: "h", t: "highlight", c: "#ffd400", o: 0.5, rects: [[1, 2, 30, 10]] });
    expect(n.getAttribute("d")).toBe("M1 2h30v10h-30Z");
    expect(n.getAttribute("opacity")).toBe("0.5");
    expect(n.classList.contains("pdfmk-mark--multiply")).toBe(true);
  });

  it("an arrow carries the shared wings; an ellipse is an ellipse", () => {
    const arrow = node({ id: "a", t: "arrow", c: "#000000", w: 2, a: [0, 0], b: [100, 0] });
    expect((arrow.getAttribute("d")!.match(/M/g) ?? []).length).toBe(2);
    const el = node({ id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [100, 50] });
    expect(el.tagName).toBe("ELLIPSE");
    expect([el.getAttribute("cx"), el.getAttribute("ry")]).toEqual(["50", "25"]);
  });

  it("an untrusted colour never reaches an attribute", () => {
    const n = node({ id: "w", t: "whiteout", x: 0, y: 0, w: 5, h: 5, c: 'red" onload="x' });
    expect(n.getAttribute("fill")).toBe("#ffffff");
  });

  it("a picture comes from its media file; a missing one shows where it was", () => {
    const m = { id: "m1", path: "C:\\p.png" } as MediaRef;
    const img = node({ id: "p", t: "image", x: 1, y: 2, w: 3, h: 4, media: "m1" }, [m]);
    expect(img.tagName).toBe("IMAGE");
    expect(img.getAttribute("href")).toBe("asset://C:\\p.png");
    expect(img.getAttribute("preserveAspectRatio")).toBe("none");
    const gone = node({ id: "p", t: "image", x: 1, y: 2, w: 3, h: 4, media: "nope" });
    expect(gone.classList.contains("pdfmk-missing")).toBe(true);
    expect(gone.children[0]!.classList.contains("pdfmk-mark--missing")).toBe(true);
    expect(gone.getAttribute("data-id")).toBe("p");
  });

  it("a picture whose FILE is missing draws the placeholder at its box, not an empty image", () => {
    const m = { id: "m1", path: "C:\\gone.png", size: 1, mtimeMs: 2 } as MediaRef;
    const other = { id: "m2", path: "C:\\here.png", size: 3, mtimeMs: 4 } as MediaRef;
    const isMissing = (r: MediaRef): boolean => r.path === "C:\\gone.png";
    const gone = markNode({ id: "p", t: "image", x: 10, y: 20, w: 30, h: 40, media: "m1" }, [m, other], (p) => p, isMissing) as unknown as FakeElement;
    expect(gone.tagName).toBe("G");
    const rect = gone.children[0]!;
    expect([rect.getAttribute("x"), rect.getAttribute("y"), rect.getAttribute("width"), rect.getAttribute("height")]).toEqual(["10", "20", "30", "40"]);
    expect(gone.children[1]!.getAttribute("d")).toBe("M10 20L40 60M40 20L10 60");
    const here = markNode({ id: "q", t: "image", x: 1, y: 2, w: 3, h: 4, media: "m2" }, [m, other], (p) => p, isMissing) as unknown as FakeElement;
    expect(here.tagName).toBe("IMAGE");
  });

  it("a signature's strokes are drawn into its box", () => {
    const a: PdfAnnot = { id: "s", t: "signature", x: 100, y: 200, w: 200, h: 100, c: "#000000", strokes: [encodePoints(new Float32Array([0, 0, 1, 1, 1, 1]))] };
    const d = signatureD(a);
    const xs = [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => Number(m[1]));
    expect(Math.min(...xs)).toBeGreaterThan(95);
    expect(Math.max(...xs)).toBeLessThan(305);
  });

  it("a text box: one line div per laid-out row, the export's line height, dir=auto", () => {
    const a: PdfAnnot = {
      id: "t",
      t: "text",
      x: 10,
      y: 20,
      w: 60,
      h: 40,
      text: "שלום עולם\nhello world",
      font: "Georgia",
      size: 10,
      c: "#123456",
      bold: true,
      italic: false,
      align: "right",
    };
    const fo = node(a);
    expect(fo.tagName).toBe("FOREIGNOBJECT");
    expect([fo.getAttribute("x"), fo.getAttribute("width")]).toEqual(["10", "60"]);
    const box = fo.children[0]!;
    expect(box.style.lineHeight).toBe(`${10 * LINE_HEIGHT}px`);
    expect(box.style.fontFamily).toBe('"Georgia"');
    expect(box.style.textAlign).toBe("right");
    expect(box.style.fontWeight).toBe("bold");
    const lines = box.children;
    expect(lines.map((l) => l.textContent)).toEqual(textLines(a as Extract<PdfAnnot, { t: "text" }>).map((l) => l.text));
    expect(lines.map((l) => l.textContent)).toEqual(["שלום עולם", "hello", "world"]);
    expect(lines.map((l) => l.getAttribute("dir"))).toEqual(["rtl", "ltr", "ltr"]);
    expect(lines[2]!.style.top).toBe(`${2 * 10 * LINE_HEIGHT}px`);
  });

  it("a wrapped line takes its PARAGRAPH's direction, not its own (the export's bidi)", () => {
    const a: PdfAnnot = { id: "t", t: "text", x: 0, y: 0, w: 30, h: 100, text: "abc שלום\nשלום abc", font: "Arial", size: 10, c: "#000000", bold: false, italic: false, align: "left" };
    const lines = node(a).children[0]!.children;
    expect(lines.map((l) => [l.textContent, l.getAttribute("dir")])).toEqual([
      ["abc", "ltr"],
      ["שלום", "ltr"],
      ["שלום", "rtl"],
      ["abc", "rtl"],
    ]);
  });

  it("Impact draws plain whatever its Bold / Italic say (the export has no such faces)", () => {
    const a: PdfAnnot = { id: "t", t: "text", x: 0, y: 0, w: 100, h: 20, text: "x", font: "Impact", size: 10, c: "#000000", bold: true, italic: true, align: "left" };
    const box = node(a).children[0]!;
    expect([box.style.fontWeight, box.style.fontStyle]).toEqual(["normal", "normal"]);
  });
});

describe("marks placed on a turned page (r)", () => {
  const text = (r?: 90 | 180 | 270): Extract<PdfAnnot, { t: "text" }> => ({
    id: "t", t: "text", x: 100, y: 100, w: 40, h: 200, text: "hello world", font: "Arial", size: 10, c: "#000000", bold: false, italic: false, align: "left", ...(r ? { r } : {}),
  });

  it("text: drawn in its upright frame (w/h swapped), turned by -r about the box centre, wrapped to the frame's width", () => {
    const fo = node(text(90));
    expect([fo.getAttribute("x"), fo.getAttribute("y"), fo.getAttribute("width"), fo.getAttribute("height")]).toEqual(["20", "180", "200", "40"]);
    expect(fo.getAttribute("transform")).toBe("rotate(-90 120 200)");
    // 200 wide: one line (a 40-wide wrap would break it)
    expect(fo.children[0]!.children.map((l) => l.textContent)).toEqual(["hello world"]);
    expect(textLines(text(90)).map((l) => l.text)).toEqual(["hello world"]);
    // unturned: exactly as before, no transform
    const plain = node(text());
    expect([plain.getAttribute("x"), plain.getAttribute("width")]).toEqual(["100", "40"]);
    expect(plain.getAttribute("transform")).toBeNull();
    expect(node(text(180)).getAttribute("transform")).toBe("rotate(-180 120 200)");
  });

  it("a picture and a signature turn the same way", () => {
    const m = { id: "m1", path: "C:\\p.png" } as MediaRef;
    const img = node({ id: "p", t: "image", x: 100, y: 100, w: 40, h: 200, media: "m1", r: 270 }, [m]);
    expect([img.getAttribute("x"), img.getAttribute("y"), img.getAttribute("width"), img.getAttribute("height")]).toEqual(["20", "180", "200", "40"]);
    expect(img.getAttribute("transform")).toBe("rotate(-270 120 200)");
    const sig: PdfAnnot = { id: "s", t: "signature", x: 100, y: 100, w: 40, h: 200, c: "#000000", strokes: [encodePoints(new Float32Array([0, 0, 1, 1, 1, 1]))], r: 90 };
    const n = node(sig);
    expect(n.getAttribute("transform")).toBe("rotate(-90 120 200)");
    // strokes span the 200-wide frame (x 20..220), not the 40-wide box
    const xs = [...signatureD(sig as Extract<PdfAnnot, { t: "signature" }>).matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((q) => Number(q[1]));
    expect(Math.min(...xs)).toBeLessThan(25);
    expect(Math.max(...xs)).toBeGreaterThan(215);
  });
});

describe("cut-outs and their fills (0.9.6)", () => {
  it("a fill with a colour is a filled rect (normalised); without one it draws nothing", () => {
    const n = node({ id: "f", t: "cutfill", x: 10, y: 20, w: 30, h: 40, of: "c", c: "#AbCdEf" });
    expect(n.tagName).toBe("RECT");
    expect([n.getAttribute("x"), n.getAttribute("y"), n.getAttribute("width"), n.getAttribute("height")]).toEqual(["10", "20", "30", "40"]);
    expect(n.getAttribute("fill")).toBe("#abcdef");
    expect(n.getAttribute("data-id")).toBe("f");
    expect(markNode({ id: "f", t: "cutfill", x: 10, y: 20, w: 30, h: 40, of: "c" }, [], (p) => p)).toBeNull();
  });

  it("a cut-out is a foreignObject over its upright frame, turned like a picture, holding the canvas box", () => {
    const fo = node({ id: "c", t: "cutout", x: 100, y: 100, w: 40, h: 200, src: "s", page: 0, cut: [0, 0, 200, 40], r: 90 });
    expect(fo.tagName).toBe("FOREIGNOBJECT");
    expect([fo.getAttribute("x"), fo.getAttribute("y"), fo.getAttribute("width"), fo.getAttribute("height")]).toEqual(["20", "180", "200", "40"]);
    expect(fo.getAttribute("transform")).toBe("rotate(-90 120 200)");
    expect(fo.getAttribute("data-id")).toBe("c");
    expect(fo.classList.contains("pdfmk-cutout")).toBe(true);
    expect(fo.children).toHaveLength(1);
    expect(fo.children[0]!.classList.contains("pdfmk-cutout__box")).toBe(true);
    const flat = node({ id: "c", t: "cutout", x: 1, y: 2, w: 3, h: 4, src: "s", page: 0, cut: [0, 0, 3, 4] });
    expect([flat.getAttribute("x"), flat.getAttribute("width")]).toEqual(["1", "3"]);
    expect(flat.getAttribute("transform")).toBeNull();
  });
});

describe("shaped cut-outs and their fills (0.9.7)", () => {
  type Piece = Extract<PdfAnnot, { t: "cutout" }>;
  const triangle: CutShape = { k: "polygon", p: cutOutline.encodeOutline(new Float64Array([0, 0, 1, 0.25, 0.1, 1]), 3) };
  // a frame that is not square, not at 0, with sides that need the 3 decimals
  const piece = (extra: Partial<Piece> = {}): Piece => ({ id: "c", t: "cutout", x: 100.25, y: 40, w: 123.4567, h: 61.2341, src: "s", page: 0, cut: [10, 20, 80, 40], ...extra });
  /** the kit with its path builder counted */
  function countingKit() {
    const outlineSvgD = vi.fn(cutOutline.outlineSvgD);
    setOutlineKit({ ...cutOutline, outlineSvgD } as typeof cutOutline);
    return outlineSvgD;
  }
  afterEach(() => setOutlineKit(null));
  const boxOf = (n: FakeElement): FakeElement => n.querySelector(".pdfmk-cutout__box")!;

  it("a rectangle piece's node is today's: no clip-path on its box", () => {
    setOutlineKit(cutOutline);
    const n = node(piece({ r: 90 }));
    expect(n.tagName).toBe("FOREIGNOBJECT");
    expect(attrsOf(n).map(([k]) => k)).toEqual(["x", "y", "width", "height", "transform", "data-id"]);
    expect(n.className).toBe("pdfmk-cutout");
    expect(boxOf(n).style.clipPath).toBeUndefined();
    expect(n.getAttribute("clip-path")).toBeNull();
    // the svg way leaves a rectangle alone too
    const g = cutoutNode(piece(), "svg") as unknown as FakeElement;
    expect(g.tagName).toBe("FOREIGNOBJECT");
    expect(g.getAttribute("clip-path")).toBeNull();
  });

  it("the css clip is the default way", () => {
    expect(PIECE_CLIP).toBe("css");
  });

  it("a shaped piece's box gets clip-path path(nonzero, …) in frame points, 3 decimals", () => {
    setOutlineKit(cutOutline);
    for (const r of [undefined, 90] as const) {
      const a = piece({ shape: triangle, ...(r ? { r } : {}) });
      const [, , fw, fh] = frameRect(a);
      const n = node(a);
      expect(n.tagName).toBe("FOREIGNOBJECT");
      expect(n.classList.contains("pdfmk-cutout")).toBe(true);
      expect(n.getAttribute("data-id")).toBe("c");
      const css = boxOf(n).style.clipPath!;
      expect(css).toBe(`path(nonzero, "${cutOutline.outlineSvgD(triangle, 0, 0, fw, fh, 3)}")`);
      // the frame's own sides, not the box's (a turned piece swaps them), 3 decimals
      const uv = cutOutline.decodeOutline(triangle.p)!;
      const q = (v: number): number => Math.round(v * 1000) / 1000;
      expect(css).toBe(`path(nonzero, "M0 0L${q(uv[2]! * fw)} ${q(uv[3]! * fh)}L${q(uv[4]! * fw)} ${q(uv[5]! * fh)}Z")`);
    }
    // an ellipse: four curves
    const e = boxOf(node(piece({ shape: { k: "ellipse" } }))).style.clipPath!;
    expect((e.match(/C/g) ?? []).length).toBe(4);
  });

  it("before the outline code is loaded a shaped piece's node has no clip", () => {
    expect(boxOf(node(piece({ shape: triangle }))).style.clipPath).toBeUndefined();
  });

  it("the clip string is built once for a move (same shape, same size) and again for a new size", () => {
    const built = countingKit();
    const shape: CutShape = { k: "polygon", p: triangle.p };
    const first = boxOf(node(piece({ shape }))).style.clipPath;
    expect(built).toHaveBeenCalledTimes(1);
    // moved: a new mark object, the same outline object and size
    const moved = boxOf(node(piece({ shape, x: 300, y: 500 }))).style.clipPath;
    expect(moved).toBe(first);
    expect(built).toHaveBeenCalledTimes(1);
    // resized: built again for the new frame
    const wider = boxOf(node(piece({ shape, w: 200 }))).style.clipPath;
    expect(built).toHaveBeenCalledTimes(2);
    expect(wider).not.toBe(first);
  });

  it("the svg way: a group holding its own objectBoundingBox clipPath and the clipped foreignObject", () => {
    setOutlineKit(cutOutline);
    const a = piece({ shape: triangle, r: 270 });
    const g = cutoutNode(a, "svg") as unknown as FakeElement;
    expect(g.tagName).toBe("G");
    expect(g.classList.contains("pdfmk-cutout")).toBe(true);
    expect(g.getAttribute("data-id")).toBe("c");
    const [cp, fo] = g.children;
    expect(cp!.tagName).toBe("CLIPPATH");
    expect(cp!.getAttribute("clipPathUnits")).toBe("objectBoundingBox");
    const path = cp!.children[0]!;
    expect(path.getAttribute("d")).toBe(cutOutline.outlineSvgD(triangle, 0, 0, 1, 1, 5));
    expect(path.getAttribute("clip-rule")).toBe("nonzero");
    expect(fo!.tagName).toBe("FOREIGNOBJECT");
    expect(fo!.getAttribute("clip-path")).toBe(`url(#${cp!.getAttribute("id")})`);
    // the turn stays on the foreignObject, so the clip turns with the content
    expect(fo!.getAttribute("transform")).toBe(node(piece({ r: 270 })).getAttribute("transform"));
    expect(fo!.classList.contains("pdfmk-cutout")).toBe(false);
    expect(boxOf(g).style.clipPath).toBeUndefined();
    // ids are document-wide: every node has its own
    const other = cutoutNode(a, "svg") as unknown as FakeElement;
    expect(other.children[0]!.getAttribute("id")).not.toBe(cp!.getAttribute("id"));
  });

  it("a shaped fill is a path in its box with fill-rule nonzero; None draws nothing", () => {
    setOutlineKit(cutOutline);
    const f = { id: "f", t: "cutfill" as const, x: 10.5, y: 20, w: 30, h: 44.25, of: "c", c: "#AbCdEf", shape: triangle };
    const n = node(f);
    expect(n.tagName).toBe("PATH");
    expect(n.getAttribute("d")).toBe(cutOutline.outlineSvgD(triangle, 10.5, 20, 30, 44.25, 2));
    expect(n.getAttribute("fill")).toBe("#abcdef");
    expect(n.getAttribute("fill-rule")).toBe("nonzero");
    expect(n.getAttribute("data-id")).toBe("f");
    const { c: _c, ...none } = f;
    expect(markNode(none, [], (p) => p)).toBeNull();
    // without the outline code: the box, as 0.9.6 (the layer never asks then)
    setOutlineKit(null);
    expect(node(f).tagName).toBe("RECT");
  });
});

/** Every attribute a fake node holds, in the order written (a snapshot). */
const attrsOf = (n: FakeElement): [string, string][] => [...(n as unknown as { attrs: Map<string, string> }).attrs];

describe("shape looks (0.9.6)", () => {
  const rect: Extract<PdfAnnot, { a: [number, number] }> = { id: "r", t: "rect", c: "#000000", w: 2, a: [10, 20], b: [110, 60] };

  it("a plain rect, line and ellipse write exactly the 0.9.5 attributes", () => {
    expect(attrsOf(node(rect))).toEqual([
      ["d", "M10 20L110 20L110 60L10 60Z"],
      ["fill", "none"],
      ["stroke", "#000000"],
      ["stroke-width", "2"],
      ["stroke-linecap", "round"],
      ["stroke-linejoin", "round"],
      ["data-id", "r"],
    ]);
    expect(attrsOf(node({ id: "l", t: "line", c: "#112233", w: 3, a: [0, 0], b: [50, 10] }))).toEqual([
      ["d", "M0 0L50 10"],
      ["fill", "none"],
      ["stroke", "#112233"],
      ["stroke-width", "3"],
      ["stroke-linecap", "round"],
      ["stroke-linejoin", "round"],
      ["data-id", "l"],
    ]);
    expect(attrsOf(node({ id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [100, 50] }))).toEqual([
      ["cx", "50"],
      ["cy", "25"],
      ["rx", "50"],
      ["ry", "25"],
      ["fill", "none"],
      ["stroke", "#000000"],
      ["stroke-width", "2"],
      ["data-id", "e"],
    ]);
  });

  it("a filled rect and ellipse are filled with their (normalised) colour", () => {
    expect(node({ ...rect, f: "#00FF00" }).getAttribute("fill")).toBe("#00ff00");
    expect(node({ id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [100, 50], f: "#ff0000" }).getAttribute("fill")).toBe("#ff0000");
    // a stray fill on a line is never painted (the loader drops it too)
    expect(node({ id: "l", t: "line", c: "#000000", w: 2, a: [0, 0], b: [50, 0], f: "#ff0000" }).getAttribute("fill")).toBe("none");
    // an untrusted fill never reaches the attribute
    expect(node({ ...rect, f: 'red" x="' } as PdfAnnot).getAttribute("fill")).toBe("none");
  });

  it("a dashed shape gets a 2w / 3w dash; an ellipse also round dash ends", () => {
    expect(node({ ...rect, d: true }).getAttribute("stroke-dasharray")).toBe("4 6");
    const e = node({ id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [100, 50], d: true });
    expect([e.getAttribute("stroke-dasharray"), e.getAttribute("stroke-linecap")]).toEqual(["4 6", "round"]);
    expect(node(rect).getAttribute("stroke-dasharray")).toBeNull();
  });

  it("a rounded rect is the normalized box from its top edge's middle, four quarter arcs", () => {
    // drawn from the bottom-right corner up: the path still starts at the top edge
    const d = node({ ...rect, a: [110, 60], b: [10, 20], r: 0.15 }).getAttribute("d")!;
    expect(d.startsWith("M60 20L104 20A6 6 0 0 1 110 26")).toBe(true);
    expect((d.match(/A/g) ?? []).length).toBe(4);
    expect(d.endsWith("A6 6 0 0 1 16 20Z")).toBe(true);
    // a radius on an ellipse is ignored, as on load
    expect(node({ id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [100, 50], r: 0.2 } as PdfAnnot).tagName).toBe("ELLIPSE");
  });

  it("a dashed arrow is a group: the dashed shaft, then the head without a dash", () => {
    const g = node({ id: "a", t: "arrow", c: "#000000", w: 2, a: [0, 0], b: [100, 0], d: true });
    expect(g.tagName).toBe("G");
    expect(g.getAttribute("data-id")).toBe("a");
    expect(g.children.map((c) => c.tagName)).toEqual(["PATH", "PATH"]);
    const [shaft, head] = g.children;
    expect(shaft!.getAttribute("d")).toBe("M0 0L100 0");
    expect(shaft!.getAttribute("stroke-dasharray")).toBe("4 6");
    expect(head!.getAttribute("stroke-dasharray")).toBeNull();
    expect((head!.getAttribute("d")!.match(/M/g) ?? []).length).toBe(1);
    // the undashed arrow stays one path (shaft and wings together)
    const one = node({ id: "a", t: "arrow", c: "#000000", w: 2, a: [0, 0], b: [100, 0] });
    expect(one.tagName).toBe("PATH");
    expect(one.getAttribute("d")).toBe(`${shaft!.getAttribute("d")}${head!.getAttribute("d")}`);
  });
});

describe("opacity on every mark (0.9.6)", () => {
  const m = { id: "m1", path: "C:\\p.png" } as MediaRef;
  const kinds: PdfAnnot[] = [
    { id: "r", t: "rect", c: "#000000", w: 2, a: [0, 0], b: [10, 10] },
    { id: "e", t: "ellipse", c: "#000000", w: 2, a: [0, 0], b: [10, 10] },
    { id: "l", t: "line", c: "#000000", w: 2, a: [0, 0], b: [10, 10] },
    { id: "a", t: "arrow", c: "#000000", w: 2, a: [0, 0], b: [100, 0] },
    { id: "s", t: "signature", x: 0, y: 0, w: 20, h: 10, c: "#000000", strokes: [encodePoints(new Float32Array([0, 0, 1, 1, 1, 1]))] },
    { id: "p", t: "image", x: 0, y: 0, w: 20, h: 10, media: "m1" },
    { id: "t", t: "text", x: 0, y: 0, w: 60, h: 20, text: "hi", font: "Arial", size: 10, c: "#000000", bold: false, italic: false, align: "left" },
  ];

  it("a text box, shape, picture or signature at o 0.5 is faded as a whole on its node", () => {
    for (const a of kinds) {
      const n = node({ ...a, o: 0.5 } as PdfAnnot, [m]);
      expect(n.getAttribute("opacity"), a.t).toBe("0.5");
    }
    // the text box: on its foreignObject, the box itself keeps no opacity
    const fo = node({ ...kinds[6]!, o: 0.5 } as PdfAnnot);
    expect(fo.tagName).toBe("FOREIGNOBJECT");
    // a dashed arrow's group carries it, not each path
    const g = node({ ...kinds[3]!, o: 0.5, d: true } as PdfAnnot);
    expect([g.getAttribute("opacity"), g.children[0]!.getAttribute("opacity")]).toEqual(["0.5", null]);
  });

  it("without o (or a page picture, or whiteout) nothing is written", () => {
    for (const a of kinds) expect(node(a, [m]).getAttribute("opacity"), a.t).toBeNull();
    expect(node({ id: "p", t: "image", x: 0, y: 0, w: 20, h: 10, media: "m1", bg: true, o: 0.5 } as PdfAnnot, [m]).getAttribute("opacity")).toBeNull();
    expect(node({ id: "w", t: "whiteout", x: 0, y: 0, w: 5, h: 5, c: "#ffffff", o: 0.5 } as PdfAnnot).getAttribute("opacity")).toBeNull();
  });
});

describe("text box look", () => {
  const base: Extract<PdfAnnot, { t: "text" }> = { id: "t", t: "text", x: 10, y: 20, w: 100, h: 30, text: "hi", font: "Arial", size: 10, c: "#000000", bold: false, italic: false, align: "left" };

  it("fill and a 1 pt border sit inside the box, on the text's own element", () => {
    const plain = node(base).children[0]!;
    expect([plain.style.backgroundColor, plain.style.boxShadow]).toEqual(["transparent", "none"]);
    const box = node({ ...base, bg: "#fff3a0", border: "#123456" }).children[0]!;
    expect(box.style.backgroundColor).toBe("#fff3a0");
    expect(box.style.boxShadow).toBe("inset 0 0 0 1px #123456");
    // an untrusted colour never reaches the style
    const bad = node({ ...base, bg: "red;x:y", border: "url(x)" }).children[0]!;
    expect([bad.style.backgroundColor, bad.style.boxShadow]).toEqual(["transparent", "none"]);
  });

});
