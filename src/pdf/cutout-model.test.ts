// Cut-outs in the model (0.9.6): the drawing tiers, the cut itself, its fill
// following the piece through every page and mark operation, pasting across
// projects, turning, and the panel's memoized fill lookup.

import { describe, expect, it } from "vitest";
import "../core/pdf-sanitize"; // registers the PDF rules checkInvariants dispatches to
import { createPdfProject } from "../core/pdf-project";
import { checkInvariants } from "../core/project";
import type { PdfAnnot, PdfCutFill, PdfCutout, PdfSource, ProjectFile } from "../core/types";
import { PDF_MAX_ANNOTS_PER_PAGE } from "../core/types";
import { encodePoints } from "../image/strokes";
import {
  addCutout,
  cutFillOf,
  cutoutsPastEnd,
  deletePages,
  drawOrder,
  dropUnusedSources,
  duplicatePages,
  isPageLayer,
  pageAnnots,
  pasteAnnots,
  pasteSourcesFor,
  removeAnnots,
  replaceAnnot,
  scaleAnnot,
  setCutFill,
  translateAnnot,
  turnCutout,
  updateAnnot,
} from "./model";

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
  }
  return v;
}

const SRC: PdfSource = { id: "src", path: "C:\\a.pdf", size: 10, mtimeMs: 20, pages: 5 };

/** Pages P1..P3 (source pages 0..2 of a 5-page "src"), `annots` as given; frozen. */
function doc(annots: Record<string, PdfAnnot[]> = {}): ProjectFile {
  let n = 0;
  const p = createPdfProject("Doc", SRC, { id: () => ["src", "P1", "P2", "P3", "P4", "P5", "proj", "trk"][n++]! });
  const rec = Object.assign(Object.create(null) as Record<string, PdfAnnot[]>, annots);
  return deepFreeze({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.slice(0, 3), annots: rec } });
}

const piece = (id: string, extra: Partial<PdfCutout> = {}): PdfCutout => ({ id, t: "cutout", x: 300, y: 40, w: 100, h: 40, src: "src", page: 4, cut: [10, 20, 100, 40], ...extra });
const fill = (id: string, of: string, extra: Partial<PdfCutFill> = {}): PdfCutFill => ({ id, t: "cutfill", x: 10, y: 20, w: 100, h: 40, of, c: "#ffffff", ...extra });
const white = (id: string): PdfAnnot => ({ id, t: "whiteout", x: 1, y: 2, w: 3, h: 4, c: "#ffffff" });
const bg = (id: string): PdfAnnot => ({ id, t: "image", x: 0, y: 0, w: 10, h: 10, media: "m1", bg: true });
const ink = (id: string): PdfAnnot => ({ id, t: "ink", kind: "pen", c: "#000000", w: 2, o: 1, p: encodePoints(new Float32Array([0, 0, 1, 5, 5, 1])) });

const ids = (list: readonly PdfAnnot[]) => list.map((a) => a.id);
const clean = (p: ProjectFile) => expect(checkInvariants(p)).toEqual([]);

