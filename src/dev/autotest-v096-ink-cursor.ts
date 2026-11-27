// E2E blocks for 0.9.6: ink-cursor. DEV-only: imported lazily by
// autotest-v096.ts.
//
// The brush-size circle in BOTH editors, read off the screen: with the Pen
// hovered at two zooms its client box is the size on the picture (image) or
// page (PDF) at that zoom, centred on the pointer; it follows a zoom made with
// the pointer resting; under 6 CSS px only the centre dot is painted (the
// ring's border is transparent); Select takes it away. Each editor works on
// its own temporary project and the block ends on Home with it deleted.
//
// Nothing under src/image or src/pdf is imported statically (the editors and
// pdf.js are lazy chunks); type-only imports are erased. The expected
// diameters are worked out here from the definition (size x zoom, the image
// zoom being device px per canvas px), not from the module under test.

import { invoke } from "@tauri-apps/api/core";
import { createBlankImageProject } from "../core/image-project";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { ViewController } from "../image/context";
import type { ToolState } from "../image/tool-state";
import type { PdfEditorCtx, PdfToolState, PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  tools: Store<ToolState>;
  view: ViewController;
}
/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
}
const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;
const pdfDev = (): PdfDev | undefined => (window as unknown as { __tarotingPdfDev?: PdfDev }).__tarotingPdfDev;

/** The PDF view's 100 %: CSS px per point. */
const PDF_100 = 96 / 72;
/** Below this many CSS px the circle shows its dot alone (sizes.ts CURSOR_TINY_CSS). */
const TINY_CSS = 6;
/** The box a tiny circle is laid out in (ink-cursor.ts). */
const TINY_BOX = 9;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The page's own rAF, taken before any block wraps it. */
const pageRaf = window.requestAnimationFrame.bind(window);
const frames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => pageRaf(() => r()));
};
/** Poll every 20 ms; `what` is evaluated only on timeout. */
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
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}
function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
}

/** A mouse hovering (no button) at a client point, dispatched where a real
 *  pointer would land: the element hit there, bubbling up. */
