// E2E blocks for 0.9.6: page-chooser (the "Insert pages from PDF" chooser and
// the page rail's chooser mode). DEV-only: imported lazily by autotest-v096.ts.
//
// The chooser is opened DIRECTLY on plain_3p.pdf from Home (no editor, no
// project): what is checked is what the page shows. The thumbnails lie in a
// grid (side by side, not a column), pdf.js really painted them (ink on the
// canvas), a real pointer press on a page takes it out (the count says so and
// the page fades), and Escape closes it with null, its canvases freed.
// Nothing under src/pdf is imported statically (lazy chunks); the document is
// destroyed and the app is on Home at the end.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import type { PdfDoc } from "../pdf/types";
import type { Wave1Ctx } from "./autotest-wave1";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await sleep(20);
  }
}
const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string): E[] => Array.from(document.querySelectorAll<E>(sel));
const text = (sel: string): string => ($(sel)?.textContent ?? "").trim();
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

/** Pixels of a canvas that are not paper (any channel under 230), read
 *  through a small scratch copy. */
function inkPixels(src: HTMLCanvasElement): number {
  if (src.width === 0 || src.height === 0) return 0;
  const k = Math.min(1, 256 / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k));
  const h = Math.max(1, Math.round(src.height * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return 0;
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (Math.min(d[i]!, d[i + 1]!, d[i + 2]!) < 230) n++;
  c.width = 0;
  return n;
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;

  await test("pdf-page-chooser", async () => {
    const t0 = performance.now();
    let doc: PdfDoc | null = null;
    let closer: (() => void) | null = null;
    try {
      assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$(".modal-backdrop"), 5_000, () => "Home with no dialog open");

      // the view index brings the rail's stylesheet (view.css) with it
      const { openPdf } = await import("../pdf/view");
      const { askPdfPages } = await import("../pdf/editor/page-picker");
      doc = await openPdf(`autotest-pick-${Date.now().toString(36)}`, src);
      assert(doc.numPages === 3, `plain_3p.pdf opened with ${doc.numPages} pages, not 3`);
      const answer = askPdfPages(
        {
          registerOverlay(close) {
            closer = close;
            return () => {
              closer = null;
            };
          },
        },
        [{ name: "plain_3p.pdf", doc }],
        10_000,
      );

      // on top: the hit at the dialog's centre is inside it
      const modal = await until(() => $(".pdfed-pick"), 2_000, () => "the chooser dialog");
      const mr = modal.getBoundingClientRect();
      const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
      assert(!!hit && modal.contains(hit), `the chooser is not on top: the hit at its centre is ${hit?.className ?? "nothing"}`);
      assert(text("#pdfed-pick-count") === "All 3 pages", `the count reads "${text("#pdfed-pick-count")}", not "All 3 pages"`);
      assert(text("#pdfed-pick-insert") === "Insert 3 pages", `Insert reads "${text("#pdfed-pick-insert")}"`);
      assert(document.activeElement === $("#pdfed-pick-insert"), "focus is not on Insert");

      // real pdf.js paint, every page
      const canvases = await until(
        () => {
          const cs = $$<HTMLCanvasElement>(".pdfed-pick .pdfv-thumb__canvas");
          return cs.length === 3 && cs.every((c) => c.width > 0 && c.height > 0) ? cs : null;
        },
        5_000,
        () => `3 painted thumbnails (have ${$$(".pdfed-pick .pdfv-thumb__canvas").length})`,
      );
      const ink = inkPixels(canvases[0]!);
      assert(ink > 20, `the first thumbnail is blank paper (${ink} ink pixels): pdf.js drew nothing`);

      // a grid, not a column: the first two pages side by side
      const thumbs = $$(".pdfed-pick .pdfv-thumb");
      assert(thumbs.length === 3, `${thumbs.length} thumbnails, not 3`);
      const r0 = thumbs[0]!.getBoundingClientRect();
      const r1 = thumbs[1]!.getBoundingClientRect();
      assert(r0.height > 0 && r1.height > 0, "the thumbnails have no height");
      assert(Math.abs(r0.top - r1.top) <= 1 && r1.left >= r0.right - 1, `thumbnails 1 and 2 are not side by side: ${JSON.stringify([r0, r1].map((r) => [Math.round(r.left), Math.round(r.top)]))}`);
      const img1 = thumbs[1]!.querySelector<HTMLElement>(".pdfv-thumb__img")!;
      const before = Number(getComputedStyle(img1).opacity);
      assert(before > 0.95, `a chosen page is faded (opacity ${before})`);

      // a real press on page 2 takes it out
      const ir = img1.getBoundingClientRect();
      const x = ir.left + ir.width / 2;
      const y = ir.top + ir.height / 2;
      const at = document.elementFromPoint(x, y);
      assert(!!at && thumbs[1]!.contains(at), `the hit at page 2's centre is ${at?.className ?? "nothing"}, not page 2`);
      const init: PointerEventInit = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: x, clientY: y };
      at!.dispatchEvent(new PointerEvent("pointerdown", init));
      at!.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
      await until(() => text("#pdfed-pick-count") === "2 of 3 pages: 1, 3", 1_000, () => `the count to read "2 of 3 pages: 1, 3" (reads "${text("#pdfed-pick-count")}")`);
      assert(text("#pdfed-pick-insert") === "Insert 2 pages", `Insert reads "${text("#pdfed-pick-insert")}" after the press`);
      const after = Number(getComputedStyle(img1).opacity);
      assert(Math.abs(after - 0.4) < 0.02, `the page taken out is not faded to 0.4 (opacity ${after})`);
      assert(!thumbs[1]!.classList.contains("pdfv-thumb--selected") && thumbs[0]!.classList.contains("pdfv-thumb--selected"), "the chosen look is on the wrong pages");

      // Escape: nothing chosen, the dialog gone, its canvases freed
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const got = await Promise.race([answer, sleep(1_000).then(() => "timeout" as const)]);
      assert(got === null, `Escape answered ${JSON.stringify(got)}, not null`);
      assert(!$(".pdfed-pick") && !$(".modal-backdrop"), "the chooser is still in the page after Escape");
      assert(canvases.every((c) => c.width === 0 && c.height === 0), "the chooser's thumbnails were not freed");
      assert(closer === null, "the chooser did not let go of its overlay entry");
      return `grid ${Math.round(r0.left)}|${Math.round(r1.left)} at top ${Math.round(r0.top)}, ${ink} ink px, press → "2 of 3 pages: 1, 3" (opacity ${after}), Escape → null — ${ms(t0)}`;
    } finally {
      try {
        (closer as (() => void) | null)?.();
        for (const b of $$(".modal-backdrop")) if (b.querySelector(".pdfed-pick")) b.remove();
        if (doc) await doc.destroy();
        navigate({ view: "home" });
        await until(() => $(".home") && !$(".editor"), 5_000, () => "Home");
      } catch (e) {
        console.error("page chooser autotest: cleanup did not finish", e);
      }
    }
  });
}
