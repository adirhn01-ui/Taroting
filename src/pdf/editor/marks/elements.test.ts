// The PDF side of the Elements shelf, its pure rules: what a landed piece
// keeps, when a cut is the same thing again, where a placed element lands
// and how big, and the notice when the shelf is full.

import { describe, expect, it, vi } from "vitest";
import type { CutShape, PdfAnnot, PdfCutout, PdfElement, ProjectFile } from "../../../core/types";
import { ELEMENTS_MAX } from "../../../core/types";
import { CUT_SHAPE_TOTAL_POINTS } from "../../../core/cut-shape";
import { createPdfProject } from "../../../core/pdf-project";
import { encodeOutline } from "../../../core/cut-outline";
import { keepPdfElement, makeKeep, pdfElementOf, pieceForElement, samePdfElement } from "./elements";

const lasso = (n: number): CutShape => {
  const pts = new Float64Array(n * 2);
  for (let i = 0; i < n; i++) {
    pts[i * 2] = 0.5 + 0.5 * Math.cos((i / n) * 2 * Math.PI);
    pts[i * 2 + 1] = 0.5 + 0.5 * Math.sin((i / n) * 2 * Math.PI);
  }
  return { k: "lasso", p: encodeOutline(pts, n) };
};

const piece = (extra: Partial<PdfCutout> = {}): PdfCutout => ({ id: "c", t: "cutout", x: 400, y: 500, w: 90, h: 70, src: "S", page: 3, cut: [30, 50, 120, 40], ...extra });
const el = (extra: Partial<PdfElement> = {}): PdfElement => ({ id: "E", t: "pdf", src: "S", page: 3, cut: [30, 50, 120, 40], ...extra });

function project(annots: PdfAnnot[] = [], elements?: PdfElement[]): ProjectFile {
  const ids = ["S", "P1"];
  let n = 0;
  const p = createPdfProject("Doc", { path: "C:\\a.pdf", size: 10, mtimeMs: 20, pages: 5 }, { id: () => ids[n++] ?? `id${n}` });
  return { ...p, pdf: { ...p.pdf!, annots: { P1: annots } }, ...(elements ? { elements } : {}) };
}

describe("the element a cut keeps", () => {
  it("pdfElementOf copies src, page, cut, shape and the page turn", () => {
    const shape = lasso(5);
    const e = pdfElementOf(piece({ shape, r: 180 }), 90, "id1");
    expect(e).toEqual({ id: "id1", t: "pdf", src: "S", page: 3, cut: [30, 50, 120, 40], shape, rot: 90 });
    // the key order the loader writes, so a saved shelf reads back the same
    expect(Object.keys(e)).toEqual(["id", "t", "src", "page", "cut", "shape", "rot"]);
    // the cut is its own copy, never the piece's array
    const p = piece();
    expect(pdfElementOf(p, 0, "x").cut).not.toBe(p.cut);
    // an upright page and a rectangle write neither key
    const plain = pdfElementOf(piece(), 0, "x");
    expect("rot" in plain || "shape" in plain).toBe(false);
  });

  it("samePdfElement compares numbers exactly and shapes with sameCutShape", () => {
    const a = el({ shape: lasso(6) });
    expect(samePdfElement(a, el({ id: "other", shape: { k: "lasso", p: a.shape!.k === "lasso" ? a.shape!.p : "" } }))).toBe(true);
    // the turn of the page it was cut on does not count
    expect(samePdfElement(a, el({ shape: a.shape, rot: 270 }))).toBe(true);
    expect(samePdfElement(a, el({ shape: lasso(7) }))).toBe(false);
    expect(samePdfElement(a, el())).toBe(false);
    expect(samePdfElement(el(), el({ cut: [30, 50, 120, 40.000001] }))).toBe(false);
    expect(samePdfElement(el(), el({ cut: [30.5, 50, 120, 40] }))).toBe(false);
    expect(samePdfElement(el(), el({ page: 2 }))).toBe(false);
    expect(samePdfElement(el(), el({ src: "T" }))).toBe(false);
    expect(samePdfElement(el({ shape: { k: "ellipse" } }), el({ shape: { k: "ellipse" } }))).toBe(true);
    const photo = { id: "E", t: "photo" } as unknown as PdfElement;
    expect(samePdfElement(photo, el())).toBe(false);
  });

  it("keepPdfElement adds the newest element last, and the same cut again moves to the end", () => {
    const first = keepPdfElement(project(), piece(), 0);
    expect(first.pushedOut).toBe(0);
    expect(first.project.elements).toHaveLength(1);
    const id = first.project.elements![0]!.id;
    const other = keepPdfElement(first.project, piece({ cut: [1, 2, 3, 4] }), 0).project;
    const again = keepPdfElement(other, piece(), 90).project;
    expect(again.elements!.map((e) => e.id)).toEqual([other.elements![1]!.id, id]);
  });

  it("keepPdfElement gives a lasso only what the pieces and spots leave of the budget", () => {
    // 100 lasso pieces and their fills hold the whole budget (one shared outline)
    const big = lasso(1000);
    const marks: PdfAnnot[] = [];
    for (let i = 0; i < CUT_SHAPE_TOTAL_POINTS / 2000; i++) {
      marks.push({ id: `f${i}`, t: "cutfill", x: 0, y: 0, w: 10, h: 10, of: `c${i}`, c: "#ffffff", shape: big });
      marks.push(piece({ id: `c${i}`, shape: big }));
    }
    const full = keepPdfElement(project(marks), piece({ shape: lasso(10) }), 0).project;
    // no room left: kept as its box
    expect(full.elements![0]!.shape).toBeUndefined();
    // with one piece fewer there is room for it
    const roomy = keepPdfElement(project(marks.slice(2)), piece({ shape: lasso(10) }), 0).project;
    expect(roomy.elements![0]!.shape?.k).toBe("lasso");
  });

  it("makeKeep calls the notice once however many cuts push out", () => {
    const full: PdfElement[] = Array.from({ length: ELEMENTS_MAX }, (_, i) => el({ id: `E${i}`, cut: [i, 1, 10, 10] }));
    const notice = vi.fn();
    const keep = makeKeep(notice);
    let p = project([], full);
    p = keep(p, piece(), 0);
    expect(p.elements).toHaveLength(ELEMENTS_MAX);
    expect(p.elements![0]!.id).toBe("E1");
    expect(notice).toHaveBeenCalledTimes(1);
    p = keep(p, piece({ cut: [5, 5, 5, 5] }), 0);
    p = keep(p, piece({ cut: [6, 6, 6, 6] }), 0);
    expect(p.elements![0]!.id).toBe("E3");
    expect(notice).toHaveBeenCalledTimes(1);
    // a cut that pushes nothing out says nothing
    const quiet = vi.fn();
    makeKeep(quiet)(project(), piece(), 0);
    expect(quiet).not.toHaveBeenCalled();
  });
});

