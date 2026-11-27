// E2E blocks for 0.9.6: panel-handles-pdf. DEV-only: imported lazily by
// autotest-v096.ts.
//
// The PDF editor's two side-panel handles, read off the screen: they left the
// tool row, the zero-width slots move nothing, each handle is a 12 x 48 box on
// its panel's inner edge at mid-height that a pointer actually reaches
// (elementFromPoint), the right one stays left of the page strip's always
// reserved scrollbar (open and closed), and a closed panel's handle waits at
// the window edge. Opens its own temporary project on plain_3p.pdf, reopens
// both panels and goes back Home (discarding the project) in `finally`.
//
// Nothing under src/pdf is imported statically (the PDF editor and pdf.js are
// lazy chunks); type-only imports are erased.

import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

interface PdfEditorDev {
  session: ProjectSession;
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const pageRaf = window.requestAnimationFrame.bind(window);
const frames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => pageRaf(() => r()));
};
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
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const f1 = (n: number): string => n.toFixed(1);

/** Laid out AND painted: a box, no display:none ancestor, not visibility:hidden. */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}
const centre = (r: DOMRect): { x: number; y: number } => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const stamp = Date.now().toString(36);
  const projectName = `Autotest panel handles ${stamp}`;
  let edPath = "";

  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor"), 5_000, () => "Home");
    } catch (e) {
      console.error("pdf panel handles autotest: cleanup did not finish", e);
    }
    // a project saved but never opened (a failure before navigate) is not a
    // session, so the discard above cannot have taken it
    if (edPath) {
      try {
        if (await ipc.pathExists(edPath)) await invoke<void>("debug_remove_test_file", { path: edPath });
      } catch (e) {
        console.error("pdf panel handles autotest: the temporary project could not be removed", e);
      }
    }
  };

  const openEditor = async (): Promise<PdfEditorDev> => {
    await backHome();
    assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
    const stat = await ipc.fileStat(src);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const pages = await countPages(src);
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

  await test("v096-pdf-panel-handles", async () => {
    const t0 = performance.now();
    try {
      await openEditor();
      const body = await until(() => $(".pdfed .editor__body"), 2_000, () => "the editor body");
      const pages = $("#pdfed-pages")!;
      const insp = $("#pdfed-inspector")!;
      const stage = $("#pdfed-stage")!;
      const railBtn = $<HTMLButtonElement>("#pdfed-rail-toggle");
      const inspBtn = $<HTMLButtonElement>("#pdfed-insp-toggle");
      assert(!!railBtn && !!inspBtn, `the handles are missing (pages ${describeEl(railBtn)}, properties ${describeEl(inspBtn)})`);
      // an earlier failure in this run may have left a panel shut
      if (!rendered(insp)) inspBtn!.click();
      if (!rendered(pages)) railBtn!.click();
      const strip = await until(() => $<HTMLElement>("#pdfed-stage .pdfv"), 4_000, () => "the page strip");
      await frames(3);
      assert(rendered(insp) && rendered(pages), `the panels do not start open (properties ${insp.getClientRects().length} rects, pages ${pages.getClientRects().length} rects)`);

      // 1. Out of the tool row.
      const row = $(".pdfed-toolrow");
      assert(!!row, "the tool row is missing");
      assert(!row!.querySelector("#pdfed-rail-toggle") && !row!.querySelector("#pdfed-insp-toggle"), "a panel handle is still inside the tool row");

      // 2. The slots take nothing: the three columns fill the body exactly.
      const bodyR = body.getBoundingClientRect();
      const pagesR0 = pages.getBoundingClientRect();
      const inspPanelR0 = insp.getBoundingClientRect();
      const stageR0 = stage.getBoundingClientRect();
      const sum = pagesR0.width + stageR0.width + inspPanelR0.width;
      assert(Math.abs(sum - bodyR.width) <= 1, `pages ${f1(pagesR0.width)} + stage ${f1(stageR0.width)} + properties ${f1(inspPanelR0.width)} = ${f1(sum)} px, the body is ${f1(bodyR.width)} px`);
      for (const slot of Array.from(body.querySelectorAll<HTMLElement>(":scope > .panel-edge"))) {
        assert(slot.getBoundingClientRect().width === 0, `a handle slot is ${slot.getBoundingClientRect().width} px wide`);
      }

      const handleAt = (b: HTMLButtonElement, what: string): DOMRect => {
        const r = b.getBoundingClientRect();
        assert(Math.abs(r.width - 12) <= 0.5 && Math.abs(r.height - 48) <= 0.5, `the ${what} handle is ${f1(r.width)} x ${f1(r.height)}, not 12 x 48`);
        const c = centre(r);
        const hit = document.elementFromPoint(c.x, c.y);
        assert(hit === b, `at the ${what} handle's centre (${f1(c.x)}, ${f1(c.y)}) the pointer reaches ${describeEl(hit)}`);
        return r;
      };
      const midY = bodyR.top + bodyR.height / 2;

      // 3. Left handle: on the rail's inner edge, at mid-height, reachable.
      const railR0 = handleAt(railBtn!, "pages");
      assert(Math.abs(railR0.left - pagesR0.right) <= 0.5, `the pages handle starts at x ${f1(railR0.left)}, the rail ends at ${f1(pagesR0.right)}`);
      assert(Math.abs(centre(railR0).y - midY) <= 1, `the pages handle's centre is at y ${f1(centre(railR0).y)}, the body's middle is ${f1(midY)}`);

      // 4. Right handle: left of the strip's scrollbar, which a pointer still reaches.
      const sbw = strip.offsetWidth - strip.clientWidth;
      assert(sbw > 0, `the page strip reserves no scrollbar (offsetWidth ${strip.offsetWidth}, clientWidth ${strip.clientWidth})`);
      const clearOfScrollbar = (what: string): DOMRect => {
        const r = handleAt(inspBtn!, what);
        const stripR = strip.getBoundingClientRect();
        assert(r.right <= stripR.right - sbw + 0.5, `the ${what} handle ends at x ${f1(r.right)}, the strip's ${sbw} px scrollbar starts at ${f1(stripR.right - sbw)}`);
        const y = centre(r).y;
        const hit = document.elementFromPoint(stripR.right - 4, y);
        assert(hit === strip, `on the strip's scrollbar beside the ${what} handle (x ${f1(stripR.right - 4)}, y ${f1(y)}) the pointer reaches ${describeEl(hit)}, not the strip`);
        assert(Math.abs(y - midY) <= 1, `the ${what} handle's centre is at y ${f1(y)}, the body's middle is ${f1(midY)}`);
        return r;
      };
      const inspR0 = clearOfScrollbar("properties");
      assert(Math.abs(inspR0.right - (inspPanelR0.left - sbw)) <= 1, `the properties handle ends at x ${f1(inspR0.right)}, ${sbw} px left of the inspector at ${f1(inspPanelR0.left)} was expected`);

      // 5. Properties closed: the handle waits at the window edge, still clear of the scrollbar.
      inspBtn!.click();
      await frames(3);
      assert(insp.getClientRects().length === 0, `after its handle the inspector still has ${insp.getClientRects().length} client rects`);
      assert(rendered(inspBtn), "the properties handle is gone with its panel");
      const inspR1 = clearOfScrollbar("closed properties");
      const edgeR = body.getBoundingClientRect().right;
      assert(Math.abs(inspR1.right - (edgeR - sbw)) <= 1, `the closed properties handle ends at x ${f1(inspR1.right)}, the window edge less the scrollbar is ${f1(edgeR - sbw)} (window ${window.innerWidth})`);
      assert(inspBtn!.getAttribute("aria-label") === "Show properties", `the closed properties handle reads "${inspBtn!.getAttribute("aria-label")}"`);
      inspBtn!.click();
      await frames(3);
      assert(rendered(insp), "the inspector did not come back from its handle");
      const inspR2 = inspBtn!.getBoundingClientRect();
      assert(Math.abs(inspR2.left - inspR0.left) <= 1 && Math.abs(inspR2.top - inspR0.top) <= 1, `the reopened properties handle is at (${f1(inspR2.left)}, ${f1(inspR2.top)}), was (${f1(inspR0.left)}, ${f1(inspR0.top)})`);

      // 6. Pages closed: the handle sits at the window's left edge.
      railBtn!.click();
      await frames(3);
      assert(pages.getClientRects().length === 0, `after its handle the rail still has ${pages.getClientRects().length} client rects`);
      const railR1 = handleAt(railBtn!, "closed pages");
      assert(Math.abs(railR1.left - bodyR.left) <= 0.5, `the closed pages handle starts at x ${f1(railR1.left)}, the window edge is ${f1(bodyR.left)}`);
      assert(railBtn!.getAttribute("aria-label") === "Show pages", `the closed pages handle reads "${railBtn!.getAttribute("aria-label")}"`);
      railBtn!.click();
      await frames(3);
      assert(rendered(pages), "the rail did not come back from its handle");
      const railR2 = railBtn!.getBoundingClientRect();
      assert(Math.abs(railR2.left - railR0.left) <= 1 && Math.abs(railR2.top - railR0.top) <= 1, `the reopened pages handle is at (${f1(railR2.left)}, ${f1(railR2.top)}), was (${f1(railR0.left)}, ${f1(railR0.top)})`);

      return `columns ${f1(sum)} = body ${f1(bodyR.width)} px; pages handle at x ${f1(railR0.left)} (closed ${f1(railR1.left)}); properties handle ends ${f1(inspR0.right)}, ${sbw} px clear of the scrollbar (closed ${f1(inspR1.right)}); both hit at their centres — ${ms(t0)}`;
    } finally {
      // the panels' state outlives this editor: leave both open for later blocks
      if ($(".pdfed")) {
        if (!rendered($("#pdfed-inspector"))) $<HTMLButtonElement>("#pdfed-insp-toggle")?.click();
        if (!rendered($("#pdfed-pages"))) $<HTMLButtonElement>("#pdfed-rail-toggle")?.click();
      }
      await backHome();
    }
  });
}
