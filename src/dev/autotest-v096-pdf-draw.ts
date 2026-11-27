// E2E blocks for 0.9.6: pdf-draw. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (the editor
// and pdf.js are lazy chunks; the one model function used is reached with
// `await import(...)`, type-only imports are erased).
//
// One block, ink-pdf-points-and-part-eraser, on a TEMPORARY project of
// plain_3p.pdf with a blank Letter page put first, saved through ipc and
// opened in the PDF editor (the real load path). Everything is drawn with
// pointer events dispatched where a real pointer would land (the element hit
// at that point, bubbling into the page strip):
//   1. a size-6 Pen line at 100 % and another at 300 % both land w 6, and each
//      path's client box is 6 pt x the zoom tall (the size is points at every
//      zoom, not screen px);
//   2. the Part eraser rubbed across the first line leaves two ink marks, and
//      the screen agrees: at the rub no ink path is hit, either side of it the
//      line still is;
//   3. one undo gives the line back whole; the Whole eraser then removes the
//      second line;
//   4. a red-filled rectangle drawn with Shapes is painted red inside, and a
//      Select click inside it (not on its outline) selects it.
// The PDF tool style is remembered in Settings (sizes, eraser mode, fill): it
// is put back exactly in finally, the project deleted, the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, settingsWritesSettled, updateSettings, type ProjectSession } from "../core/session";
import type { PdfAnnot } from "../core/types";
import type { PdfEditorCtx, PdfToolState, PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
}
const pdfDev = (): PdfDev | undefined => (window as unknown as { __tarotingPdfDev?: PdfDev }).__tarotingPdfDev;

type Ink = Extract<PdfAnnot, { t: "ink" }>;

/** The PDF view's 100 %: CSS px per point. */
const PDF_100 = 96 / 72;
/** The blank page (US Letter, points). */
const PAGE_W = 612;
const PAGE_H = 792;
/** The test brush and the lines it draws (page points). */
const PEN = 6;
const LINE_A_Y = 200;
const LINE_B_Y = 320;
const X0 = 100;
/** Line A's end (drawn at 100 %); line B is shorter, so that at 300 % it
 *  still fits the stage (80 pt = 320 CSS px). */
