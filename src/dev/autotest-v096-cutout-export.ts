// E2E blocks for 0.9.6: cutout-export. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (the export,
// the model and pdf.js are reached with `await import(...)` in the blocks).
//
// Two blocks, no editor mount and no project on disk (the projects are built
// in memory through the model, so the screen is never touched):
//   pdf-cutout-export-pixels — plain_3p.pdf with page 1's header cut out
//   (white fill behind) and the piece moved down and squished 1.5×1, exported
//   through the app's own `exportPdf`; the FILE read back with pdf.js has 3
//   pages, and pdf.js PAINTS dark text inside the piece's box and nothing in
//   the header's old place.
//   pdf-cutout-page-image-reference — a piece cut from page 3, moved onto
//   page 1, then page 3 deleted from the project: `renderPageImage` of page 1
//   (the Image tab's path, which reads page 3 as a reference page) paints dark
//   pixels inside the piece's box.

import { invoke } from "@tauri-apps/api/core";
import { errorDetail, ipc } from "../core/ipc";
import type { PdfCutFill, PdfCutout, ProjectFile } from "../core/types";
import type { Wave1Ctx } from "./autotest-wave1";

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });

const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));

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

/** The slice of pdf.js the blocks read. */
interface PageLite {
  getViewport(o: { scale: number }): { width: number; height: number };
  render(o: Record<string, unknown>): { promise: Promise<void> };
  cleanup(): void;
}
interface ProxyLite {
  numPages: number;
  getPage(n: number): Promise<PageLite>;
}

/** Page space rect [x, y, w, h] (points, top-left, y down). */
type Box = [number, number, number, number];

/** Dark pixels (luminance under 80) of an RGBA buffer inside `box`, scaled by `k` px per point. */
function darkIn(d: Uint8ClampedArray, width: number, height: number, box: Box, k: number): { dark: number; total: number } {
  const x0 = Math.max(0, Math.floor(box[0] * k));
  const y0 = Math.max(0, Math.floor(box[1] * k));
  const x1 = Math.min(width, Math.ceil((box[0] + box[2]) * k));
  const y1 = Math.min(height, Math.ceil((box[1] + box[3]) * k));
  let dark = 0;
  let total = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      total++;
      if (0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]! < 80) dark++;
    }
  }
  return { dark, total };
}

/** The header "Page N of 3" of the fixture: page space y 40..80. */
const HEADER: Box = [50, 40, 220, 40];
/** Where the piece goes: lower down, 1.5 times as wide. */
const TARGET: Box = [50, 400, 330, 40];

async function plainProject(src: string, name: string): Promise<ProjectFile> {
  const stat = await ipc.fileStat(src);
  if (!stat) throw new Error("plain_3p.pdf could not be stat'ed");
  const { countPages } = await import("../pdf/view/loader");
  const { createPdfProject } = await import("../core/pdf-project");
  return createPdfProject(name, { path: src, size: stat.size, mtimeMs: stat.mtimeMs, pages: await countPages(src) });
}

/** Cut the header of source page `srcPage` on project page `onPage` (fill
 *  `#ffffff` behind), then move the piece to TARGET on page `toPage`. */
