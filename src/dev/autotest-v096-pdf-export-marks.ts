// E2E blocks for 0.9.6: pdf-export-marks. DEV-only: imported lazily by
// autotest-v096.ts.
//
// NOTHING under src/pdf is imported statically here: each block reaches the
// module it drives with `await import(...)` (type-only imports are erased).
//
// Both blocks build a one-page PDF project in memory (a blank Letter page, no
// source file, nothing saved, no screen left), export it through the app's
// own path (`exportPdf` with the app's dependencies) into the autotest
// scratch folder twice — marks drawn into the page, then marks as
// annotations — and render each file with the app's pdf.js (annotations on
// for the second) to read its pixels. Every file a block writes is deleted
// and every document destroyed in its finally.
//
// 1. pdf-opacity-export-pixels: a black text box with black text, a black
//    rect outline and a picture, each at 50 %: the box is ONE flat grey
//    (its glyphs never darker than its fill: a transparency group), the
//    outline grey, the page around white, and the picture halfway between
//    the same picture drawn opaque beside it and the page.
// 2. ink-pdf-shape-export-pixels: a red-filled rounded rect with an 8 pt
//    black outline and a dashed line: the centre is red, the square corner
//    of the box is page white (the corner is rounded), its top edge is
//    drawn, and the line is several separate dashes.

import { invoke } from "@tauri-apps/api/core";
import { errorDetail, ipc } from "../core/ipc";
import type { MediaRef, PdfAnnot, ProjectFile } from "../core/types";
import type { Wave1Ctx } from "./autotest-wave1";

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });

const PAGE_W = 612;
const PAGE_H = 792;
/** Rendering scale for pixel checks (px per point). */
const SCALE = 2;

const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));
const rnd = (n: number): number => Math.round(n);

async function within<T>(p: Promise<T>, msMax: number, what: string): Promise<T> {
  let timer = 0;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`timed out after ${msMax} ms waiting for ${what}`)), msMax);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- the slice of pdf.js the blocks read ---------------- */

interface PageLite {
  getViewport(o: { scale: number }): { width: number; height: number };
  render(o: Record<string, unknown>): { promise: Promise<void> };
  cleanup(): void;
}
interface ProxyLite {
  numPages: number;
  getPage(n: number): Promise<PageLite>;
}

/** A rendered page: RGBA, `w` × `h` px. */
interface Pixels {
  w: number;
  h: number;
  d: Uint8ClampedArray;
}

/** The pixel at a page-space point (points, y down). */
function at(px: Pixels, x: number, y: number): [number, number, number] {
  const i = (Math.floor(y * SCALE) * px.w + Math.floor(x * SCALE)) * 4;
  return [px.d[i]!, px.d[i + 1]!, px.d[i + 2]!];
}
const lumaOf = ([r, g, b]: [number, number, number]): number => 0.299 * r + 0.587 * g + 0.114 * b;
const luma = (px: Pixels, x: number, y: number): number => lumaOf(at(px, x, y));

/** Luma range and count of pixels below `dark` inside a page-space rect. */
function lumaIn(px: Pixels, x: number, y: number, w: number, h: number, dark: number): { min: number; max: number; below: number; n: number } {
  let min = 255;
  let max = 0;
  let below = 0;
  let n = 0;
  for (let py = Math.ceil(y * SCALE); py < Math.floor((y + h) * SCALE); py++) {
    for (let qx = Math.ceil(x * SCALE); qx < Math.floor((x + w) * SCALE); qx++) {
      const i = (py * px.w + qx) * 4;
      const l = 0.299 * px.d[i]! + 0.587 * px.d[i + 1]! + 0.114 * px.d[i + 2]!;
      if (l < min) min = l;
      if (l > max) max = l;
      if (l < dark) below++;
      n++;
    }
  }
  return { min, max, below, n };
}

/** A one-page PDF project on a blank Letter page holding `marks`. */
function pdfProject(marks: PdfAnnot[], media: MediaRef[] = []): ProjectFile {
  const pageId = `p-${Math.random().toString(36).slice(2, 8)}`;
  return {
    schema: 4,
    kind: "pdf",
    app: "taroting",
    id: `autotest-pdf-marks-${Date.now().toString(36)}`,
    name: "autotest pdf marks",
    createdAt: "",
    modifiedAt: "",
    media,
    timeline: { tracks: [] } as unknown as ProjectFile["timeline"],
    export: {} as ProjectFile["export"],
    pdf: { sources: [], pages: [{ id: pageId, src: null, page: 0, rotate: 0, w: PAGE_W, h: PAGE_H }], annots: { [pageId]: marks }, forms: {} },
  } as ProjectFile;
}

const mid = (): string => `m-${Math.random().toString(36).slice(2, 8)}`;