describe("where a placed element lands", () => {
  it("pieceForElement centres the cut size at the point", () => {
    const shape = lasso(5);
    const a = pieceForElement(el({ shape }), 612, 792, 0, 300, 400);
    expect(a).toEqual({ id: "E", t: "cutout", x: 240, y: 380, w: 120, h: 40, src: "S", page: 3, cut: [30, 50, 120, 40], shape });
    expect("r" in a).toBe(false);
  });

  it("pieceForElement turns by the difference of display turns", () => {
    // cut on a page shown at 90, placed on an upright page: turned 270, sides swapped
    const a = pieceForElement(el({ rot: 90 }), 612, 792, 0, 300, 400);
    expect(a.r).toBe(270);
    expect([a.x, a.y, a.w, a.h]).toEqual([280, 340, 40, 120]);
    // the same turn on both: upright
    const b = pieceForElement(el({ rot: 90 }), 612, 792, 90, 300, 400);
    expect("r" in b).toBe(false);
    expect([b.w, b.h]).toEqual([120, 40]);
    // upright when cut, placed on a page shown at 180
    expect(pieceForElement(el(), 612, 792, 180, 300, 400).r).toBe(180);
  });

  it("pieceForElement shrinks a piece larger than the page and keeps proportions", () => {
    const a = pieceForElement(el({ cut: [0, 0, 900, 300] }), 600, 800, 0, 300, 400);
    expect(a.w).toBeCloseTo(600, 9);
    expect(a.h).toBeCloseTo(200, 9);
    expect(a.x).toBeCloseTo(0, 9);
    expect(a.y).toBeCloseTo(300, 9);
    // the cut it shows is unchanged: only its box is smaller
    expect(a.cut).toEqual([0, 0, 900, 300]);
    const tall = pieceForElement(el({ cut: [0, 0, 100, 2000] }), 600, 800, 0, 300, 400);
    expect([tall.w, tall.h]).toEqual([40, 800]);
    expect([tall.x, tall.y]).toEqual([280, 0]);
  });

  it("pieceForElement keeps the piece on the page near an edge", () => {
    const tl = pieceForElement(el(), 612, 792, 0, 5, 3);
    expect([tl.x, tl.y]).toEqual([0, 0]);
    const br = pieceForElement(el(), 612, 792, 0, 610, 790);
    expect([br.x, br.y]).toEqual([612 - 120, 792 - 40]);
    // a turned piece is kept on by its turned box
    const turned = pieceForElement(el({ rot: 270 }), 612, 792, 0, 611, 791);
    expect([turned.x, turned.y, turned.w, turned.h]).toEqual([612 - 40, 792 - 120, 40, 120]);
  });
});