async function cutAndMove(p: ProjectFile, srcPage: number, toPage: number): Promise<{ project: ProjectFile; piece: PdfCutout }> {
  const { addCutout, moveAnnot, updateAnnot } = await import("../pdf/model");
  const pdf = p.pdf!;
  const from = pdf.pages[srcPage]!;
  const piece: PdfCutout = { id: `autotest-cut-${srcPage}`, t: "cutout", x: HEADER[0], y: HEADER[1], w: HEADER[2], h: HEADER[3], src: pdf.sources[0]!.id, page: from.page, cut: [...HEADER] };
  const fill: PdfCutFill = { id: `autotest-fill-${srcPage}`, t: "cutfill", x: HEADER[0], y: HEADER[1], w: HEADER[2], h: HEADER[3], of: piece.id, c: "#ffffff" };
  let q = addCutout(p, from.id, piece, fill);
  if (q === p) throw new Error("addCutout refused the cut");
  const to = pdf.pages[toPage]!;
  if (to.id !== from.id) {
    const moved = moveAnnot(q, { pageId: from.id, id: piece.id }, to.id);
    if (moved === q) throw new Error("moveAnnot refused the piece");
    q = moved;
  }
  const placed = updateAnnot(q, to.id, piece.id, { x: TARGET[0], y: TARGET[1], w: TARGET[2], h: TARGET[3] });
  if (placed === q) throw new Error("updateAnnot did not place the piece");
  return { project: placed, piece };
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const SRC = `${fixturesDir}\\pdf\\plain_3p.pdf`;

  await test("pdf-cutout-export-pixels", async () => {
    const t0 = performance.now();
    let out = "";
    let written = "";
    let opened: { destroy(): Promise<void> } | null = null;
    try {
      assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
      const base = await plainProject(SRC, "Autotest cut-out export");
      assert(base.pdf!.pages.length === 3, `plain_3p.pdf has ${base.pdf!.pages.length} pages, not 3`);
      const { project } = await cutAndMove(base, 0, 0);

      const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
      assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
      out = `${dir}\\autotest-cutout-${Date.now().toString(36)}.pdf`;
      const { exportPdf } = await import("../pdf/export/export");
      const res = await within(exportPdf(project, { flattenMarks: false, flattenForms: false }, out), 8_000, "the export").catch((e: unknown) => {
        throw new Error(`export failed: ${errorDetail(e).message}`);
      });
      written = res.path;
      assert(await ipc.pathExists(res.path), `nothing was written at ${res.path}`);

      const { openPdf } = await import("../pdf/view");
      const doc = await within(openPdf("autotest-cutout-export", res.path), 5_000, "pdf.js to open the export");
      opened = doc;
      const proxy = doc.doc as ProxyLite;
      assert(proxy.numPages === 3, `the exported file has ${proxy.numPages} pages, not 3`);

      const page = await proxy.getPage(1);
      let inPiece = { dark: 0, total: 0 };
      let inSpot = { dark: 0, total: 0 };
      const K = 2;
      try {
        const vp = page.getViewport({ scale: K });
        const c = document.createElement("canvas");
        c.width = Math.ceil(vp.width);
        c.height = Math.ceil(vp.height);
        try {
          await within(page.render({ canvas: c, viewport: vp, background: "#ffffff" }).promise, 5_000, "pdf.js to paint page 1");
          const d = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
          inPiece = darkIn(d, c.width, c.height, TARGET, K);
          // the header's old place, a little inside its edges (anti-aliasing)
          inSpot = darkIn(d, c.width, c.height, [HEADER[0] + 1, HEADER[1] + 1, HEADER[2] - 2, HEADER[3] - 2], K);
        } finally {
          c.width = 0;
          c.height = 0;
        }
      } finally {
        page.cleanup();
      }
      assert(inPiece.dark > inPiece.total * 0.01, `the piece's box paints ${inPiece.dark} dark px of ${inPiece.total}: the header was not drawn there`);
      assert(inSpot.dark === 0, `the header's old place still paints ${inSpot.dark} dark px: the fill does not cover it`);
      return `${res.bytes} bytes, 3 pages; piece box ${inPiece.dark}/${inPiece.total} dark px, old spot 0/${inSpot.total} — ${ms(t0)}`;
    } finally {
      if (opened) await opened.destroy().catch(() => {});
      if (out) await removeTestFile(out).catch(() => {});
      if (written && written !== out) await removeTestFile(written).catch(() => {});
    }
  });

  await test("pdf-cutout-page-image-reference", async () => {
    const t0 = performance.now();
    assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
    const base = await plainProject(SRC, "Autotest cut-out reference");
    const { project: moved } = await cutAndMove(base, 2, 0);
    const { deletePages } = await import("../pdf/model");
    const project = deletePages(moved, [base.pdf!.pages[2]!.id]);
    assert(project.pdf!.pages.length === 2, `deleting page 3 left ${project.pdf!.pages.length} pages`);
    const kept = project.pdf!.annots[project.pdf!.pages[0]!.id] ?? [];
    assert(kept.some((a) => a.t === "cutout" && a.page === 2), "the piece of page 3 did not survive the page's deletion");

    const { renderPageImage } = await import("../pdf/editor/page-image");
    const W = 595;
    const H = 842;
    const blob = await within(renderPageImage(project, { page: 1, w: W, h: H, type: "image/png", quality: 100 }), 10_000, "the page picture").catch((e: unknown) => {
      throw new Error(`renderPageImage failed: ${errorDetail(e).message}`);
    });
    const bmp = await createImageBitmap(blob);
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    let inPiece = { dark: 0, total: 0 };
    try {
      const g = c.getContext("2d", { willReadFrequently: true })!;
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      inPiece = darkIn(d, c.width, c.height, TARGET, c.width / 595.28);
    } finally {
      bmp.close();
      c.width = 0;
      c.height = 0;
    }
    assert(inPiece.dark > inPiece.total * 0.01, `the piece's box paints ${inPiece.dark} dark px of ${inPiece.total}: page 3's header was not drawn from the reference page`);
    return `page 1 as a ${W}x${H} picture, page 3 deleted: piece box ${inPiece.dark}/${inPiece.total} dark px — ${ms(t0)}`;
  });
}
