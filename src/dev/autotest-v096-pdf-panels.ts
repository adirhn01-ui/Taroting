// E2E blocks for 0.9.6: pdf-panels. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf or src/image is imported statically
// (they are lazy chunks; the few model helpers used are reached with
// `await import(...)`, type-only imports are erased).
//
// Two blocks, each on a TEMPORARY project of plain_3p.pdf with a blank Letter
// page put first, saved through ipc and opened in the PDF editor (the real
// load path). Controls are pressed where a pointer would land (the element
// hit at their centre must be the control) and keys are sent the way the
// keyboard sends them (at the focused element, bubbling to window).
//   ink-pdf-brush-panel: B shows the Brush panel with the Pencil row checked
//     and sizes in points; More's body is not drawn until More is clicked;
//     the Highlight text note is drawn; a selected ink mark's row reads
//     "Size"; a pencil size and a smoothing set in the panel come back after
//     the editor is opened again (remembered in Settings).
//   pdf-opacity-on-screen: a rectangle, a text box with a fill, a signature
//     and a picture are each faded to 50 % with the panel's Opacity range: the
//     mark stores o 0.5, its drawn node computes opacity 0.5 and is what is hit
//     on the page there; one undo gives a fresh node at opacity 1 and a mark
//     without `o`. Then the Shapes tool's own Opacity at 50 % draws a
//     rectangle that lands and shows at 0.5.
// The PDF tool style is remembered in Settings: it is put back exactly in
// finally, the projects deleted, the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, settingsWritesSettled, updateSettings, type ProjectSession } from "../core/session";
import type { MediaRef, PdfAnnot, ProjectFile } from "../core/types";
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

/** The PDF view's 100 %: CSS px per point. */
const PDF_100 = 96 / 72;
/** The blank page (US Letter, points). */
const PAGE_W = 612;
const PAGE_H = 792;
/** The Highlight text panel's note (src/pdf/editor/inspector.ts HIGHLIGHT_NOTE). */
const HIGHLIGHT_NOTE = "Select text on the page to highlight it, or hold Alt and drag to highlight an area. To draw freehand, use the Brush's Marker.";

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
const $$ = <E extends Element = HTMLElement>(root: ParentNode, sel: string): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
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
/** Really drawn: laid out with a size (not display: none, not in a hidden parent). */
const drawn = (el: Element | null): boolean => {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  return el.getClientRects().length > 0 && r.width > 0 && r.height > 0;
};
/** The element hit at `el`'s centre is `el` or inside it. */
function hitAtCentre(el: Element): { ok: boolean; hit: Element | null } {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: hit !== null && (hit === el || el.contains(hit)), hit };
}
/** A key as the keyboard sends it: at the focused element (or <body>), up to window. */
function key(k: string, code: string): void {
  (document.activeElement as HTMLElement | null)?.blur?.();
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, code, bubbles: true, cancelable: true }));
}

/** The inspector's root and its header text. */
const insp = (): HTMLElement | null => $(".pdfed .pdfmk-insp");
const header = (): string => insp()?.querySelector(".insp-header__name")?.textContent ?? "";
/** A control in the inspector by its aria-label (and optionally its type). */
const control = <E extends HTMLElement = HTMLInputElement>(label: string, type?: string): E | null =>
  (insp() ? $$<E>(insp()!, "[aria-label]") : []).find((e) => e.getAttribute("aria-label") === label && (type === undefined || (e as unknown as HTMLInputElement).type === type)) ?? null;