function hover(x: number, y: number): Element | null {
  const target = document.elementFromPoint(x, y);
  target?.dispatchEvent(
    new PointerEvent("pointermove", {
      clientX: x,
      clientY: y,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      buttons: 0,
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
  return target;
}

/** The expected box: `d` CSS px, or the tiny dot's box below the threshold. */
const boxOf = (d: number): number => (d < TINY_CSS ? TINY_BOX : d);

/** `cur` laid out at diameter `d` around (x, y), ±1 px; else why not. */
function circleCheck(cur: HTMLElement | null, d: number, x: number, y: number): true | string {
  const el: HTMLElement | null = cur;
  if (!rendered(cur)) return `the circle is not rendered (${el ? `${describeEl(el)}, hidden ${el.hidden}` : "no element"})`;
  const r = cur.getBoundingClientRect();
  const want = boxOf(d);
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  if (Math.abs(r.width - want) > 1 || Math.abs(r.height - want) > 1) return `the circle is ${f1(r.width)} x ${f1(r.height)} px, ${f1(want)} expected (diameter ${f1(d)})`;
  if (Math.abs(cx - x) > 1 || Math.abs(cy - y) > 1) return `the circle is centred at (${f1(cx)}, ${f1(cy)}), the pointer at (${f1(x)}, ${f1(y)})`;
  return true;
}

/** Wait (layout may land a frame later) until the circle is right, then
 *  return its width; the last reason it was not, on timeout. */
async function circleBecomes(cur: () => HTMLElement | null, d: number, x: number, y: number, what: string): Promise<number> {
  let why = "";
  await until(
    () => {
      const c = circleCheck(cur(), d, x, y);
      if (c === true) return true;
      why = c;
      return false;
    },
    1_500,
    () => `${what}: ${why}`,
  );
  return cur()!.getBoundingClientRect().width;
}

/** Only the centre dot is painted: the ring's border and hairlines are gone,
 *  the dot is there. */
function dotOnly(cur: HTMLElement, what: string, assert: Wave1Ctx["assert"]): void {
  assert(cur.classList.contains("ink-cursor--tiny"), `${what}: the tiny circle has no ink-cursor--tiny class (${describeEl(cur)})`);
  const cs = getComputedStyle(cur);
  assert(cs.borderTopColor === "rgba(0, 0, 0, 0)" && cs.boxShadow === "none", `${what}: the tiny circle still paints its ring (border ${cs.borderTopColor}, shadow ${cs.boxShadow})`);
  const dot = getComputedStyle(cur, "::after");
  assert(dot.width === "3px" && dot.backgroundColor !== "rgba(0, 0, 0, 0)", `${what}: the centre dot is ${dot.width} wide, colour ${dot.backgroundColor}`);
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;

  /** Close menus and dialogs, discard the temp session, park on Home, delete
   *  `paths`. Never throws: a cleanup failure must not mask the result. */
  const backHome = async (paths: readonly string[]): Promise<void> => {
    try {
      closeMenu();
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("ink cursor autotest: cleanup did not finish", e);
    }
    // a project saved but never opened (a failure before navigate) is not a
    // session, so the discard above cannot have taken it
    for (const p of paths) {
      if (!p) continue;
      try {
        if (await ipc.pathExists(p)) await invoke<void>("debug_remove_test_file", { path: p });
      } catch (e) {
        console.error("ink cursor autotest: a temporary project could not be removed", e);
      }
    }
  };

  await test("ink-cursor-true-size", async () => {
    const t0 = performance.now();
    const out: string[] = [];

    /* ---------- the image editor ---------- */
    const imgPaths: string[] = [];
    let img: ImageDev | null = null;
    try {
      const name = `Autotest ink cursor ${Date.now().toString(36)}`;
      const path = await ipc.tempProjectPath(name);
      imgPaths.push(path);
      await ipc.saveProject(path, createBlankImageProject(name, 800, 600, "#ffffff"));
      const prev = imageDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      img = await until(
        () => {
          const d = imageDev();
          return d && d !== prev && $(".imged") ? d : null;
        },
        8_000,
        () => `the image editor on "${name}" — on screen: ${onScreen()}`,
      );
      const dev = img;
      const stage = $("#imged-stage")!;
      dev.view.actual();
      const SIZE = 16;
      dev.tools.set({ ...dev.tools.get(), tool: "pen", brush: "pen", sizes: { ...dev.tools.get().sizes, pen: SIZE } });
      const surface = await until(() => $(".imged-ink"), 2_000, () => "the ink surface after picking the Pen");
      const cur = (): HTMLElement | null => surface.querySelector<HTMLElement>(".ink-cursor");
      assert(cur() !== null, `the ink surface holds no .ink-cursor (children: ${Array.from(surface.children).map(describeEl).join(", ") || "none"})`);
      await frames(2);

      const sr = stage.getBoundingClientRect();
      const x = Math.round(sr.left + sr.width / 2);
      const y = Math.round(sr.top + sr.height / 2);
      const ringOf = (): number => {
        const v = dev.view.store.get();
        return (SIZE * v.zoom) / v.dpr;
      };

      // 1. Zoom 1 (one canvas px per device px).
      const z1 = dev.view.store.get().zoom;
      const hit = hover(x, y);
      assert(hit === surface, `the stage centre (${x}, ${y}) hits ${describeEl(hit)}, not the ink surface`);
      const d1 = ringOf();
      assert(d1 >= TINY_CSS, `the test size gives a ${f1(d1)} px circle at zoom ${z1}: under the tiny threshold`);
      const w1 = await circleBecomes(cur, d1, x, y, `image, pen ${SIZE} at zoom ${f1(z1)}`);

      // 2. Zoom 3 with the pointer resting: the circle follows without a move,
      // then a move keeps it there.
      dev.view.zoomAt(3 / z1, x, y);
      const z3 = dev.view.store.get().zoom;
      assert(Math.abs(z3 - 3) < 0.01, `the view zoomed to ${z3}, not 3`);
      const d3 = ringOf();
      await circleBecomes(cur, d3, x, y, `image, pen ${SIZE} after zooming to 3 with the pointer resting`);
      hover(x, y);
      const w3 = await circleBecomes(cur, d3, x, y, `image, pen ${SIZE} at zoom 3`);

      // 3. A tiny brush: the dot alone.
      dev.view.actual();
      dev.tools.set({ ...dev.tools.get(), sizes: { ...dev.tools.get().sizes, pen: 2 } });
      await frames(2);
      hover(x, y);
      const dTiny = (2 * dev.view.store.get().zoom) / dev.view.store.get().dpr;
      assert(dTiny < TINY_CSS, `pen 2 at zoom 1 is a ${f1(dTiny)} px circle, not tiny`);
      await circleBecomes(cur, dTiny, x, y, "image, pen 2 at zoom 1");
      dotOnly(cur()!, "image", assert);

      // 4. Select: no circle anywhere.
      dev.tools.set({ ...dev.tools.get(), tool: "select" });
      await until(() => !rendered(stage.querySelector(".ink-cursor")), 1_500, () => "the image circle to go with Select");
      hover(x, y);
      await frames(2);
      assert(!rendered(document.querySelector(".imged .ink-cursor")), "a circle is still painted in the image editor with Select");

      out.push(`image: pen ${SIZE} = ${f1(w1)} px at zoom ${f1(z1)}, ${f1(w3)} px at 3 (dpr ${dev.view.store.get().dpr})`);
    } finally {
      try {
        if (img) img.tools.set({ ...img.tools.get(), tool: "select" });
      } catch {
        /* the editor may already be gone */
      }
      await backHome(imgPaths);
    }

    /* ---------- the PDF editor ---------- */
    const pdfPaths: string[] = [];
    let pdf: PdfDev | null = null;
    let sizes0: PdfToolState["sizes"] | null = null;
    try {
      const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
      assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
      const stat = await ipc.fileStat(src);
      assert(stat !== null, "plain_3p.pdf could not be stat'ed");
      const { countPages } = await import("../pdf/view/loader");
      const { createPdfProject } = await import("../core/pdf-project");
      const name = `Autotest ink cursor pdf ${Date.now().toString(36)}`;
      const project = createPdfProject(name, { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(src) });
      const path = await ipc.tempProjectPath(name);
      pdfPaths.push(path);
      await ipc.saveProject(path, project);
      const prev = pdfDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      pdf = await until(
        () => {
          const d = pdfDev();
          return d && d !== prev && $(".pdfed") && d.session.project.name === name ? d : null;
        },
        8_000,
        () => `the PDF editor on plain_3p.pdf — on screen: ${onScreen()}`,
      );
      const dev = pdf;
      const strip = await until(() => $<HTMLElement>("#pdfed-stage .pdfv"), 4_000, () => "the page strip");
      sizes0 = { ...dev.ctx.tools.get().sizes };
      const SIZE = 12;
      dev.view.setZoom(PDF_100);
      dev.ctx.tools.set({ ...dev.ctx.tools.get(), tool: "pen", brush: "pen", sizes: { ...dev.ctx.tools.get().sizes, pen: SIZE } });
      await frames(3);
      const cur = (): HTMLElement | null => document.body.querySelector<HTMLElement>(":scope > .ink-cursor");

      /** A client point on a page inside the strip's viewport (not a gap). */
      const pagePoint = async (): Promise<{ x: number; y: number }> =>
        until(
          () => {
            const s = strip.getBoundingClientRect();
            for (const p of Array.from(strip.querySelectorAll<HTMLElement>(".pdfv-page"))) {
              const r = p.getBoundingClientRect();
              const l = Math.max(r.left, s.left);
              const rt = Math.min(r.right, s.right - 24);
              const t = Math.max(r.top, s.top);
              const b = Math.min(r.bottom, s.bottom);
              if (rt - l < 80 || b - t < 80) continue;
              const x = Math.round((l + rt) / 2);
              const y = Math.round((t + b) / 2);
              const at = document.elementFromPoint(x, y);
              if (dev.view.clientToPage(x, y) && at && dev.view.el.contains(at)) return { x, y };
            }
            return null;
          },
          2_000,
          () => "a point on a page inside the strip",
        );

      // 1. 100 %.
      const p1 = await pagePoint();
      const zA = dev.view.state.get().zoom;
      assert(Math.abs(zA - PDF_100) < 0.01, `the view is at ${zA} CSS px per point, not 100 %`);
      hover(p1.x, p1.y);
      const w1 = await circleBecomes(cur, SIZE * zA, p1.x, p1.y, `PDF, pen ${SIZE} pt at 100 %`);
      assert(cur()!.classList.contains("ink-cursor--fixed"), `the PDF circle is not the fixed variant (${describeEl(cur())})`);
      assert(document.body.querySelectorAll(".ink-cursor").length === 1, `${document.body.querySelectorAll(".ink-cursor").length} circles on the page`);

      // 2. 300 %, anchored at the pointer, which rests: the circle follows the
      // zoom, then a move keeps it there.
      dev.view.setZoom(3 * PDF_100, { clientX: p1.x, clientY: p1.y });
      await until(() => Math.abs(dev.view.state.get().zoom - 3 * PDF_100) < 0.01, 1_500, () => `the view at 300 % (${dev.view.state.get().zoom})`);
      const zB = dev.view.state.get().zoom;
      await circleBecomes(cur, SIZE * zB, p1.x, p1.y, `PDF, pen ${SIZE} pt after zooming to 300 % with the pointer resting`);
      const p3 = await pagePoint();
      hover(p3.x, p3.y);
      const w3 = await circleBecomes(cur, SIZE * zB, p3.x, p3.y, `PDF, pen ${SIZE} pt at 300 %`);

      // 3. A tiny brush: 2 pt at 100 % is 2.7 px, the dot alone.
      dev.view.setZoom(PDF_100);
      dev.ctx.tools.set({ ...dev.ctx.tools.get(), sizes: { ...dev.ctx.tools.get().sizes, pen: 2 } });
      await until(() => Math.abs(dev.view.state.get().zoom - PDF_100) < 0.01, 1_500, () => "the view back at 100 %");
      await frames(2);
      const pT = await pagePoint();
      hover(pT.x, pT.y);
      await circleBecomes(cur, 2 * dev.view.state.get().zoom, pT.x, pT.y, "PDF, pen 2 pt at 100 %");
      dotOnly(cur()!, "PDF", assert);

      // 4. Select: the circle goes, and a move does not bring it back.
      dev.ctx.tools.set({ ...dev.ctx.tools.get(), tool: "select" });
      await frames(2);
      hover(pT.x, pT.y);
      await until(() => !rendered(cur()), 1_500, () => "the PDF circle to go with Select");

      out.push(`PDF: pen ${SIZE} pt = ${f1(w1)} px at 100 %, ${f1(w3)} px at 300 %`);
    } finally {
      try {
        // the PDF tool sizes are remembered: leave them as they were
        if (pdf) pdf.ctx.tools.set({ ...pdf.ctx.tools.get(), tool: "select", ...(sizes0 ? { sizes: sizes0 } : {}) });
      } catch {
        /* the editor may already be gone */
      }
      await backHome(pdfPaths);
    }

    return `${out.join("; ")}; tiny = dot only, Select hides it in both — ${ms(t0)}`;
  });
}