describe("drawOrder and isPageLayer", () => {
  it("page pictures, cut fills, cut-outs, then the rest in list order", () => {
    const list = [white("w1"), piece("c1"), ink("k1"), fill("f1", "c1"), bg("b1"), white("w2"), piece("c2"), fill("f2", "c2")];
    expect(ids(drawOrder(list))).toEqual(["b1", "f1", "f2", "c1", "c2", "w1", "k1", "w2"]);
  });

  it("the very list when already in tier order, or with no cut kinds (no allocation)", () => {
    const ordered = [bg("b1"), fill("f1", "c1"), piece("c1"), white("w1")];
    expect(drawOrder(ordered)).toBe(ordered);
    const none = [white("w1"), ink("k1")];
    expect(drawOrder(none)).toBe(none);
  });

  it("the same array for the same out-of-order list, a new one for a new list", () => {
    const list = [white("w1"), piece("c1"), ink("k1"), fill("f1", "c1"), bg("b1"), white("w2"), piece("c2"), fill("f2", "c2")];
    const first = drawOrder(list);
    expect(first).not.toBe(list);
    expect(drawOrder(list)).toBe(first);
    const copy = [...list];
    const again = drawOrder(copy);
    expect(again).not.toBe(first);
    expect(ids(again)).toEqual(ids(first));
  });

  it("a long mixed list keeps list order inside each tier", () => {
    const makers = [
      (i: number) => bg(`b${i}`),
      (i: number) => fill(`f${i}`, `c${i}`),
      (i: number) => piece(`c${i}`),
      (i: number) => (i % 2 === 0 ? white(`w${i}`) : ink(`k${i}`)),
    ];
    // Tiers in a scrambled but fixed pattern, so every tier appears many
    // times, out of order, and with uneven counts (3 > 2 > 1 > 0).
    const pattern = [3, 2, 3, 1, 0, 3, 2, 1, 3, 3, 2, 0, 1, 3, 2, 3, 1];
    const list: PdfAnnot[] = [];
    for (let i = 0; i < 50; i++) list.push(makers[pattern[i % pattern.length]!]!(i));
    const tier = (a: PdfAnnot) => (a.t === "image" ? 0 : a.t === "cutfill" ? 1 : a.t === "cutout" ? 2 : 3);
    const expected = list
      .map((a, i) => ({ a, i, t: tier(a) }))
      .sort((x, y) => x.t - y.t || x.i - y.i)
      .map((e) => e.a.id);
    expect(ids(drawOrder(list))).toEqual(expected);
    expect(drawOrder(list)).toHaveLength(50);
  });

  it("only a page picture and a cut fill are part of the page", () => {
    expect([bg("b"), fill("f", "c"), piece("c"), white("w")].map(isPageLayer)).toEqual([true, true, false, false]);
  });
});

describe("addCutout", () => {
  it("puts the fill then the piece on top of the page, as one new project", () => {
    const p = doc({ P1: [white("w1")] });
    const out = addCutout(p, "P1", piece("c1"), fill("f1", "c1"));
    expect(ids(pageAnnots(out, "P1"))).toEqual(["w1", "f1", "c1"]);
    expect(pageAnnots(out, "P1")[0]).toBe(pageAnnots(p, "P1")[0]);
    clean(out);
  });

  it("refuses a page with room for one, a fill of another piece, a shared or used id, an unknown page", () => {
    const full = doc({ P1: Array.from({ length: PDF_MAX_ANNOTS_PER_PAGE - 1 }, (_, i) => white(`w${i}`)) });
    expect(addCutout(full, "P1", piece("c1"), fill("f1", "c1"))).toBe(full);
    const p = doc({ P1: [white("w1")] });
    expect(addCutout(p, "P1", piece("c1"), fill("f1", "c2"))).toBe(p);
    expect(addCutout(p, "P1", piece("c1"), fill("c1", "c1"))).toBe(p);
    expect(addCutout(p, "P1", piece("w1"), fill("f1", "w1"))).toBe(p);
    expect(addCutout(p, "P9", piece("c1"), fill("f1", "c1"))).toBe(p);
  });
});

