// E2E blocks for 0.9.6: page-insert (the page menu hands the export dialog
// every selected page; "Insert pages from PDF" asks which pages come in).
// DEV-only: imported lazily by autotest-v096.ts, never part of a release
// bundle.
//
// What a block asserts is what the page shows and what the project holds:
// the dialog opened from the menu shows Custom with the selected pages and
// its field is really on screen; the chooser is on top, its thumbnails lie in
// a grid and were painted by pdf.js, a real pointer press takes a page out,
// Insert adds exactly the chosen pages (one undo step), Escape changes
// nothing. One editor mount on plain_3p.pdf, a temporary project discarded at
// the end, the app back on Home. Nothing under src/pdf is imported statically
// (lazy chunks); the helpers are copies of the 0.9.5 blocks' file-local ones.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { PageOps } from "../pdf/editor/pages";
import type { PdfDoc, PdfEditorCtx } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  docs: ReadonlyMap<string, PdfDoc>;
  panel: { ops: PageOps };
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await pause(20);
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

/** A real primary-button press and release at the centre of `target`. */
function press(target: HTMLElement): Element | null {
  const r = target.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const at = document.elementFromPoint(x, y);
  if (!at) return null;
  const init: PointerEventInit = { bubbles: true, cancelable: true, button: 0, buttons: 1, pointerId: 1, isPrimary: true, pointerType: "mouse", clientX: x, clientY: y };
  at.dispatchEvent(new PointerEvent("pointerdown", init));
  at.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
  return at;
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const haveFixture = await ipc.pathExists(src).catch(() => false);
  const needFixture = (): void => assert(haveFixture, "plain_3p.pdf is missing — run npm run fixtures");

  const stamp = Date.now().toString(36);
  const projectName = `Autotest page insert ${stamp}`;
  let edPath = "";

  /** Close dialogs (and menus), discard the temp session, park on Home. */
  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>("[data-cancel], [data-close-btn], [data-close]");
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor"), 5_000, () => "Home");
    } catch (e) {
      console.error("page insert autotest: cleanup did not finish", e);
    }
  };

  const ensureEditor = async (): Promise<PdfEditorDev> => {
    const up = pdfEdDev();
    if (up && $(".pdfed") && currentSession.get() === up.session && up.session.project.name === projectName) return up;
    await backHome();
    const stat = await ipc.fileStat(src);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const pages = await countPages(src);
    assert(pages === 3, `plain_3p.pdf has ${pages} pages, not 3`);
    const project = createPdfProject(projectName, { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages });
    edPath = await ipc.tempProjectPath(projectName);
    await ipc.saveProject(edPath, project);
    const prev = pdfEdDev();
    navigate({ view: "editor", projectPath: edPath, temp: true });
    return until(
      () => {
        const d = pdfEdDev();
        return d && d !== prev && $(".pdfed") && d.session.project.name === projectName ? d : null;
      },
      8_000,
      () => "the PDF editor on plain_3p.pdf",
    );
  };

  /** The element is laid out and is what a click at its centre hits. */
  const assertShown = (sel: string): HTMLElement => {
    const el = $(sel);
    assert(!!el, `${sel} is not in the page`);
    const r = el!.getBoundingClientRect();
    assert(r.width > 20 && r.height > 0, `${sel} is not laid out (${Math.round(r.width)} x ${Math.round(r.height)})`);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    assert(hit === el, `a click at the centre of ${sel} lands on ${hit ? `${hit.tagName.toLowerCase()}#${hit.id}.${hit.className}` : "nothing"}`);
    return el!;
  };

  const closeDialogs = (): void => {
    for (const b of $$(".modal-backdrop")) {
      const out = b.querySelector<HTMLElement>("[data-close-btn], [data-cancel], [data-close]");
      if (out) out.click();
    }
  };

  await test("pdf-extract-preselect", async () => {
    const t0 = performance.now();
    try {
      needFixture();
      const d = await ensureEditor();
      d.ctx.pageSelection.set([0, 2]);
      const items = d.panel.ops.menuItems([]);
      const extract = items.find((i) => i.label === "Extract pages");
      assert(!!extract, "the page menu has no Extract pages");
      const images = items.find((i) => i.label === "Export pages as images");
      assert(!!images, `with two pages selected the image entry reads ${JSON.stringify(items.map((i) => i.label))}`);

      extract!.onSelect();
      const custom = await until(() => $<HTMLElement>('[data-range="custom"]'), 1_000, () => 'the "Custom" pages button');
      assert(custom.classList.contains("btn--on"), "Extract pages did not open the PDF tab on Custom");
      const field = assertShown("#px-pages") as HTMLInputElement;
      assert(field.value === "1, 3", `the page field holds "${field.value}", not "1, 3"`);
      closeDialogs();
      await until(() => !$(".modal-backdrop"), 1_000, () => "the export dialog to close");

      images!.onSelect();
      const imgCustom = await until(() => $<HTMLElement>('[data-pages="custom"]'), 1_000, () => 'the Image tab\'s "Custom" button');
      assert(imgCustom.classList.contains("btn--on"), "Export pages as images did not open the Image tab on Custom");
      const imgField = assertShown("#px-img-pages") as HTMLInputElement;
      assert(imgField.value === "1, 3", `the Image tab's page field holds "${imgField.value}", not "1, 3"`);
      return `selection [0, 2] → Extract pages: Custom "1, 3"; Export pages as images: Custom "1, 3" — ${ms(t0)}`;
    } finally {
      closeDialogs();
      d0Clear();
    }
  });

  /** the rail selection back to nothing (the next block starts clean) */
  function d0Clear(): void {
    pdfEdDev()?.ctx.pageSelection.set([]);
  }

  await test("pdf-insert-chooser", async () => {
    const t0 = performance.now();
    let pending: Promise<void> | null = null;
    try {
      needFixture();
      const d = await ensureEditor();
      const s = d.session;
      const pages0 = s.project.pdf!.pages.map((pg) => pg.id);
      const sources0 = s.project.pdf!.sources.map((x) => x.id);
      const docs0 = d.docs.size;
      assert(pages0.length === 3 && sources0.length === 1, `the project starts with ${pages0.length} pages and ${sources0.length} sources`);

      pending = d.panel.ops.insertFromPdf(0, { paths: [src] });
      // on top: the hit at the dialog's centre is inside it
      const modal = await until(() => $(".pdfed-pick"), 3_000, () => "the chooser dialog");
      const mr = modal.getBoundingClientRect();
      const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
      assert(!!hit && modal.contains(hit), `the chooser is not on top: the hit at its centre is ${hit?.className ?? "nothing"}`);
      assert(text("#pdfed-pick-count") === "All 3 pages", `the count reads "${text("#pdfed-pick-count")}"`);

      // real pdf.js paint, every page, in a grid
      const canvases = await until(
        () => {
          const cs = $$<HTMLCanvasElement>(".pdfed-pick .pdfv-thumb__canvas");
          return cs.length === 3 && cs.every((c) => c.width > 0 && c.height > 0) ? cs : null;
        },
        5_000,
        () => `3 painted thumbnails (have ${$$(".pdfed-pick .pdfv-thumb__canvas").length})`,
      );
      const ink = inkPixels(canvases[0]!);
      assert(ink > 20, `the first thumbnail is blank paper (${ink} ink pixels)`);
      const thumbs = $$(".pdfed-pick .pdfv-thumb");
      const r0 = thumbs[0]!.getBoundingClientRect();
      const r1 = thumbs[1]!.getBoundingClientRect();
      assert(Math.abs(r0.top - r1.top) <= 1 && r1.left >= r0.right - 1, "thumbnails 1 and 2 are not side by side");

      // a real press on page 2 takes it out
      const img1 = thumbs[1]!.querySelector<HTMLElement>(".pdfv-thumb__img")!;
      const at = press(img1);
      assert(!!at && thumbs[1]!.contains(at), `the hit at page 2's centre is ${at?.className ?? "nothing"}, not page 2`);
      await until(() => text("#pdfed-pick-count") === "2 of 3 pages: 1, 3", 1_000, () => `"2 of 3 pages: 1, 3" (reads "${text("#pdfed-pick-count")}")`);
      const faded = Number(getComputedStyle(img1).opacity);
      assert(Math.abs(faded - 0.4) < 0.02, `the page taken out is not faded to 0.4 (opacity ${faded})`);

      const insert = await until(() => {
        const b = $<HTMLButtonElement>("#pdfed-pick-insert");
        return b && !b.disabled ? b : null;
      }, 1_000, () => "an enabled Insert");
      assert(insert.textContent?.trim() === "Insert 2 pages", `Insert reads "${insert.textContent}"`);
      insert.click();
      await pending;
      pending = null;
      assert(!$(".pdfed-pick"), "the chooser is still in the page after Insert");

      const got = s.project.pdf!.pages;
      assert(got.length === 5, `the project has ${got.length} pages after the insert, not 5`);
      assert(got[0]!.id === pages0[0] && got[3]!.id === pages0[1] && got[4]!.id === pages0[2], "the old pages moved");
      assert(
        got[1]!.src === sources0[0] && got[1]!.page === 0 && got[2]!.src === sources0[0] && got[2]!.page === 2,
        `slots 1-2 are ${JSON.stringify(got.slice(1, 3).map((pg) => [pg.src, pg.page]))}, not pages 0 and 2 of the project's own file`,
      );
      // the project's own file is reused: no new source, the chooser's copy dropped
      assert(s.project.pdf!.sources.length === 1, `${s.project.pdf!.sources.length} sources after the insert, not 1`);
      assert(d.docs.size === docs0, `${d.docs.size} open documents after the insert, ${docs0} before`);
      await until(() => $$(".pdfed-rail .pdfv-thumb").length === 5, 2_000, () => `5 pages in the rail (have ${$$(".pdfed-rail .pdfv-thumb").length})`);

      // one undo step for the whole insert
      s.undo();
      assert(s.project.pdf!.pages.length === 3, `one undo left ${s.project.pdf!.pages.length} pages, not 3`);
      await until(() => $$(".pdfed-rail .pdfv-thumb").length === 3, 2_000, () => "3 pages in the rail after the undo");

      // Escape changes nothing
      const before = s.project;
      pending = d.panel.ops.insertFromPdf(0, { paths: [src] });
      await until(() => $(".pdfed-pick"), 3_000, () => "the chooser dialog, second time");
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const ended = await Promise.race([pending.then(() => true), pause(2_000).then(() => false)]);
      assert(ended, "the insert did not end after Escape");
      pending = null;
      assert(!$(".pdfed-pick") && !$(".modal-backdrop"), "the chooser is still in the page after Escape");
      assert(s.project === before, "Escape changed the project");
      assert(d.docs.size === docs0, `${d.docs.size} open documents after Escape, ${docs0} before`);
      return `chooser on top, ${ink} ink px, grid, press → "2 of 3 pages: 1, 3" (opacity ${faded}), Insert → 5 pages [0, 2] from the same source, undo → 3; Escape → unchanged — ${ms(t0)}`;
    } finally {
      try {
        for (const b of $$(".modal-backdrop")) if (b.querySelector(".pdfed-pick")) b.querySelector<HTMLElement>(".modal__footer .btn:not(.btn--primary)")?.click();
        if (pending) await Promise.race([pending, pause(1_000)]).catch(() => {});
      } catch (e) {
        console.error("page insert autotest: closing the chooser failed", e);
      }
      await backHome();
      if (edPath) await ipc.deleteProject(edPath).catch(() => {});
      edPath = "";
    }
  });
}