const XA = 300;
const XB = 180;
/** Where the erasers rub each line (the Part eraser 16 pt wide). */
const RUB_A = 200;
const RUB_B = 140;
const ERASER = 16;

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
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
  const data = el.getAttribute("data-id");
  return `${el.tagName.toLowerCase()}${id}${cls}${data ? `[data-id=${data}]` : ""}`;
}
function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;

  /** Close menus, discard the temp session, park on Home, delete `paths`.
   *  Never throws: a cleanup failure must not mask the result. */
  const backHome = async (paths: readonly string[]): Promise<void> => {
    try {
      closeMenu();
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("pdf draw autotest: cleanup did not finish", e);
    }
    // a project saved but never opened (a failure before navigate) is not a
    // session, so the discard above cannot have taken it
    for (const p of paths) {
      if (!p) continue;
      try {
        if (await ipc.pathExists(p)) await invoke<void>("debug_remove_test_file", { path: p });
      } catch (e) {
        console.error("pdf draw autotest: a temporary project could not be removed", e);
      }
    }
  };

  /** The remembered PDF tool style, as it was, written back if it moved. */
  const styleSnap = (): string => JSON.stringify((settingsStore.get() as unknown as { pdfToolStyle?: unknown }).pdfToolStyle ?? null);
  const styleBack = async (was: string): Promise<void> => {
    try {
      // the tool style is saved on a short debounce: let it land first
      await sleep(400);
      await settingsWritesSettled();
      if (styleSnap() !== was) {
        const back = JSON.parse(was) as unknown;
        await updateSettings({ pdfToolStyle: back ?? undefined } as Parameters<typeof updateSettings>[0]);
      }
      await settingsWritesSettled();
    } catch (e) {
      console.error("pdf draw autotest: the remembered tool style was not put back", e);
    }
  };

  await test("ink-pdf-points-and-part-eraser", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const style0 = styleSnap();
    let dev: PdfDev | null = null;
    let tools0: PdfToolState | null = null;
    const optedIn: [SVGElement, string][] = [];
    try {
      /* ---------- a temporary project: a blank page first ---------- */
      const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
      assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
      const stat = await ipc.fileStat(src);
      assert(stat !== null, "plain_3p.pdf could not be stat'ed");
      const { countPages } = await import("../pdf/view/loader");
      const { createPdfProject } = await import("../core/pdf-project");
      const { insertBlankPage } = await import("../pdf/model");
      const name = `Autotest pdf draw ${Date.now().toString(36)}`;
      const project = insertBlankPage(createPdfProject(name, { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(src) }), 0, PAGE_W, PAGE_H);
      const key = project.pdf!.pages[0]!.id;
      assert(project.pdf!.pages[0]!.src === null, "the blank page did not go first");
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, project);
      const prev = pdfDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      dev = await until(
        () => {
          const d = pdfDev();
          return d && d !== prev && $(".pdfed") && d.session.project.name === name ? d : null;
        },
        8_000,
        () => `the PDF editor on the temporary project — on screen: ${onScreen()}`,
      );
      const d = dev;
      tools0 = d.ctx.tools.get();
      const setTools = async (patch: Partial<PdfToolState>): Promise<void> => {
        d.ctx.tools.set({ ...d.ctx.tools.get(), ...patch });
        await frames(2);
      };
      const { decodePoints } = await import("../image/strokes");
      const marks = (): readonly PdfAnnot[] => d.session.project.pdf!.annots[key] ?? [];
      /** The mean y of an ink mark's points (the y of the line it is part of). */
      const lineY = (a: Ink): number => {
        const pts = decodePoints(a.p) ?? new Float32Array(0);
        let s = 0;
        let n = 0;
        for (let i = 1; i < pts.length; i += 3) {
          s += pts[i]!;
          n++;
        }
        return n ? s / n : Number.NaN;
      };
      const inkOn = (y: number): Ink[] => marks().filter((a): a is Ink => a.t === "ink" && Math.abs(lineY(a) - y) < 1);
      /** History depth: the session's undo stack (no public count). */
      const steps = (): number => (d.session.history as unknown as { undoStack: unknown[] }).undoStack.length;
      const overlay = (): Element | null => d.view.overlay(key);
      const nodeOf = (id: string): SVGElement | null => overlay()?.querySelector<SVGElement>(`.pdfmk-marks [data-id="${id}"]`) ?? null;
      /** The client point of a page point, the page scrolled into view first. */
      const client = async (x: number, y: number): Promise<{ x: number; y: number }> => {
        const c = await until(
          () => {
            const p = d.view.pageToClient(key, x, y);
            if (!p) return null;
            const at = document.elementFromPoint(p.x, p.y);
            return at && d.view.el.contains(at) ? p : null;
          },
          2_000,
          () => `page point ${x},${y} on screen inside the page strip (maps to ${JSON.stringify(d.view.pageToClient(key, x, y))}, hits ${describeEl((() => { const p = d.view.pageToClient(key, x, y); return p ? document.elementFromPoint(p.x, p.y) : null; })())})`,
        );
        return c;
      };
      /** A mouse press-drag-release through page points, each event sent to
       *  the element under it (a real pointer's target). */
      const drag = async (pts: readonly [number, number][]): Promise<void> => {
        const cs: { x: number; y: number }[] = [];
        for (const [x, y] of pts) cs.push(await client(x, y));
        const send = (type: string, c: { x: number; y: number }, buttons: number): void => {
          const target = document.elementFromPoint(c.x, c.y) ?? d.view.el;
          target.dispatchEvent(
            new PointerEvent(type, {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: c.x,
              clientY: c.y,
              button: 0,
              buttons,
              pointerId: 1,
              pointerType: "mouse",
              isPrimary: true,
            }),
          );
        };
        send("pointerdown", cs[0]!, 1);
        for (let i = 1; i < cs.length; i++) send("pointermove", cs[i]!, 1);
        send("pointerup", cs[cs.length - 1]!, 0);
        await frames(2);
      };
      /** A line across the page at `y` from X0 to `x1`, in 10 moves. */
      const lineAt = (y: number, x1: number): [number, number][] => Array.from({ length: 11 }, (_, i) => [X0 + ((x1 - X0) * i) / 10, y] as [number, number]);
      /** Opt a mark node into hit testing (the layer opts out on purpose). */
      const optIn = (el: SVGElement): void => {
        optedIn.push([el, el.style.pointerEvents]);
        el.style.pointerEvents = "auto";
      };
      const hitAt = async (x: number, y: number): Promise<Element | null> => {
        const c = await client(x, y);
        return document.elementFromPoint(c.x, c.y);
      };
      /** Zoom to `z` and scroll page box [x, y, w, h] into view. */
      const zoomTo = async (z: number, box: [number, number, number, number]): Promise<number> => {
        d.view.setZoom(z);
        await until(() => Math.abs(d.view.state.get().zoom - z) < 0.01, 2_000, () => `the view at ${f1((z * 100) / PDF_100)} % (${d.view.state.get().zoom})`);
        d.view.reveal(key, box);
        await frames(3);
        return d.view.state.get().zoom;
      };

      /* ---------- 1. the size is points at every zoom ---------- */
      await until(() => overlay(), 4_000, () => "the blank page's mark layer");
      await setTools({ tool: "pen", brush: "pen", sizes: { ...d.ctx.tools.get().sizes, pen: PEN, eraser: ERASER }, pressure: { ...d.ctx.tools.get().pressure, pen: "size" } });
      const zA = await zoomTo(PDF_100, [X0 - 20, LINE_A_Y - 40, XA - X0 + 40, 80]);
      await drag(lineAt(LINE_A_Y, XA));
      const a = await until(() => inkOn(LINE_A_Y)[0], 2_000, () => `the first pen line (marks: ${JSON.stringify(marks().map((m) => m.t))})`);
      assert(a.w === PEN, `a size-${PEN} pen at 100 % landed w ${a.w}, not ${PEN}`);
      const nodeA = await until(() => nodeOf(a.id), 2_000, () => "the first line's node");
      const hA = nodeA.getBoundingClientRect().height;
      assert(Math.abs(hA - PEN * zA) <= 1.5, `the first line is ${f1(hA)} px tall on screen, ${f1(PEN * zA)} expected (${PEN} pt at ${f1(zA)} px/pt)`);

      const zB = await zoomTo(3 * PDF_100, [X0 - 10, LINE_B_Y - 20, XB - X0 + 20, 40]);
      await drag(lineAt(LINE_B_Y, XB));
      const b = await until(() => inkOn(LINE_B_Y)[0], 2_000, () => "the second pen line");
      assert(b.w === PEN, `the same pen at 300 % landed w ${b.w}, not ${PEN}: the size still follows the zoom`);
      const nodeB = await until(() => nodeOf(b.id), 2_000, () => "the second line's node");
      const hB = nodeB.getBoundingClientRect().height;
      assert(Math.abs(hB - PEN * zB) <= 1.5, `the second line is ${f1(hB)} px tall at 300 %, ${f1(PEN * zB)} expected`);
      assert(steps() === 2, `two lines drawn but ${steps()} history steps`);

      /* ---------- 2. the Part eraser cuts the first line ---------- */
      await zoomTo(PDF_100, [X0 - 20, LINE_A_Y - 40, XA - X0 + 40, 80]);
      await setTools({ tool: "eraser", eraserMode: "pixel" });
      const steps0 = steps();
      await drag([
        [RUB_A, LINE_A_Y - 30],
        [RUB_A, LINE_A_Y - 10],
        [RUB_A, LINE_A_Y],
        [RUB_A, LINE_A_Y + 10],
        [RUB_A, LINE_A_Y + 30],
      ]);
      const pieces = inkOn(LINE_A_Y);
      assert(pieces.length === 2, `the Part eraser left ${pieces.length} marks on the first line, not 2`);
      assert(steps() === steps0 + 1, `the rub took ${steps() - steps0} history steps, not 1`);
      assert(inkOn(LINE_B_Y).length === 1, "the Part eraser touched the second line");
      for (const pc of pieces) assert(pc.w === PEN && pc.kind === "pen" && pc.c === a.c, `a piece changed its look: ${JSON.stringify({ w: pc.w, kind: pc.kind, c: pc.c })}`);
      // the screen: no ink at the rub, ink either side
      const pieceNodes = await until(
        () => {
          const ns = pieces.map((pc) => nodeOf(pc.id));
          return ns.every((n) => n) ? (ns as SVGElement[]) : null;
        },
        2_000,
        () => "both pieces' nodes",
      );
      for (const n of pieceNodes) optIn(n);
      const isInk = (el: Element | null): boolean => el !== null && pieceNodes.some((n) => n === el || n.contains(el));
      const atRub = await hitAt(RUB_A, LINE_A_Y);
      assert(!isInk(atRub), `the rub at x ${RUB_A} still shows ${describeEl(atRub)}, an ink piece`);
      const left = await hitAt(X0 + 30, LINE_A_Y);
      const right = await hitAt(XA - 30, LINE_A_Y);
      assert(isInk(left) && isInk(right), `either side of the rub the line should still be drawn: left shows ${describeEl(left)}, right ${describeEl(right)}`);

      /* ---------- 3. one undo; the Whole eraser ---------- */
      d.session.undo();
      await frames(2);
      const whole = inkOn(LINE_A_Y);
      assert(whole.length === 1 && whole[0]!.id === a.id, `after one undo the first line is ${whole.length} marks (${whole.map((m) => m.id).join(", ")}), not the line whole`);
      await zoomTo(PDF_100, [X0 - 20, LINE_B_Y - 40, XA - X0 + 40, 80]);
      await setTools({ tool: "eraser", eraserMode: "stroke" });
      await drag([
        [RUB_B, LINE_B_Y - 30],
        [RUB_B, LINE_B_Y],
        [RUB_B, LINE_B_Y + 30],
      ]);
      assert(inkOn(LINE_B_Y).length === 0, `the Whole eraser left ${inkOn(LINE_B_Y).length} marks of the second line`);
      assert(inkOn(LINE_A_Y).length === 1, "the Whole eraser took the first line too");

      /* ---------- 4. a filled rectangle is solid ---------- */
      const R = { x: 120, y: 450, w: 160, h: 100 };
      await zoomTo(PDF_100, [R.x - 20, R.y - 20, R.w + 40, R.h + 40]);
      await setTools({ tool: "shape", shape: "rect", shapeFill: "#ff0000", shapeDashed: false, shapeRounded: false });
      await drag([
        [R.x, R.y],
        [R.x + R.w / 2, R.y + R.h / 2],
        [R.x + R.w, R.y + R.h],
      ]);
      const rect = await until(() => marks().find((m) => m.t === "rect"), 2_000, () => "the filled rectangle");
      assert((rect as { f?: string }).f === "#ff0000", `the rectangle landed with fill ${JSON.stringify((rect as { f?: string }).f)}`);
      const rectNode = await until(() => nodeOf(rect.id), 2_000, () => "the rectangle's node");
      assert(getComputedStyle(rectNode).fill === "rgb(255, 0, 0)", `the rectangle is filled with ${getComputedStyle(rectNode).fill} on screen`);
      optIn(rectNode);
      const inside = await hitAt(R.x + R.w / 2, R.y + R.h / 2);
      assert(inside === rectNode, `the rectangle's centre shows ${describeEl(inside)}, not the filled rectangle`);
      await setTools({ tool: "select" });
      await drag([[R.x + R.w / 2, R.y + R.h / 2]]);
      const sel = d.ctx.selection.get();
      assert(sel.length === 1 && sel[0]!.id === rect.id, `a click inside the filled rectangle selected ${JSON.stringify(sel)}, not the rectangle`);

      return `pen ${PEN} pt = w ${a.w} / ${f1(hA)} px at 100 %, w ${b.w} / ${f1(hB)} px at 300 %; Part cut 1 line into 2 in 1 step (rub clear, sides drawn), 1 undo = whole, Whole removed line 2; click inside the filled rect selects it — ${ms(t0)}`;
    } finally {
      for (const [el, was] of optedIn) el.style.pointerEvents = was;
      try {
        if (dev) {
          dev.ctx.selection.set([]);
          if (tools0) dev.ctx.tools.set({ ...tools0, tool: "select" });
        }
      } catch {
        /* the editor may already be gone */
      }
      await styleBack(style0);
      await backHome(paths);
    }
  });
}
