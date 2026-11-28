// E2E blocks for 0.9.6: the page list of the PDF editor's Export dialog.
// DEV-only: imported lazily by autotest-v096.ts, never part of a release
// bundle.
//
// The PDF editor's Export dialog takes ONE typed page list ("1, 3, 5-8") on
// both tabs. What a block asserts is the real thing: the field is on screen
// and hit at its centre, it tidies "3, 1" into "1, 3" when left, and the
// files ON DISK hold exactly the listed pages (the PDF read back page by page,
// the pictures by their own PNG header). The editor is plain_3p.pdf shaped so
// every page has its own size (page 2 turned, page 3 a 400 x 300 pt blank), so
// a wrong page fails the size check.
//
// Nothing under src/pdf is imported statically (lazy chunks); the helpers are
// copies of autotest-v095-pdf-pages.ts's file-local ones.

import { invoke } from "@tauri-apps/api/core";
import { ipc, mediaUrl } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { PdfDoc, PdfEditorCtx } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });

interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  docs: ReadonlyMap<string, PdfDoc>;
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
const text = (sel: string): string => ($(sel)?.textContent ?? "").trim();
const baseName = (p: string): string => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

/** A file's bytes through the asset protocol, never from the HTTP cache. */
async function fileBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(mediaUrl(path), { cache: "no-store" });
  if (!res.ok) throw new Error(`reading ${baseName(path)} back failed: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** A PNG's IHDR size, or null when the bytes are not a PNG. */
function pngSize(b: Uint8Array): { w: number; h: number } | null {
  if (b.length < 24 || PNG_MAGIC.some((m, i) => b[i] !== m)) return null;
  const be = (o: number): number => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;
  return { w: be(16), h: be(20) };
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const haveFixture = await ipc.pathExists(src).catch(() => false);
  const needFixture = (): void => assert(haveFixture, "plain_3p.pdf is missing — run npm run fixtures");

  const stamp = Date.now().toString(36);
  const projectName = `Autotest page list ${stamp}`;
  let edPath = "";
  let outDir = "";
  const written = new Set<string>();
  const lastExportDir0 = settingsStore.get().lastExportDir;

  const scratchDir = async (): Promise<string> => {
    if (outDir) return outDir;
    const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
    assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
    outDir = dir;
    return dir;
  };

  /** Close the dialog (and menus), discard the temp session, park on Home. */
  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      for (const b of Array.from(document.querySelectorAll<HTMLElement>(".modal-backdrop"))) {
        const out = b.querySelector<HTMLElement>("[data-cancel], [data-close-btn], [data-close]");
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor"), 5_000, () => "Home");
    } catch (e) {
      console.error("page list autotest: cleanup did not finish", e);
    }
  };

  /** plain_3p.pdf's pages share one size: page 2 turned 90 degrees, page 3
   *  replaced by a 400 x 300 pt blank, so every page is told apart by size. */
  const shapePages = async (d: PdfEditorDev): Promise<void> => {
    const { rotatePages, deletePages, insertBlankPage } = await import("../pdf/model");
    const s = d.session;
    const ids = s.project.pdf!.pages.map((pg) => pg.id);
    assert(ids.length === 3, `the project has ${ids.length} pages, not 3`);
    s.commit((p) => rotatePages(p, [ids[1]!], 90));
    s.commit((p) => deletePages(p, [ids[2]!]));
    s.commit((p) => insertBlankPage(p, 2, 400, 300));
    const got = s.project.pdf!.pages;
    assert(
      got.length === 3 && got[1]!.rotate === 90 && got[2]!.src === null && got[2]!.w === 400 && got[2]!.h === 300,
      `after rotate/delete/insert the pages are ${JSON.stringify(got.map((pg) => ({ src: pg.src, rotate: pg.rotate, w: pg.w, h: pg.h })))}`,
    );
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
    const d = await until(
      () => {
        const d = pdfEdDev();
        return d && d !== prev && $(".pdfed") && d.session.project.name === projectName ? d : null;
      },
      8_000,
      () => "the PDF editor on plain_3p.pdf",
    );
    await shapePages(d);
    return d;
  };

  /** Page `n`'s (1-based) box in points, unturned, and its whole turn (its
   *  own /Rotate plus the project's), as the export writes it. */
  const sourceBox = async (d: PdfEditorDev, n: number): Promise<{ w: number; h: number; rotate: number }> => {
    const pg = d.session.project.pdf!.pages[n - 1]!;
    if (pg.src === null) return { w: pg.w!, h: pg.h!, rotate: pg.rotate };
    const doc = d.docs.get(pg.src);
    assert(!!doc, `page ${n}'s PDF is not open in the editor`);
    const info = await doc!.pageInfo(pg.page);
    return { w: info.w, h: info.h, rotate: (((info.rotate + pg.rotate) % 360) + 360) % 360 };
  };

  const setInput = (sel: string, value: string, change = false): void => {
    const el = $<HTMLInputElement>(sel);
    assert(!!el, `${sel} is not in the dialog`);
    el!.value = value;
    el!.dispatchEvent(new Event("input", { bubbles: true }));
    if (change) el!.dispatchEvent(new Event("change", { bubbles: true }));
  };

  /** The page field is really on screen and is what a click at its centre hits. */
  const assertFieldShown = (sel: string): HTMLInputElement => {
    const el = $<HTMLInputElement>(sel);
    assert(!!el, `${sel} is not in the dialog`);
    const r = el!.getBoundingClientRect();
    assert(r.width > 20 && r.height > 0, `${sel} is not laid out (${Math.round(r.width)} x ${Math.round(r.height)})`);
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    assert(hit === el, `a click at the centre of ${sel} lands on ${hit ? `${hit.tagName.toLowerCase()}#${hit.id}.${hit.className}` : "nothing"}`);
    return el!;
  };

  const enabledRun = (): Promise<HTMLButtonElement> =>
    until(
      () => {
        const b = $<HTMLButtonElement>("#px-run");
        return b && !b.disabled ? b : null;
      },
      1_000,
      () => `an enabled Export button (note: "${text("#px-note-range")}${text("#px-note-img-range")}${text("#px-note-source")}")`,
    );

  /** Wait for the run's end: the success view, else say what is on screen. */
  const awaitDone = async (): Promise<string> => {
    await until(
      () => !!($(".export-result__icon--ok") || $(".export-result__icon--bad") || $(".export-warn")),
      8_000,
      () => `the export to finish (phase "${text("#px-phase")}")`,
    );
    assert(!$(".export-warn"), `a warning strip instead of an export: "${text(".export-warn__msg")}"`);
    assert(!$(".export-result__icon--bad"), `the export failed: "${text(".export-result__msg")}"`);
    return text(".export-result__title");
  };

  const closeDialog = (): void => {
    $<HTMLElement>("[data-close-btn]")?.click();
    $<HTMLElement>(".modal-backdrop [data-cancel]")?.click();
  };

  await test("pdf-export-dialog-page-list", async () => {
    const t0 = performance.now();
    let readBack: PdfDoc | null = null;
    try {
      needFixture();
      const d = await ensureEditor();
      const dir = await scratchDir();
      const name = `${projectName} list`;
      const out = `${dir}\\${name}.pdf`;
      assert(!(await ipc.pathExists(out)), `${baseName(out)} is already there before the run`);
      written.add(out);

      const { openPdfExportDialog } = await import("../pdf/editor/export-dialog");
      openPdfExportDialog(d.ctx, { tab: "pdf" });
      const custom = await until(() => $<HTMLElement>('[data-range="custom"]'), 1_000, () => 'the "Custom" pages button');
      assert(!$("#px-from") && !$("#px-to"), "the From / To fields are still in the PDF tab");
      custom.click();
      const field = assertFieldShown("#px-pages");
      setInput("#px-pages", "3, 1", true);
      assert(field.value === "1, 3", `leaving the field left "${field.value}", not "1, 3"`);
      setInput("#px-name", name);
      setInput("#px-folder", dir);
      (await enabledRun()).click();
      const title = await awaitDone();
      assert(title === "Exported", `the result says "${title}"`);
      closeDialog();

      assert(await ipc.pathExists(out), `${baseName(out)} was not written`);
      const { countPages, openPdf } = await import("../pdf/view");
      const n = await countPages(out);
      assert(n === 2, `the exported PDF has ${n} pages, not 2 (pages 1 and 3)`);
      readBack = await openPdf(`autotest-list-${stamp}`, out);
      const want1 = await sourceBox(d, 1);
      const p1 = await readBack.pageInfo(0);
      const p2 = await readBack.pageInfo(1);
      assert(
        Math.abs(p1.w - want1.w) < 1 && Math.abs(p1.h - want1.h) < 1 && p1.rotate === want1.rotate,
        `the exported page 1 is ${p1.w} x ${p1.h} pt turned ${p1.rotate}, the document's page 1 is ${want1.w} x ${want1.h} turned ${want1.rotate}`,
      );
      assert(
        Math.abs(p2.w - 400) < 1 && Math.abs(p2.h - 300) < 1,
        `the exported page 2 is ${p2.w} x ${p2.h} pt, page 3 (the 400 x 300 blank) was asked for`,
      );
      return `Custom "3, 1" → field "1, 3" → 2 pages read back (${Math.round(p1.w)}x${Math.round(p1.h)}, ${Math.round(p2.w)}x${Math.round(p2.h)}) — ${ms(t0)}`;
    } finally {
      await readBack?.destroy().catch(() => {});
      closeDialog();
    }
  });

  await test("pdf-pages-images-list", async () => {
    const t0 = performance.now();
    try {
      needFixture();
      const d = await ensureEditor();
      const dir = await scratchDir();
      const { pageImageFileName, pageImageSize } = await import("../pdf/editor/export-dialog");
      const path = (n: number): string => `${dir}\\${pageImageFileName(projectName, n, "png")}`;
      for (const n of [1, 2, 3]) {
        assert(!(await ipc.pathExists(path(n))), `${baseName(path(n))} is already there before the run`);
        written.add(path(n));
      }

      const { openPdfExportDialog } = await import("../pdf/editor/export-dialog");
      openPdfExportDialog(d.ctx, { tab: "image" });
      const custom = await until(() => $<HTMLElement>('[data-pages="custom"]'), 1_000, () => 'the "Custom" pages button');
      assert(!$("#px-img-from") && !$("#px-img-to"), "the From / To fields are still in the Image tab");
      custom.click();
      assertFieldShown("#px-img-pages");
      setInput("#px-img-pages", "1, 3");
      setInput("#px-folder", dir);
      (await enabledRun()).click();
      const title = await awaitDone();
      assert(title === "Exported 2 pages", `the result says "${title}", not "Exported 2 pages"`);
      closeDialog();

      const got: string[] = [];
      for (const n of [1, 3]) {
        const box = await sourceBox(d, n);
        const want = pageImageSize(box.w, box.h, box.rotate, 100);
        assert(await ipc.pathExists(path(n)), `${baseName(path(n))} was not written`);
        const size = pngSize(await fileBytes(path(n)));
        assert(size !== null, `${baseName(path(n))} is not a PNG`);
        assert(
          Math.abs(size!.w - want.w) <= 1 && Math.abs(size!.h - want.h) <= 1,
          `${baseName(path(n))} is ${size!.w}x${size!.h}, page ${n} must be ${want.w}x${want.h}`,
        );
        got.push(`${n}: ${size!.w}x${size!.h}`);
      }
      assert(!(await ipc.pathExists(path(2))), "page 2 was written although the list was 1, 3");
      return `Custom "1, 3" → page 1 and page 3 PNGs (${got.join(", ")}), no page 2 — ${ms(t0)}`;
    } finally {
      closeDialog();
      for (const p of written) await removeTestFile(p).catch(() => {});
      written.clear();
      await backHome();
      if (edPath) await ipc.deleteProject(edPath).catch(() => {});
      edPath = "";
      if (settingsStore.get().lastExportDir !== lastExportDir0) await updateSettings({ lastExportDir: lastExportDir0 }).catch(() => {});
    }
  });
}