/** Type into a number box or move a range as a person does: input, then change. */
function setValue(el: HTMLInputElement | HTMLSelectElement, v: string): void {
  el.value = v;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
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
      console.error("pdf panels autotest: cleanup did not finish", e);
    }
    for (const p of paths) {
      if (!p) continue;
      try {
        if (await ipc.pathExists(p)) await invoke<void>("debug_remove_test_file", { path: p });
      } catch (e) {
        console.error("pdf panels autotest: a temporary project could not be removed", e);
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
      console.error("pdf panels autotest: the remembered tool style was not put back", e);
    }
  };

  /** A temporary project: a blank Letter page first (then plain_3p.pdf),
   *  `marks` on it, `media` added. */
  const makeProject = async (tag: string, marks: (key: string) => PdfAnnot[], media: MediaRef[] = []): Promise<{ project: ProjectFile; key: string; name: string }> => {
    const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
    assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
    const stat = await ipc.fileStat(src);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const { insertBlankPage } = await import("../pdf/model");
    const name = `Autotest pdf panels ${tag} ${Date.now().toString(36)}`;
    const base = insertBlankPage(createPdfProject(name, { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(src) }), 0, PAGE_W, PAGE_H);
    const key = base.pdf!.pages[0]!.id;
    assert(base.pdf!.pages[0]!.src === null, "the blank page did not go first");
    const project: ProjectFile = {
      ...base,
      media: [...base.media, ...media],
      pdf: { ...base.pdf!, annots: { ...base.pdf!.annots, [key]: marks(key) } },
    };
    return { project, key, name };
  };

  /** Save `project` as a temporary project and open it in the PDF editor. */
  const open = async (project: ProjectFile, paths: string[]): Promise<PdfDev> => {
    const path = await ipc.tempProjectPath(project.name);
    paths.push(path);
    await ipc.saveProject(path, project);
    const prev = pdfDev();
    navigate({ view: "editor", projectPath: path, temp: true });
    return until(
      () => {
        const d = pdfDev();
        return d && d !== prev && $(".pdfed") && d.session.project.name === project.name ? d : null;
      },
      8_000,
      () => `the PDF editor on ${project.name} — on screen: ${onScreen()}`,
    );
  };

  /** Press a tool row button the way a pointer does: hit at its centre, then click. */
  const pressTool = (id: string): void => {
    const b = $<HTMLButtonElement>(`.pdfed button[data-tool="${id}"]`);
    assert(b !== null, `no tool button ${id}`);
    const h = hitAtCentre(b!);
    assert(h.ok, `the ${id} tool button's centre shows ${describeEl(h.hit)}, not the button`);
    b!.click();
  };

  /* ================================================================== */

  await test("ink-pdf-brush-panel", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const style0 = styleSnap();
    let dev: PdfDev | null = null;
    let tools0: PdfToolState | null = null;
    try {
      const { encodePoints } = await import("../image/strokes");
      // a pencil mark of stored width 2: a pencil paints up to 1.5 x its width,
      // so the panel's Size reads 3
      const pencilPts = encodePoints(new Float32Array([100, 200, 1, 200, 200, 1, 300, 210, 1]));
      const made = await makeProject("brush", () => [{ id: "pc", t: "ink", kind: "pencil", c: "#000000", w: 2, o: 1, p: pencilPts }]);
      const d = await open(made.project, paths);
      dev = d;
      tools0 = d.ctx.tools.get();
      d.ctx.tools.set({ ...d.ctx.tools.get(), tool: "select", brush: "pen" });
      await frames(2);
      await until(() => insp() && drawn(insp()), 3_000, () => "the PDF editor's right panel drawn");

      /* ---------- B: the Brush panel on the Pencil, sizes in points ---------- */
      key("b", "KeyB");
      await until(() => header() === "Brush", 2_000, () => `the Brush panel after B (header "${header()}", tool ${d.ctx.tools.get().tool})`);
      assert(d.ctx.tools.get().tool === "pencil" && d.ctx.tools.get().brush === "pencil", `B picked ${d.ctx.tools.get().tool} / brush ${d.ctx.tools.get().brush}, not the Pencil`);
      const on = await until(() => insp()!.querySelector<HTMLElement>(".ink-preset--on"), 1_000, () => "a checked preset row");
      assert(on.getAttribute("data-preset") === "pencil", `the checked preset row is ${on.getAttribute("data-preset")}, not pencil`);
      assert(drawn(on) && hitAtCentre(on).ok, `the checked Pencil row is not drawn where it is (${describeEl(hitAtCentre(on).hit)})`);
      const sizeBox = control<HTMLInputElement>("Size in points", "number");
      assert(sizeBox !== null && drawn(sizeBox), "the Brush's Size box (in points) is not drawn");
      const unit = sizeBox!.parentElement?.querySelector(".ink-unit")?.textContent ?? "";
      assert(unit === "pt", `the Brush's size unit reads "${unit}", not "pt"`);
      const brushBtn = $<HTMLButtonElement>('.pdfed button[data-tool="brush"]')!;
      assert(brushBtn.getAttribute("aria-pressed") === "true" && brushBtn.title.startsWith("Brush: Pencil"), `the Brush button is not lit as the Pencil (pressed ${brushBtn.getAttribute("aria-pressed")}, title "${brushBtn.title}")`);

      /* ---------- More: its body is not drawn until clicked ---------- */
      const more = insp()!.querySelector<HTMLButtonElement>(".ink-panel--brush .ink-more")!;
      const body = insp()!.querySelector<HTMLElement>(".ink-panel--brush .ink-more__body")!;
      assert(more !== null && body !== null, "the Brush panel has no More");
      const smooth0 = control<HTMLSelectElement>("Smoothing");
      assert(!drawn(body) && !drawn(smooth0), "More's body (Pressure, Smoothing) is drawn before More is clicked");
      assert(more.getAttribute("aria-expanded") === "false", "More does not start closed");
      const mh = hitAtCentre(more);
      assert(mh.ok, `More's centre shows ${describeEl(mh.hit)}`);
      more.click();
      await frames(1);
      const smoothing = control<HTMLSelectElement>("Smoothing");
      assert(drawn(body) && drawn(smoothing) && drawn(control("Pressure")), "after More, Pressure and Smoothing are not drawn");

      /* ---------- the pencil at 5 pt, smoothing High (remembered) ---------- */
      setValue(sizeBox!, "5");
      setValue(smoothing!, "high");
      await frames(1);
      assert(d.ctx.tools.get().sizes.pencil === 5 && d.ctx.tools.get().smoothing === "high", `the panel wrote pencil ${d.ctx.tools.get().sizes.pencil} / smoothing ${d.ctx.tools.get().smoothing}`);
      assert(d.ctx.tools.get().sizes.pen === tools0.sizes.pen, "the pencil's size reached the pen");

      /* ---------- the Highlight text note ---------- */
      pressTool("highlight");
      await until(() => header() === "Highlight text", 2_000, () => `the Highlight text panel (header "${header()}")`);
      const note = $$<HTMLElement>(insp()!, ".insp-note").find((n) => n.textContent === HIGHLIGHT_NOTE) ?? null;
      assert(drawn(note), "the Highlight text note is not drawn");

      /* ---------- a selected ink mark reads "Size" ---------- */
      pressTool("select");
      await frames(1);
      d.ctx.selection.set([{ key: made.key, id: "pc" }]);
      await until(() => header() === "Pencil", 2_000, () => `the selected pencil mark's panel (header "${header()}")`);
      const field = $$<HTMLElement>(insp()!, ".insp-field").find((f) => f.querySelector("input[aria-label='Size in points']")) ?? null;
      assert(field !== null && drawn(field), "the selected mark has no drawn Size row");
      const label = field!.firstElementChild?.textContent ?? "";
      assert(label === "Size", `the selected mark's row is labelled "${label}", not "Size"`);
      const markBox = $$<HTMLInputElement>(field!, "input[type='number']")[0];
      assert(markBox?.value === "3", `a pencil of width 2 shows Size ${markBox?.value}, not 3 (its widest line)`);
      assert(!$$(insp()!, "[aria-label]").some((e) => e.getAttribute("aria-label") === "Width in points"), "a Width in points control is still shown");
      d.ctx.selection.set([]);
      await frames(1);

      /* ---------- open the editor again: the style comes back ---------- */
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".pdfed"), 5_000, () => `Home (${onScreen()})`);
      await settingsWritesSettled();
      const again = await makeProject("brush again", () => []);
      const d2 = await open(again.project, paths);
      dev = d2;
      const t2 = d2.ctx.tools.get();
      assert(t2.sizes.pencil === 5 && t2.smoothing === "high", `after opening again the pencil is ${t2.sizes.pencil} pt and smoothing ${t2.smoothing} (5 / high expected)`);
      assert(t2.brush === "pen", `the Brush preset in hand was remembered (${t2.brush}); it starts on the Pen`);
      key("b", "KeyB");
      await until(() => header() === "Brush" && insp()!.querySelector(".ink-preset--on")?.getAttribute("data-preset") === "pencil", 2_000, () => `the Brush panel on the Pencil after opening again (header "${header()}")`);
      const box2 = control<HTMLInputElement>("Size in points", "number");
      assert(box2?.value === "5", `the reopened panel shows the pencil at ${box2?.value}, not 5`);

      return `B → Brush on the Pencil (pt), More closed until clicked, Highlight text note drawn, a pencil mark's Size reads 3, pencil 5 pt + smoothing High back after reopening — ${ms(t0)}`;
    } finally {
      try {
        if (dev) {
          dev.ctx.selection.set([]);
          if (tools0) dev.ctx.tools.set({ ...dev.ctx.tools.get(), tool: "select" });
        }
      } catch {
        /* the editor may already be gone */
      }
      await styleBack(style0);
      await backHome(paths);
    }
  });

  /* ================================================================== */

  await test("pdf-opacity-on-screen", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const style0 = styleSnap();
    let dev: PdfDev | null = null;
    let tools0: PdfToolState | null = null;
    const optedIn: [SVGElement, string][] = [];
    try {
      const GRID = `${fixturesDir}\\image_grid_641x361.png`;
      const gstat = await ipc.fileStat(GRID).catch(() => null);
      assert(gstat !== null, `fixture missing: ${GRID} — run npm run fixtures`);
      const media: MediaRef = { id: "m-grid", path: GRID, size: gstat!.size, mtimeMs: gstat!.mtimeMs, kind: "image", duration: 0, hasAudio: false };
      const { encodePoints } = await import("../image/strokes");
      const sigStroke = encodePoints(new Float32Array([0.05, 0.5, 1, 0.3, 0.2, 1, 0.6, 0.8, 1, 0.95, 0.4, 1]));
      // the rect's outline is 12 pt wide; the boxes sit apart so each is hit alone
      const R = { a: [100, 420] as [number, number], b: [260, 540] as [number, number] };
      const TB = { x: 100, y: 100, w: 200, h: 60 };
      const PIC = { x: 340, y: 100, w: 160, h: 90 };
      const SIG = { x: 340, y: 260, w: 160, h: 60 };
      const made = await makeProject(
        "opacity",
        () => [
          { id: "r", t: "rect", c: "#000000", w: 12, a: R.a, b: R.b },
          { id: "t", t: "text", ...TB, text: "XX", font: "Arial", size: 24, c: "#ffffff", bold: false, italic: false, align: "left", bg: "#000000" },
          { id: "s", t: "signature", ...SIG, c: "#000000", strokes: [sigStroke] },
          { id: "p", t: "image", ...PIC, media: media.id },
        ],
        [media],
      );
      const d = await open(made.project, paths);
      dev = d;
      tools0 = d.ctx.tools.get();
      const key = made.key;
      d.ctx.tools.set({ ...d.ctx.tools.get(), tool: "select" });
      await frames(2);
      const marks = (): readonly PdfAnnot[] => d.session.project.pdf!.annots[key] ?? [];
      const markOf = (id: string): PdfAnnot | undefined => marks().find((m) => m.id === id);
      const overlay = (): Element | null => d.view.overlay(key);
      const nodeOf = (id: string): SVGElement | null => overlay()?.querySelector<SVGElement>(`.pdfmk-marks [data-id="${id}"]`) ?? null;
      d.view.setZoom(PDF_100);
      await until(() => Math.abs(d.view.state.get().zoom - PDF_100) < 0.01, 2_000, () => "the view at 100 %");
      d.view.reveal(key, [80, 80, 440, 480]);
      await frames(3);
      await until(() => overlay() && nodeOf("r") && nodeOf("t") && nodeOf("s") && nodeOf("p"), 4_000, () => "the four marks drawn on the blank page");
      /** The client point of a page point (the page scrolled into view). */
      const client = (x: number, y: number): { x: number; y: number } => {
        const c = d.view.pageToClient(key, x, y);
        assert(c !== null, `page point ${x},${y} has no client point`);
        return c!;
      };
      const optIn = (el: SVGElement): void => {
        optedIn.push([el, el.style.pointerEvents]);
        el.style.pointerEvents = "auto";
      };

      // where each mark is really drawn (page points): the rect's 12 pt top edge,
      // the text box's middle, the picture's middle; the signature is a thin
      // filled outline, so for it only the computed style is read
      const at: Record<string, [number, number] | null> = {
        r: [(R.a[0] + R.b[0]) / 2, R.a[1]],
        t: [TB.x + TB.w / 2, TB.y + TB.h / 2],
        p: [PIC.x + PIC.w / 2, PIC.y + PIC.h / 2],
        s: null,
      };
      const report: string[] = [];
      for (const id of ["r", "t", "s", "p"]) {
        d.ctx.selection.set([{ key, id }]);
        // the panel follows the selection a moment later (the stores notify in
        // a microtask): let it rebuild, or the range found is the last mark's
        await frames(2);
        const range = await until(() => {
          const r = control<HTMLInputElement>("Opacity", "range");
          return r && drawn(r) ? r : null;
        }, 2_000, () => `a drawn Opacity range for mark ${id} (panel "${header()}")`);
        setValue(range, "50");
        await frames(2);
        const m = markOf(id) as { o?: number } | undefined;
        assert(
          m?.o === 0.5,
          `mark ${id} stores o ${JSON.stringify(m?.o)} after Opacity 50, not 0.5 (panel "${header()}", ` +
            `${(insp() ? $$<HTMLInputElement>(insp()!, 'input[type="range"][aria-label="Opacity"]') : []).length} Opacity range(s), ` +
            `the one moved is ${range.isConnected ? "still in the panel" : "no longer in the page"} at value ${range.value}, ` +
            `selection ${JSON.stringify(d.ctx.selection.get())}, a box open for typing: ${d.ctx.textEdit.get() ? "yes" : "no"}, ` +
            `mark keys ${m ? Object.keys(m).join(",") : "none"})`,
        );
        const node = await until(() => nodeOf(id), 2_000, () => `mark ${id}'s node`);
        const op = getComputedStyle(node).opacity;
        assert(op === "0.5", `mark ${id}'s node computes opacity ${op}, not 0.5`);
        const pt = at[id];
        if (pt) {
          optIn(node);
          const c = client(pt[0], pt[1]);
          const hit = document.elementFromPoint(c.x, c.y);
          assert(hit !== null && (hit === node || node.contains(hit)), `at mark ${id} the page shows ${describeEl(hit)}, not the faded mark`);
        }
        // one undo: a fresh node, opaque, and a mark without `o`
        d.session.undo();
        await frames(2);
        const back = markOf(id) as { o?: number } | undefined;
        assert(back !== undefined && !("o" in back), `after one undo mark ${id} still carries o ${JSON.stringify(back?.o)}`);
        const fresh = await until(() => nodeOf(id), 2_000, () => `mark ${id}'s node after undo`);
        const op2 = getComputedStyle(fresh).opacity;
        assert(op2 === "1", `after undo mark ${id}'s node computes opacity ${op2}, not 1`);
        report.push(`${id} ${op}→${op2}`);
      }
      d.ctx.selection.set([]);
      await frames(1);

      /* ---------- the Shapes tool's own Opacity ---------- */
      d.ctx.tools.set({ ...d.ctx.tools.get(), shape: "rect", shapeFill: null, shapeDashed: false, shapeRounded: false });
      await frames(1);
      pressTool("shape");
      await until(() => header() === "Shapes", 2_000, () => `the Shapes panel (header "${header()}")`);
      const toolRange = await until(() => {
        const r = control<HTMLInputElement>("Opacity", "range");
        return r && drawn(r) ? r : null;
      }, 2_000, () => "the Shapes panel's drawn Opacity range");
      setValue(toolRange, "50");
      await frames(1);
      assert(d.ctx.tools.get().opacity.shape === 0.5, `the Shapes Opacity wrote ${d.ctx.tools.get().opacity.shape}, not 0.5`);
      const before = new Set(marks().map((m) => m.id));
      const pts: [number, number][] = [
        [120, 620],
        [200, 660],
        [280, 700],
      ];
      const send = (type: string, c: { x: number; y: number }, buttons: number): void => {
        const target = document.elementFromPoint(c.x, c.y) ?? d.view.el;
        target.dispatchEvent(
          new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, button: 0, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true }),
        );
      };
      d.view.reveal(key, [100, 600, 200, 120]);
      await frames(2);
      const cs2 = pts.map(([x, y]) => client(x, y));
      send("pointerdown", cs2[0]!, 1);
      send("pointermove", cs2[1]!, 1);
      send("pointermove", cs2[2]!, 1);
      send("pointerup", cs2[2]!, 0);
      await frames(2);
      const drawnRect = await until(() => marks().find((m) => !before.has(m.id) && m.t === "rect"), 2_000, () => `the new rectangle (marks: ${JSON.stringify(marks().map((m) => m.t))})`);
      assert((drawnRect as { o?: number }).o === 0.5, `the new rectangle landed with o ${JSON.stringify((drawnRect as { o?: number }).o)}, not 0.5`);
      const rn = await until(() => nodeOf(drawnRect.id), 2_000, () => "the new rectangle's node");
      const rop = getComputedStyle(rn).opacity;
      assert(rop === "0.5", `the new rectangle's node computes opacity ${rop}, not 0.5`);

      return `Opacity 50 → o 0.5 and computed 0.5, undo → 1 (${report.join(", ")}); Shapes tool at 50 % drew a rect at 0.5 — ${ms(t0)}`;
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