describe("a cut-out's fills follow it", () => {
  it("removeAnnots of a piece takes its fills on two other pages, in one project", () => {
    const p = doc({ P1: [fill("f1", "c1"), white("w1")], P2: [fill("f2", "c1")], P3: [piece("c1"), fill("f3", "c9"), piece("c9")] });
    const out = removeAnnots(p, [{ pageId: "P3", id: "c1" }]);
    expect(ids(pageAnnots(out, "P1"))).toEqual(["w1"]);
    expect("P2" in out.pdf!.annots).toBe(false);
    expect(ids(pageAnnots(out, "P3"))).toEqual(["f3", "c9"]);
    clean(out);
  });

  it("removing a whiteout leaves the untouched pages' lists the same objects", () => {
    const p = doc({ P1: [fill("f1", "c1"), white("w1")], P2: [white("w2")], P3: [piece("c1")] });
    const out = removeAnnots(p, [{ pageId: "P2", id: "w2" }]);
    expect(out.pdf!.annots.P1).toBe(p.pdf!.annots.P1);
    expect(out.pdf!.annots.P3).toBe(p.pdf!.annots.P3);
  });

  it("deletePages of the page holding a moved piece removes its fill on page 1", () => {
    const p = doc({ P1: [fill("f1", "c1"), white("w1")], P2: [piece("c1")] });
    const out = deletePages(p, ["P2"]);
    expect(ids(pageAnnots(out, "P1"))).toEqual(["w1"]);
    clean(out);
    // a page without a piece shares the other lists
    const q = doc({ P1: [white("w1")], P2: [white("w2")] });
    expect(deletePages(q, ["P2"]).pdf!.annots.P1).toBe(q.pdf!.annots.P1);
  });

  it("duplicatePages points a copied fill at the copy's piece when both are on the page", () => {
    const p = doc({ P1: [fill("f1", "c1"), piece("c1")] });
    const out = duplicatePages(p, ["P1"]);
    const copy = out.pdf!.pages[1]!.id;
    const [f, c] = pageAnnots(out, copy) as [PdfCutFill, PdfCutout];
    expect(c.t).toBe("cutout");
    expect(c.id).not.toBe("c1");
    expect(f.of).toBe(c.id);
    expect(pageAnnots(out, "P1")).toBe(pageAnnots(p, "P1"));
    clean(out);
  });

  it("duplicatePages keeps of when the piece lives on another page (one piece, two fills)", () => {
    const p = doc({ P1: [fill("f1", "c1")], P3: [piece("c1")] });
    const out = duplicatePages(p, ["P1"]);
    const [f] = pageAnnots(out, out.pdf!.pages[1]!.id) as [PdfCutFill];
    expect(f.of).toBe("c1");
    expect(f.id).not.toBe("f1");
    clean(out);
  });
});

describe("setCutFill", () => {
  const p = () => doc({ P1: [fill("f1", "c1"), white("w1")], P2: [fill("f2", "c1", { c: "#000000" })], P3: [piece("c1")] });

  it("sets the colour of every fill of the piece, normalised", () => {
    const q = p();
    const out = setCutFill(q, "c1", "#ABC");
    expect([pageAnnots(out, "P1")[0], pageAnnots(out, "P2")[0]]).toMatchObject([{ c: "#aabbcc" }, { c: "#aabbcc" }]);
    // the rest is shared
    expect(pageAnnots(out, "P1")[1]).toBe(pageAnnots(q, "P1")[1]);
    expect(out.pdf!.annots.P3).toBe(q.pdf!.annots.P3);
    clean(out);
  });

  it("null takes the key off (None): the original shows", () => {
    const out = setCutFill(p(), "c1", null);
    for (const pg of ["P1", "P2"]) expect("c" in pageAnnots(out, pg)[0]!).toBe(false);
    clean(out);
  });

  it("the same value, an unreadable colour, or no fill: the input itself", () => {
    const one = doc({ P1: [fill("f1", "c1")], P3: [piece("c1")] });
    expect(setCutFill(one, "c1", "#ffffff")).toBe(one);
    expect(setCutFill(one, "c1", "red")).toBe(one);
    expect(setCutFill(one, "c9", "#000000")).toBe(one);
    const none = setCutFill(one, "c1", null);
    expect(setCutFill(none, "c1", null)).toBe(none);
  });
});