/* ================================================================== */

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;

  /** Scratch output: the autotest root, never the repo or the owner's folders. */
  let outDir = "";
  const scratchDir = async (): Promise<string> => {
    if (outDir) return outDir;
    const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
    assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
    outDir = dir;
    return dir;
  };

  /** Export `project` into the scratch folder (marks drawn in or as annotations). */
  const exportTo = async (project: ProjectFile, tag: string, flatten: boolean, outs: string[]): Promise<{ path: string; ms: number }> => {
    const dir = await scratchDir();
    const target = `${dir}\\autotest-pdf-marks-${tag}-${flatten ? "flat" : "annots"}-${Date.now().toString(36)}.pdf`;
    outs.push(target);
    const { exportPdf } = await import("../pdf/export/export");
    const t = performance.now();
    const res = await within(exportPdf(project, { flattenMarks: flatten, flattenForms: false }, target), 8_000, `the ${tag} export`).catch((e: unknown) => {
      throw new Error(`the ${tag} export (${flatten ? "drawn in" : "annotations"}) failed: ${errorDetail(e).message}`);
    });
    if (res.path !== target) outs.push(res.path);
    return { path: res.path, ms: Math.round(performance.now() - t) };
  };

  /** Page 1 of an exported file rendered at SCALE on white, annotations drawn
   *  (`annots`) or not. */
  const render = async (path: string, annots: boolean, opened: { destroy(): Promise<void> }[]): Promise<Pixels> => {
    const { openPdf } = await import("../pdf/view");
    const { loadPdfjs } = await import("../pdf/view/pdfjs");
    const pdfjs = (await loadPdfjs()) as unknown as { AnnotationMode: { DISABLE: number; ENABLE: number } };
    const doc = await within(openPdf(`autotest-pdf-marks-${opened.length}`, path), 5_000, `pdf.js to open ${path}`);
    opened.push(doc);
    const proxy = doc.doc as ProxyLite;
    assert(proxy.numPages === 1, `the export has ${proxy.numPages} pages, not 1`);
    const page = await proxy.getPage(1);
    const vp = page.getViewport({ scale: SCALE });
    const c = document.createElement("canvas");
    c.width = Math.ceil(vp.width);
    c.height = Math.ceil(vp.height);
    try {
      const annotationMode = annots ? pdfjs.AnnotationMode.ENABLE : pdfjs.AnnotationMode.DISABLE;
      await page.render({ canvas: c, viewport: vp, annotationMode, background: "#ffffff" }).promise;
      const g = c.getContext("2d", { willReadFrequently: true })!;
      return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
    } finally {
      page.cleanup();
      c.width = 0;
      c.height = 0;
    }
  };

  await test("pdf-opacity-export-pixels", async () => {
    const t0 = performance.now();
    const outs: string[] = [];
    const opened: { destroy(): Promise<void> }[] = [];
    try {
      const GRID = `${fixturesDir}\\image_grid_641x361.png`;
      const stat = await ipc.fileStat(GRID).catch(() => null);
      assert(stat !== null, `fixture missing: ${GRID} — run npm run fixtures`);
      const media: MediaRef = { id: mid(), path: GRID, size: stat!.size, mtimeMs: stat!.mtimeMs, kind: "image", duration: 0, hasAudio: false };
      // whole points everywhere, so the two pictures land on the same pixel grid
      const box = { x: 72, y: 72, w: 160, h: 60 };
      const text: PdfAnnot = {
        id: mid(),
        t: "text",
        ...box,
        text: "XX",
        font: "Arial",
        size: 36,
        c: "#000000",
        bold: false,
        italic: false,
        align: "left",
        bg: "#000000",
        o: 0.5,
      };
      // outline 20 pt wide: its top edge spans y 62..82
      const rect: PdfAnnot = { id: mid(), t: "rect", c: "#000000", w: 20, a: [300, 72], b: [460, 152], o: 0.5 };
      const pic = { w: 160, h: 90 };
      const faded: PdfAnnot = { id: mid(), t: "image", x: 72, y: 300, ...pic, media: media.id, o: 0.5 };
      const solid: PdfAnnot = { id: mid(), t: "image", x: 300, y: 300, ...pic, media: media.id };
      const project = pdfProject([text, rect, faded, solid], [media]);
      const samples: [number, number][] = [[0.21, 0.23], [0.5, 0.5], [0.79, 0.31], [0.33, 0.77], [0.62, 0.68], [0.85, 0.86]];

      const report: string[] = [];
      for (const flatten of [true, false]) {
        const mode = flatten ? "drawn in" : "as annotations";
        const out = await exportTo(project, "opacity", flatten, outs);
        const px = await render(out.path, !flatten, opened);

        // the text box: ONE grey, glyphs and fill composited together
        const inBox = lumaIn(px, box.x + 2, box.y + 2, box.w - 4, box.h - 4, 100);
        assert(inBox.n > 1000, `${mode}: the text box sampled only ${inBox.n} px`);
        assert(inBox.min >= 112 && inBox.max <= 144, `${mode}: the 50 % text box is not one flat grey: luma ${rnd(inBox.min)}..${rnd(inBox.max)} (want 128 ± 16) — its glyphs show through its fill`);
        assert(inBox.below <= 8, `${mode}: ${inBox.below} px of the text box are darker than 100: the glyphs over the fill are not one group`);

        // the outline: grey on its stroke, white inside it and beside it
        const stroke = lumaIn(px, 378, 70, 4, 4, 0);
        assert(stroke.min >= 112 && stroke.max <= 144, `${mode}: the 50 % rect outline reads luma ${rnd(stroke.min)}..${rnd(stroke.max)} (want 128 ± 16)`);
        const hollow = luma(px, 380, 112);
        const page = luma(px, 560, 72);
        assert(hollow >= 250 && page >= 250, `${mode}: the page is not white around the outline (inside ${rnd(hollow)}, beside ${rnd(page)})`);

        // the picture: halfway between the opaque picture and the page
        const offs: string[] = [];
        let coloured = 0;
        for (const [fx, fy] of samples) {
          const o = luma(px, 300 + fx * pic.w, 300 + fy * pic.h);
          const f = luma(px, 72 + fx * pic.w, 300 + fy * pic.h);
          if (o < 215) coloured++;
          const want = (o + 255) / 2;
          offs.push(`${rnd(f)}/${rnd(want)}`);
          assert(Math.abs(f - want) <= 14, `${mode}: the 50 % picture at (${fx}, ${fy}) reads luma ${rnd(f)}, not about ${rnd(want)} (opaque ${rnd(o)}, page 255)`);
        }
        assert(coloured >= 3, `${mode}: only ${coloured} of the sample points fall on the grid's colour (the check would prove nothing)`);
        report.push(`${mode} (${out.ms} ms): box ${rnd(inBox.min)}..${rnd(inBox.max)}, outline ${rnd(stroke.min)}..${rnd(stroke.max)}, picture ${offs.join(" ")}`);
      }
      return `${report.join("; ")} — ${ms(t0)}`;
    } finally {
      for (const d of opened) await d.destroy().catch(() => {});
      for (const o of outs) await removeTestFile(o).catch(() => {});
    }
  });

  await test("ink-pdf-shape-export-pixels", async () => {
    const t0 = performance.now();
    const outs: string[] = [];
    const opened: { destroy(): Promise<void> }[] = [];
    try {
      // 200 x 120 pt, r 0.15 of the short side = 18 pt; outline 8 pt
      const box: PdfAnnot = { id: mid(), t: "rect", c: "#000000", w: 8, a: [100, 100], b: [300, 220], f: "#ff0000", r: 0.15 };
      // dash 8 pt, gap 12 pt (2w, 3w): about 15 dashes along 300 pt
      const line: PdfAnnot = { id: mid(), t: "line", c: "#000000", w: 4, a: [100, 400], b: [400, 400], d: true };
      const project = pdfProject([box, line]);

      const report: string[] = [];
      for (const flatten of [true, false]) {
        const mode = flatten ? "drawn in" : "as annotations";
        const out = await exportTo(project, "shapes", flatten, outs);
        const px = await render(out.path, !flatten, opened);

        const [r, g, b] = at(px, 200, 160);
        assert(r >= 245 && g <= 10 && b <= 10, `${mode}: the rect's centre is rgb(${r}, ${g}, ${b}), not its red fill`);
        const edge = luma(px, 200, 100);
        assert(edge < 60, `${mode}: the rect's top edge reads luma ${rnd(edge)}: no outline drawn`);
        // just inside the square corner: 6 pt off the rounded outline's middle,
        // 2 pt clear of its 4 pt half-width
        const [cr, cg, cb] = at(px, 101, 101);
        assert(cr >= 245 && cg >= 245 && cb >= 245, `${mode}: the pixel inside the rect's square corner is rgb(${cr}, ${cg}, ${cb}), not page white: the corner is not rounded`);

        // the dashed line: separate dark runs along its middle row
        const row = Math.floor(400 * SCALE);
        let runs = 0;
        let dark = false;
        for (let qx = Math.floor(95 * SCALE); qx < Math.ceil(405 * SCALE); qx++) {
          const i = (row * px.w + qx) * 4;
          const d = 0.299 * px.d[i]! + 0.587 * px.d[i + 1]! + 0.114 * px.d[i + 2]! < 128;
          if (d && !dark) runs++;
          dark = d;
        }
        assert(runs >= 3, `${mode}: the dashed line has ${runs} ink run(s) along its middle, not 3 or more`);
        report.push(`${mode} (${out.ms} ms): centre rgb(${r}, ${g}, ${b}), edge ${rnd(edge)}, corner rgb(${cr}, ${cg}, ${cb}), ${runs} dashes`);
      }
      return `${report.join("; ")} — ${ms(t0)}`;
    } finally {
      for (const d of opened) await d.destroy().catch(() => {});
      for (const o of outs) await removeTestFile(o).catch(() => {});
    }
  });
}
