// E2E blocks for 0.9.6: page-export-path. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (the export
// and pdf.js are lazy chunks, reached with `await import(...)` in the block).
//
// One block, no editor mount and no project on disk:
//   pdf-export-pages-in-document-order — a PDF project of plain_3p.pdf whose page 2 is a
//   400 x 300 pt blank, exported through the app's own `exportPdf` with
//   `pages: [3, 1]` into the autotest scratch folder; the FILE read back with
//   pdf.js holds exactly two pages, page 1 first and page 3 second (document
//   order, whatever order was asked), both of the source's size (the blank in
//   between was left out), and page 3's text is what pdf.js paints there.

import { invoke } from "@tauri-apps/api/core";
import { errorDetail, ipc } from "../core/ipc";
import type { ProjectFile } from "../core/types";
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

/** The slice of pdf.js the block reads. */
interface PageLite {
  view: number[];
  getTextContent(): Promise<{ items: { str?: string }[] }>;
  getViewport(o: { scale: number }): { width: number; height: number };
  render(o: Record<string, unknown>): { promise: Promise<void> };
  cleanup(): void;
}
interface ProxyLite {
  numPages: number;
  getPage(n: number): Promise<PageLite>;
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const SRC = `${fixturesDir}\\pdf\\plain_3p.pdf`;

  await test("pdf-export-pages-in-document-order", async () => {
    const t0 = performance.now();
    let out = "";
    let written = "";
    let opened: { destroy(): Promise<void> } | null = null;
    try {
      assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
      const stat = await ipc.fileStat(SRC);
      assert(stat !== null, "plain_3p.pdf could not be stat'ed");
      const { countPages } = await import("../pdf/view/loader");
      const { createPdfProject } = await import("../core/pdf-project");
      const base = createPdfProject("Autotest page list", { path: SRC, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(SRC) });
      const srcPages = base.pdf!.pages;
      assert(srcPages.length === 3, `plain_3p.pdf has ${srcPages.length} pages, not 3`);
      // page 2 becomes a blank of its own size: picking 3 and 1 must skip it
      const project: ProjectFile = {
        ...base,
        pdf: { ...base.pdf!, pages: [srcPages[0]!, { id: "autotest-blank", src: null, page: 0, rotate: 0, w: 400, h: 300 }, srcPages[2]!] },
      };

      const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
      assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
      out = `${dir}\\autotest-page-list-${Date.now().toString(36)}.pdf`;
      const { exportPdf } = await import("../pdf/export/export");
      const res = await within(exportPdf(project, { flattenMarks: false, flattenForms: false, pages: [3, 1] }, out), 8_000, "the export").catch((e: unknown) => {
        throw new Error(`export failed: ${errorDetail(e).message}`);
      });
      written = res.path;
      assert(res.pages === 2, `exportPdf reports ${res.pages} pages, not 2`);
      assert(await ipc.pathExists(res.path), `nothing was written at ${res.path}`);

      // The file itself, through the app's pdf.js
      const { openPdf } = await import("../pdf/view");
      const doc = await within(openPdf("autotest-page-list", res.path), 5_000, "pdf.js to open the export");
      opened = doc;
      const proxy = doc.doc as ProxyLite;
      assert(proxy.numPages === 2, `the exported file has ${proxy.numPages} pages, not 2`);
      const seen: string[] = [];
      for (const [n, want] of [
        [1, "Page 1 of 3"],
        [2, "Page 3 of 3"],
      ] as const) {
        const page = await proxy.getPage(n);
        try {
          const text = (await page.getTextContent()).items.map((i) => i.str ?? "").join(" ");
          assert(text.includes(want), `page ${n} of the export reads "${text.slice(0, 60)}", not "${want}"`);
          const [, , w, h] = page.view;
          assert(!(Math.abs(w! - 400) < 0.5 && Math.abs(h! - 300) < 0.5), `page ${n} of the export is the 400 x 300 blank`);
          seen.push(`${n}: "${want}" ${Math.round(w!)}x${Math.round(h!)}`);
        } finally {
          page.cleanup();
        }
      }

      // pdf.js PAINTS page 2 (the source's page 3): some ink on white
      const page = await proxy.getPage(2);
      let ink = 0;
      try {
        const vp = page.getViewport({ scale: 1 });
        const c = document.createElement("canvas");
        c.width = Math.ceil(vp.width);
        c.height = Math.ceil(vp.height);
        try {
          await page.render({ canvas: c, viewport: vp, background: "#ffffff" }).promise;
          const d = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, c.width, c.height).data;
          for (let i = 0; i < d.length; i += 4) if (d[i]! + d[i + 1]! + d[i + 2]! < 384) ink++;
        } finally {
          c.width = 0;
          c.height = 0;
        }
      } finally {
        page.cleanup();
      }
      assert(ink > 50, `page 2 of the export paints ${ink} dark pixels: nothing of the source's page 3 was drawn`);
      return `pages [3, 1] → ${res.bytes} bytes, 2 pages in document order (${seen.join("; ")}), page 2 paints ${ink} dark px — ${ms(t0)}`;
    } finally {
      if (opened) await opened.destroy().catch(() => {});
      if (out) await removeTestFile(out).catch(() => {});
      if (written && written !== out) await removeTestFile(written).catch(() => {});
    }
  });
}