describe("cutFillOf", () => {
  it("finds the first fill of a piece in page order, or null", () => {
    const p = doc({ P2: [fill("f2", "c1")], P3: [fill("f3", "c1"), piece("c1")] });
    expect(cutFillOf(p, "c1")!.id).toBe("f2");
    expect(cutFillOf(p, "zz")).toBeNull();
  });

  it("reads each page list once, and after a change only the changed list (per-list memo)", () => {
    const reads = new Map<string, number>();
    const counted = (key: string, list: PdfAnnot[]): PdfAnnot[] =>
      new Proxy(list, {
        get(t, k, r) {
          if (typeof k === "string" && /^\d+$/.test(k)) reads.set(key, (reads.get(key) ?? 0) + 1);
          return Reflect.get(t, k, r);
        },
      });
    const base = doc();
    const lists = { P1: counted("P1", [white("w1"), ink("k1")]), P2: counted("P2", [white("w2")]), P3: counted("P3", [fill("f3", "c1"), piece("c1")]) };
    const p = { ...base, pdf: { ...base.pdf!, annots: Object.assign(Object.create(null) as Record<string, PdfAnnot[]>, lists) } };
    expect(cutFillOf(p, "c1")!.id).toBe("f3");
    expect(cutFillOf(p, "zz")).toBeNull();
    expect(Object.fromEntries(reads)).toEqual({ P1: 2, P2: 1, P3: 2 });
    // a mark on page 2 moves: pages 1 and 3 keep their list objects
    reads.clear();
    const moved = counted("P2'", [translateAnnot(white("w2"), 5, 5)]);
    const q = { ...p, pdf: { ...p.pdf, annots: Object.assign(Object.create(null) as Record<string, PdfAnnot[]>, { ...lists, P2: moved }) } };
    expect(cutFillOf(q, "zz")).toBeNull();
    expect(Object.fromEntries(reads)).toEqual({ "P2'": 1 });
  });
});

describe("pasting cut-outs", () => {
  const other: PdfSource = { id: "o1", path: "D:\\b.pdf", size: 3, mtimeMs: 4, pages: 9 };

  it("pasteSourcesFor: the project's source of the same file, else the clip's own id, else a fresh one", () => {
    const p = doc();
    const same = { ...SRC, id: "theirs" };
    const clash = { ...other, id: "src" };
    let n = 0;
    const map = pasteSourcesFor(p, [same, other, clash], () => `new${n++}`);
    expect(map.get("theirs")).toBe(p.pdf!.sources[0]);
    expect(map.get("o1")).toEqual(other);
    // "src" is the project's id for ANOTHER file: the clash gets ids()
    expect(map.get("src")).toEqual({ ...other, id: "new0" });
    expect(pasteSourcesFor(p, [{ ...other, id: "__proto__" }], () => "fresh").get("__proto__")!.id).toBe("fresh");
  });

  it("an identity match reuses the project's source id: no source is added", () => {
    const p = doc();
    const theirs = { ...SRC, id: "theirs" };
    const map = pasteSourcesFor(p, [theirs]);
    const out = pasteAnnots(p, "P1", [piece("c1", { src: "theirs" })], 0, 0, [], () => "n0", map);
    expect(pageAnnots(out.project, "P1")[0]).toMatchObject({ id: "n0", src: "src" });
    expect(out.project.pdf!.sources).toBe(p.pdf!.sources);
    clean(out.project);
  });

  it("a new file is added under its own id; a clashing id under ids()", () => {
    const p = doc();
    const out = pasteAnnots(p, "P1", [piece("c1", { src: "o1", page: 8 })], 0, 0, [], () => "n0", pasteSourcesFor(p, [other]));
    expect(out.project.pdf!.sources.map((s) => s.id)).toEqual(["src", "o1"]);
    expect(pageAnnots(out.project, "P1")[0]).toMatchObject({ src: "o1", page: 8 });
    clean(out.project);
    const clash = { ...other, id: "src" };
    const map = pasteSourcesFor(p, [clash], () => "fresh");
    const out2 = pasteAnnots(p, "P1", [piece("c1", { src: "src", page: 8 })], 0, 0, [], () => "n0", map);
    expect(out2.project.pdf!.sources.map((s) => s.id)).toEqual(["src", "fresh"]);
    expect(pageAnnots(out2.project, "P1")[0]).toMatchObject({ src: "fresh" });
    clean(out2.project);
  });

  it("refuses a piece whose source is found nowhere, or lacks its page", () => {
    const p = doc();
    expect(pasteAnnots(p, "P1", [piece("c1", { src: "o1" })], 0, 0, []).project).toBe(p);
    expect(pasteAnnots(p, "P1", [piece("c1", { page: 5 })], 0, 0, []).project).toBe(p);
    // a piece of the project's own source pastes without a map (Duplicate)
    expect(pasteAnnots(p, "P1", [piece("c1")], 0, 0, [], () => "n0").ids).toEqual(["n0"]);
  });

  it("never pastes a cut fill", () => {
    const p = doc();
    const out = pasteAnnots(p, "P1", [fill("f1", "c1"), piece("c1")], 0, 0, [], () => "n0");
    expect(ids(pageAnnots(out.project, "P1"))).toEqual(["n0"]);
    expect(pasteAnnots(p, "P1", [fill("f1", "c1")], 0, 0, []).project).toBe(p);
  });
});

describe("turnCutout and replaceAnnot", () => {
  it("+90 on a 100×40 box at (10, 10): r 90 and a 40×100 box with the same centre", () => {
    const a = piece("c1", { x: 10, y: 10, w: 100, h: 40 });
    expect(turnCutout(a, 90)).toStrictEqual({ ...a, x: 40, y: -20, w: 40, h: 100, r: 90 });
    expect(turnCutout(a, 180)).toStrictEqual({ ...a, r: 180 });
    expect(turnCutout(a, -90)).toMatchObject({ r: 270, w: 40, h: 100 });
  });

  it("0 (or not a quarter turn) is the same object; 270 + 90 drops r", () => {
    const a = piece("c1");
    expect(turnCutout(a, 0)).toBe(a);
    expect(turnCutout(a, 360)).toBe(a);
    expect(turnCutout(a, 45)).toBe(a);
    const back = turnCutout(turnCutout(a, 270), 90);
    expect("r" in back).toBe(false);
    expect(back).toStrictEqual(a);
  });

  it("replaceAnnot adds r where updateAnnot cannot", () => {
    const p = doc({ P1: [piece("c1")] });
    const turned = turnCutout(pageAnnots(p, "P1")[0] as PdfCutout, 90);
    expect(updateAnnot(p, "P1", "c1", { r: 90 } as never)).toBe(p);
    const out = replaceAnnot(p, "P1", turned);
    expect(pageAnnots(out, "P1")[0]).toBe(turned);
    clean(out);
    // another kind, an unknown mark, the same object: refused
    expect(replaceAnnot(p, "P1", { ...white("c1") })).toBe(p);
    expect(replaceAnnot(p, "P1", piece("zz"))).toBe(p);
    expect(replaceAnnot(p, "P1", pageAnnots(p, "P1")[0]!)).toBe(p);
  });

  it("moving and squishing a piece keep its cut, source and page", () => {
    const a = piece("c1", { r: 90 });
    expect(translateAnnot(a, 5, 6)).toStrictEqual({ ...a, x: 305, y: 46 });
    const s = scaleAnnot(a, [300, 40, 100, 40], [0, 0, 50, 80]) as PdfCutout;
    expect(s).toMatchObject({ x: 0, y: 0, w: 50, h: 80, src: "src", page: 4, cut: [10, 20, 100, 40], r: 90 });
  });
});

describe("cutoutsPastEnd and dropUnusedSources", () => {
  it("lists only pieces at page >= the opened document's count; an unopened source lists none", () => {
    const p = doc({ P1: [piece("c1", { page: 4 }), piece("c2", { page: 2 })], P2: [piece("c3", { page: 3 })] });
    expect(cutoutsPastEnd(p, () => 3)).toEqual([
      { pageId: "P1", id: "c1" },
      { pageId: "P2", id: "c3" },
    ]);
    expect(cutoutsPastEnd(p, () => null)).toEqual([]);
    expect(cutoutsPastEnd(p, () => 5)).toEqual([]);
  });

  it("keeps a source used only by a cut-out", () => {
    const p = doc();
    const two = { ...p, pdf: { ...p.pdf!, sources: [...p.pdf!.sources, { id: "o1", path: "D:\\b.pdf", size: 3, mtimeMs: 4, pages: 9 }] } };
    const used = { ...two, pdf: { ...two.pdf, annots: Object.assign(Object.create(null) as Record<string, PdfAnnot[]>, { P2: [piece("c1", { src: "o1" })] }) } };
    expect(dropUnusedSources(used)).toBe(used);
    expect(dropUnusedSources(two).pdf!.sources.map((s) => s.id)).toEqual(["src"]);
  });
});
