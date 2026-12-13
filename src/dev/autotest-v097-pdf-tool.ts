// E2E blocks for 0.9.7: Cut out shapes in the PDF editor. DEV-only: imported
// lazily by autotest-v097.ts; nothing under src/pdf is imported statically
// (every runtime module the blocks drive is reached with `await import(...)`).
//
// ONE temporary project of plain_3p.pdf is saved through ipc and opened in the
// PDF editor (the real load path) by the first block that needs it; the
// blocks after it reuse it and undo their own edits in finally:
//   pdf-cutout-shape-chooser   — the real Cut out button; the panel's four
//     rows read Rectangle, Ellipse, Lasso, Polygon; a real click on Lasso
//     checks it, its how-to shows, and Settings remembers "lasso".
//   pdf-cutout-ellipse-screen  — an ellipse cut by a pointer drag over page
//     1's top: one step, piece and fill carry { k: "ellipse" }; on the rendered
//     page the piece's box is hit at its centre and NOT 3 px inside its box
//     corner (the clip is applied); the fill path holds its centre and not that
//     corner; the piece's canvas holds dark text pixels.
//   pdf-cutout-lasso-polygon   — a 48-sample pointer lasso: a lasso outline of
//     3..150 points whose box is the drawn extent within 2 px; then four
//     Polygon clicks and Enter: a 4-point polygon; three clicks and Escape: no
//     step; two clicks, Backspace (taken), Escape: no step; a following "v"
//     still picks Select (no listener swallowed it).
//   pdf-cutout-shape-move-turn — page 3 turned 90 by the project, a polygon
//     piece written by hand in place, moved 120 px with a real drag and
//     squished by a side handle: the moved outline's centre hits the piece and
//     its box corner does not; the fill stays and holds the old centre.
//   pdf-cutout-shape-export-pixels — no editor: an ellipse piece moved and
//     squished 1.5 × 1 over a #ff00ff fill, through the app's own exportPdf;
//     pdf.js PAINTS the read-back file: text inside the ellipse, nothing in
//     the box's corner outside it (the "P" there in the source is clipped
//     away), magenta at the fill's centre, the page's own "P" in its corner.
//   pdf-cutout-shape-format    — Lasso picked in the open editor; then a
//     second project with an ellipse and a lasso piece (and fills) saved and
//     opened by the real load path: every outline comes back equal, the
//     invariants hold, and the reopened editor's chooser still shows Lasso.
// Every project is deleted in finally, the remembered shape is put back, and
// the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { errorDetail, ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { CutShape, CutShapeKind, PdfAnnot, PdfCutFill, PdfCutout, ProjectFile } from "../core/types";
import type { PdfEditorCtx, PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
}
interface Open {
  d: PdfEditorDev;
  pages: string[];
  src: string;
  path: string;
}

type Pt = { x: number; y: number };
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
/** Page space [x, y, w, h], points, y down. */
type Box = [number, number, number, number];

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });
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
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
}
const onScreen = (): string => ($(".pdfed") ? "PDF editor" : $(".home") ? "home" : $("#vw") ? "viewer" : "?");
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}
const fmt = (r: Rect): string => `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`;
/** History depth: the session's undo stack (no public count). */
const steps = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;
const marksOf = (d: PdfEditorDev, key: string): readonly PdfAnnot[] => d.session.project.pdf?.annots[key] ?? [];
const cutsOf = (d: PdfEditorDev, key: string): PdfCutout[] => marksOf(d, key).filter((m): m is PdfCutout => m.t === "cutout");

/** A page-space box's client rect (its four corners through the view). */
function regionRect(view: PdfView, key: string, b: Box): Rect | null {
  const pts = [
    view.pageToClient(key, b[0], b[1]),
    view.pageToClient(key, b[0] + b[2], b[1]),
    view.pageToClient(key, b[0], b[1] + b[3]),
    view.pageToClient(key, b[0] + b[2], b[1] + b[3]),
  ];
  if (pts.some((p) => p === null)) return null;
  const xs = pts.map((p) => p!.x);
  const ys = pts.map((p) => p!.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

/** A canvas's dark share (alpha over half, luminance under 80) through a small copy. */
function darkShare(src: HTMLCanvasElement): number {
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
  c.width = 0;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i + 3]! > 128 && 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]! < 80) n++;
  return n / (w * h);
}

/** One mouse event sent to the element under the point (a real pointer's target). */
function sendPointer(view: PdfView, type: string, c: Pt, buttons: number): void {
  const target = document.elementFromPoint(c.x, c.y) ?? view.el;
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
}
/** A press-drag-release, one frame per move (a move gesture paints per frame). */
async function dragClient(view: PdfView, pts: readonly Pt[]): Promise<void> {
  sendPointer(view, "pointerdown", pts[0]!, 1);
  for (let i = 1; i < pts.length; i++) {
    sendPointer(view, "pointermove", pts[i]!, 1);
    await frames(1);
  }
  sendPointer(view, "pointerup", pts[pts.length - 1]!, 0);
  await frames(2);
}
/** One click (press, release) where it lands. */
function clickAt(view: PdfView, c: Pt): void {
  sendPointer(view, "pointerdown", c, 1);
  sendPointer(view, "pointerup", c, 0);
}
/** `n` evenly spaced client points from a to b. */
const line = (a: Pt, b: Pt, n = 8): Pt[] => Array.from({ length: n + 1 }, (_, i) => ({ x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n }));
/** A key pressed with the page focused (window capture, then the shortcuts). */
function press(key: string, code: string, ctrl = false): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, code, ctrlKey: ctrl, bubbles: true, cancelable: true });
  document.body.dispatchEvent(e);
  return e;
}

/** Opt a mark node into hit testing for one probe (the layer opts out on purpose). */
function hitThrough(el: Element | null, c: Pt): Element | null {
  const e = el as SVGElement | null;
  const was = e?.style.pointerEvents ?? "";
  if (e) e.style.pointerEvents = "auto";
  try {
    return document.elementFromPoint(c.x, c.y);
  } finally {
    if (e) e.style.pointerEvents = was;
  }
}

/** The part of page 1 every cut here takes: the top of "Page 1 of 3" and the
 *  first lines under it. Its top-left corner, outside any ellipse or the
 *  polygon below, holds the "P" of "Page". Not square, not at 0. */
const CUT: Box = [55, 50, 260, 120];
/** A corner of an outline's box that lies outside the inscribed ellipse
 *  (and outside the pentagon below): u 0..0.08, v 0..0.15. */
const CORNER_UV: Box = [0, 0, 0.08, 0.15];
/** A pentagon in its box's unit square, and a point well inside it. */
const PENTAGON = [0.5, 0, 1, 0.4, 0.8, 1, 0.2, 1, 0, 0.4];
const PENTAGON_IN = { u: 0.5, v: 0.6 };

const inBox = (b: Box, u: number, v: number): Pt => ({ x: b[0] + u * b[2], y: b[1] + v * b[3] });

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const SRC = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const savedShape: CutShapeKind = settingsStore.get().cutShape;
  const made: string[] = [];
  let open: Open | null = null;

  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close], [data-close-btn], [data-continue]');
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("cut-out shapes autotest: cleanup did not finish", e);
    }
    open = null;
  };

  const baseProject = async (name: string): Promise<ProjectFile> => {
    assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
    const stat = await ipc.fileStat(SRC);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    return createPdfProject(name, { path: SRC, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(SRC) });
  };

  /** Save `p` as a temporary project and open it in the PDF editor. */
  const openProject = async (p: ProjectFile): Promise<Open> => {
    await backHome();
    const path = await ipc.tempProjectPath(p.name);
    made.push(path);
    await ipc.saveProject(path, p);
    const prev = pdfEdDev();
    navigate({ view: "editor", projectPath: path, temp: true });
    const d = await until(
      () => {
        const x = pdfEdDev();
        return x && x !== prev && $(".pdfed") && x.session.project.name === p.name ? x : null;
      },
      8_000,
      () => `the PDF editor — ${onScreen()}`,
    );
    const pages = d.session.project.pdf!.pages.map((pg) => pg.id);
    await until(() => d.view.overlay(pages[0]!) && rendered($(`#pdfed-stage .pdfv-page[data-key="${pages[0]}"] > canvas.pdfv-canvas`)), 5_000, () => "page 1 painted");
    open = { d, pages, src: d.session.project.pdf!.sources[0]!.id, path };
    return open;
  };
  /** The shared project, opened by the first block that needs it. */
  const shared = async (): Promise<Open> => {
    const o = open as Open | null;
    if (o && pdfEdDev() === o.d && $(".pdfed")) return o;
    return openProject(await baseProject(`Autotest cut shapes ${Date.now().toString(36)}`));
  };
  /** Back to the state a block found: its steps undone, Select, nothing selected. */
  const tidy = async (o: Open | null, start: number): Promise<void> => {
    if (!o || pdfEdDev() !== o.d) return;
    try {
      for (const b of $$(".modal-backdrop")) b.remove();
      press("Escape", "Escape"); // an open polygon, if a block failed with one
      for (let i = 0; i < 20 && steps(o.d.session) > start; i++) o.d.session.undo();
      o.d.ctx.selection.set([]);
      o.d.ctx.tools.update((s) => ({ ...s, tool: "select" }));
      await frames(2);
    } catch (e) {
      console.error("cut-out shapes autotest: tidy did not finish", e);
    }
  };
  /** Cut out with `shape`, picked as the button and Settings would; ready once
   *  the cross cursor says a press can cut. */
  const cutWith = async (d: PdfEditorDev, shape: CutShapeKind): Promise<void> => {
    d.ctx.tools.update((s) => ({ ...s, tool: "cutout", cutShape: shape }));
    await frames(2);
    await until(() => d.view.el.classList.contains("pdfmk-cur-cross"), 2_000, () => "the cross cursor (the cut code loaded)");
  };
  /** The real Cut out button clicked; the chooser's four rows once shown. */
  const chooserRows = async (): Promise<HTMLButtonElement[]> => {
    const btn = await until(() => $<HTMLButtonElement>('.pdfmk-toolbar [data-tool="cutout"]'), 2_000, () => "the Cut out button");
    btn.click();
    await frames(2);
    return until(
      () => {
        const rows = $$<HTMLButtonElement>(".inspector .cut-shape .ink-preset");
        return rows.length === 4 && rows.every(rendered) ? rows : null;
      },
      3_000,
      () => `the shape chooser's four rows (panel: ${$(".inspector .insp-header__name")?.textContent ?? "?"})`,
    );
  };
  const pieceNode = (o: Open, key: string, id: string): SVGElement | null => o.d.view.overlay(key)?.querySelector<SVGElement>(`.pdfmk-cutout[data-id="${id}"]`) ?? null;
  /** The piece's node once drawn with its clip (the outline code loaded). */
  const clippedNode = (o: Open, key: string, id: string): Promise<SVGElement> =>
    until(
      () => {
        const n = pieceNode(o, key, id);
        const box = n?.querySelector<HTMLElement>(".pdfmk-cutout__box");
        return n && box && box.style.clipPath.startsWith("path(") ? n : null;
      },
      3_000,
      () => `piece ${id} drawn with its outline clip (node: ${describeEl(pieceNode(o, key, id))})`,
    );
  /** Does a client point show this piece (its pointer events on for the probe)? */
  const shows = (node: SVGElement, c: Pt): { yes: boolean; got: Element | null } => {
    const box = node.querySelector(".pdfmk-cutout__box");
    const got = hitThrough(node, c);
    return { yes: !!got && !!box && got.closest(".pdfmk-cutout__box") === box, got };
  };

  try {
    await test("pdf-cutout-shape-chooser", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        start = steps(o.d.session);
        const rows = await chooserRows();
        assert(o.d.ctx.tools.get().tool === "cutout", `the tool after the click is ${o.d.ctx.tools.get().tool}`);
        const labels = rows.map((r) => r.getAttribute("aria-label"));
        assert(labels.join(",") === "Rectangle,Ellipse,Lasso,Polygon", `the rows read ${labels.join(", ")}`);
        // the real click on Lasso
        rows[2]!.click();
        await frames(2);
        const now = $$<HTMLButtonElement>(".inspector .cut-shape .ink-preset");
        const checked = now.map((r) => r.getAttribute("aria-checked")).join(",");
        assert(checked === "false,false,true,false", `after the click the rows are checked ${checked}`);
        const { CUT_SHAPE_CHOICES } = await import("../image/ink/cut-shape-panel");
        const how = CUT_SHAPE_CHOICES.find((c) => c.id === "lasso")!.how;
        const notes = $$(".inspector .insp-note").filter(rendered).map((n) => n.textContent);
        assert(notes[0] === how, `the first note reads "${notes[0]}", not Lasso's how-to`);
        assert(o.d.ctx.tools.get().cutShape === "lasso", `the tool's shape is ${o.d.ctx.tools.get().cutShape}`);
        await until(() => settingsStore.get().cutShape === "lasso", 2_000, () => `Settings.cutShape "lasso" (it is ${settingsStore.get().cutShape})`);
        return `four rows, Lasso picked by a real click, its how-to shown, Settings remembers it — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    await test("pdf-cutout-ellipse-screen", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages } = o;
        const p1 = pages[0]!;
        start = steps(d.session);
        d.view.reveal(p1, [...CUT]);
        await frames(2);
        await cutWith(d, "ellipse");
        const a = d.view.pageToClient(p1, CUT[0], CUT[1])!;
        const b = d.view.pageToClient(p1, CUT[0] + CUT[2], CUT[1] + CUT[3])!;
        await dragClient(d.view, line(a, b));
        const piece = await until(() => cutsOf(d, p1)[0], 3_000, () => `a cut-out on page 1 (marks: ${JSON.stringify(marksOf(d, p1))})`);
        await frames(2);
        assert(steps(d.session) === start + 1, `the cut made ${steps(d.session) - start} history steps`);
        assert(piece.shape?.k === "ellipse", `the piece's outline is ${JSON.stringify(piece.shape)}`);
        const fill = marksOf(d, p1).find((m): m is PdfCutFill => m.t === "cutfill" && m.of === piece.id);
        assert(fill !== undefined && fill.shape?.k === "ellipse", `the fill is ${JSON.stringify(fill)}`);
        assert(Math.abs(piece.x - CUT[0]) < 2 && Math.abs(piece.y - CUT[1]) < 2 && Math.abs(piece.w - CUT[2]) < 2 && Math.abs(piece.h - CUT[3]) < 2, `the piece's box is ${[piece.x, piece.y, piece.w, piece.h].map((v) => v.toFixed(1)).join(", ")}`);

        // the rendered page: the piece shows at its centre, not in its box's corner
        const node = await clippedNode(o, p1, piece.id);
        const box: Box = [piece.x, piece.y, piece.w, piece.h];
        const rect = regionRect(d.view, p1, box)!;
        const centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        const corner = { x: rect.left + 3, y: rect.top + 3 };
        const atCentre = shows(node, centre);
        assert(atCentre.yes, `the piece's centre ${Math.round(centre.x)},${Math.round(centre.y)} shows ${describeEl(atCentre.got)}`);
        const atCorner = shows(node, corner);
        assert(!atCorner.yes, `3 px inside the box's corner (piece ${fmt(rect)}) still shows the piece: the clip is not applied`);
        // the fill covers its ellipse, not its box
        const fillNode = await until(() => d.view.overlay(p1)?.querySelector<SVGGeometryElement>(`path[data-id="${fill!.id}"]`), 2_000, () => "the fill's path");
        const fc = inBox([fill!.x, fill!.y, fill!.w, fill!.h], 0.5, 0.5);
        assert(fillNode.isPointInFill(new DOMPoint(fc.x, fc.y)), "the fill's path does not hold its centre");
        assert(!fillNode.isPointInFill(new DOMPoint(fill!.x + 2, fill!.y + 2)), "the fill's path holds its box corner");
        // the piece's canvas holds the page's dark text
        const canvas = await until(
          () => {
            const c = node.querySelector<HTMLCanvasElement>("canvas.pdfmk-cutout__canvas");
            return c && c.width > 0 && darkShare(c) > 0.01 ? c : null;
          },
          5_000,
          () => "dark text pixels in the piece's canvas",
        );
        return `ellipse ${piece.w.toFixed(0)}x${piece.h.toFixed(0)} pt in one step; centre shows the piece, corner does not; fill is the ellipse; canvas ${(darkShare(canvas) * 100).toFixed(1)} % dark — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    await test("pdf-cutout-lasso-polygon", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages } = o;
        const p1 = pages[0]!;
        start = steps(d.session);
        const { cutShapePoints } = await import("../core/cut-shape");
        d.view.reveal(p1, [CUT[0], CUT[1], CUT[2], 320]);
        await frames(2);

        // a lasso of 48 pointer samples round the top of the page
        await cutWith(d, "lasso");
        const c = d.view.pageToClient(p1, CUT[0] + CUT[2] / 2, CUT[1] + CUT[3] / 2)!;
        const r = regionRect(d.view, p1, CUT)!;
        const rx = r.width / 2;
        const ry = r.height / 2;
        const ring: Pt[] = Array.from({ length: 48 }, (_, i) => ({ x: c.x + rx * Math.cos((i / 48) * 2 * Math.PI), y: c.y + ry * Math.sin((i / 48) * 2 * Math.PI) }));
        sendPointer(d.view, "pointerdown", ring[0]!, 1);
        for (const p of ring.slice(1)) sendPointer(d.view, "pointermove", p, 1);
        sendPointer(d.view, "pointerup", ring[ring.length - 1]!, 0);
        const lasso = await until(() => cutsOf(d, p1).find((m) => m.shape?.k === "lasso"), 3_000, () => `a lasso piece (marks: ${JSON.stringify(marksOf(d, p1)).slice(0, 300)})`);
        const n = cutShapePoints(lasso.shape);
        assert(n >= 3 && n <= 150, `the lasso keeps ${n} points`);
        const lr = regionRect(d.view, p1, [lasso.x, lasso.y, lasso.w, lasso.h])!;
        const xs = ring.map((p) => p.x);
        const ys = ring.map((p) => p.y);
        const off = Math.max(Math.abs(lr.left - Math.min(...xs)), Math.abs(lr.right - Math.max(...xs)), Math.abs(lr.top - Math.min(...ys)), Math.abs(lr.bottom - Math.max(...ys)));
        assert(off <= 2, `the lasso's box ${fmt(lr)} is ${off.toFixed(1)} px off what was drawn`);
        assert(steps(d.session) === start + 1, `the lasso made ${steps(d.session) - start} steps`);

        // a polygon: four clicks on the empty part of the page, then Enter
        await cutWith(d, "polygon");
        const q = (x: number, y: number): Pt => d.view.pageToClient(p1, x, y)!;
        const quad = [q(100, 250), q(400, 260), q(380, 350), q(120, 340)];
        for (const p of quad) clickAt(d.view, p);
        await frames(1);
        assert(steps(d.session) === start + 1, "a polygon landed before it was closed");
        const enter = press("Enter", "Enter");
        assert(enter.defaultPrevented, "Enter was not taken by the open polygon");
        const poly = await until(() => cutsOf(d, p1).find((m) => m.shape?.k === "polygon"), 3_000, () => "a polygon piece after Enter");
        assert(cutShapePoints(poly.shape) === 4, `the polygon has ${cutShapePoints(poly.shape)} corners`);
        const after = steps(d.session);
        assert(after === start + 2, `the polygon made ${after - start - 1} steps`);

        // three clicks, then Escape: nothing
        for (const p of [q(100, 450), q(300, 450), q(200, 550)]) clickAt(d.view, p);
        await frames(1);
        assert(!!d.view.overlay(p1)?.querySelector(".pdfmk-marquee"), "an open polygon draws no outline");
        press("Escape", "Escape");
        await frames(2);
        assert(steps(d.session) === after, "Escape on an open polygon made a step");
        assert(!d.view.overlay(p1)?.querySelector(".pdfmk-marquee"), "the dropped polygon is still drawn");
        // two clicks, Backspace takes one back, Escape drops the rest
        for (const p of [q(100, 450), q(300, 450)]) clickAt(d.view, p);
        const bs = press("Backspace", "Backspace");
        assert(bs.defaultPrevented, "Backspace was not taken by the open polygon");
        press("Escape", "Escape");
        await frames(2);
        assert(steps(d.session) === after, "Backspace / Escape made a step");
        // nothing is left listening: the next key is the editor's again
        press("v", "KeyV");
        await until(() => d.ctx.tools.get().tool === "select", 2_000, () => `"v" to pick Select (tool is ${d.ctx.tools.get().tool})`);
        return `lasso of 48 samples kept ${n} points, box ${off.toFixed(1)} px off; 4-corner polygon by Enter; Escape and Backspace cut nothing; "v" picks Select — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    await test("pdf-cutout-shape-move-turn", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages, src } = o;
        const p3 = pages[2]!;
        start = steps(d.session);
        const { encodeOutline } = await import("../core/cut-outline");
        const shape: CutShape = { k: "polygon", p: encodeOutline(new Float64Array(PENTAGON), PENTAGON.length / 2) };
        const pg3 = d.session.project.pdf!.pages[2]!;
        const piece: PdfCutout = { id: "e2e-pentagon", t: "cutout", x: CUT[0], y: CUT[1], w: CUT[2], h: CUT[3], src, page: pg3.page, cut: [...CUT], shape };
        const fill: PdfCutFill = { id: "e2e-pentagon-fill", t: "cutfill", x: CUT[0], y: CUT[1], w: CUT[2], h: CUT[3], of: piece.id, c: "#ffffff", shape };
        // page 3 shown turned 90 (the project's turn), the cut written in place
        d.session.commit((p) => ({
          ...p,
          pdf: {
            ...p.pdf!,
            pages: p.pdf!.pages.map((pg) => (pg.id === p3 ? { ...pg, rotate: 90 as const } : pg)),
            annots: { ...p.pdf!.annots, [p3]: [fill, piece] },
          },
        }));
        assert(steps(d.session) === start + 1, "the hand-written cut did not land");
        d.view.reveal(p3, [...CUT]);
        await frames(2);
        await cutWith(d, "rect");
        const node0 = await clippedNode(o, p3, piece.id);
        const centreOf = (a: PdfCutout): Pt => d.view.pageToClient(p3, a.x + PENTAGON_IN.u * a.w, a.y + PENTAGON_IN.v * a.h)!;
        const cornerOf = (a: PdfCutout): Pt => {
          const pt = inBox([a.x, a.y, a.w, a.h], 0.02, 0.02);
          return d.view.pageToClient(p3, pt.x, pt.y)!;
        };
        const c0 = centreOf(piece);
        assert(shows(node0, c0).yes, "before the move the pentagon's inside does not show the piece");

        // a real drag from inside the outline moves it 120 px toward the page's middle
        const mid = d.view.pageToClient(p3, 297, 421)!;
        const dx = mid.x < c0.x ? -120 : 120;
        await dragClient(d.view, line(c0, { x: c0.x + dx, y: c0.y }));
        await until(() => steps(d.session) === start + 2, 2_000, () => `the move's step (${steps(d.session) - start} steps)`);
        await frames(2);
        const moved = cutsOf(d, p3).find((m) => m.id === piece.id)!;
        const c1 = centreOf(moved);
        assert(Math.abs(c1.x - c0.x - dx) <= 2 && Math.abs(c1.y - c0.y) <= 2, `the outline's centre went from ${Math.round(c0.x)},${Math.round(c0.y)} to ${Math.round(c1.x)},${Math.round(c1.y)} (wanted ${dx} px across)`);
        const node1 = await clippedNode(o, p3, piece.id);
        const hit1 = shows(node1, c1);
        assert(hit1.yes, `the moved outline's centre shows ${describeEl(hit1.got)}`);
        assert(!shows(node1, cornerOf(moved)).yes, "the moved piece's box corner shows the piece");

        // a side handle squishes it
        const sel = d.ctx.selection.get();
        assert(sel.length === 1 && sel[0]!.id === piece.id, `the selection after the move is ${JSON.stringify(sel)}`);
        const r1 = regionRect(d.view, p3, [moved.x, moved.y, moved.w, moved.h])!;
        const side = { x: r1.left + r1.width / 2, y: r1.bottom };
        const handle = await until(
          () =>
            $$<SVGElement>(".pdfmk-handle", d.view.overlay(p3)!).find((h) => {
              const b = h.getBoundingClientRect();
              return b.width > 0 && Math.abs(b.left + b.width / 2 - side.x) <= 2 && Math.abs(b.top + b.height / 2 - side.y) <= 2;
            }),
          2_000,
          () => `a handle at the middle of the box's lower edge ${Math.round(side.x)},${Math.round(side.y)} (piece ${fmt(r1)})`,
        );
        const hb = handle.getBoundingClientRect();
        const h0 = { x: hb.left + hb.width / 2, y: hb.top + hb.height / 2 };
        await dragClient(d.view, line(h0, { x: h0.x, y: h0.y + 60 }, 4));
        await until(() => steps(d.session) === start + 3, 2_000, () => `the squish's step (${steps(d.session) - start} steps)`);
        await frames(2);
        const squished = cutsOf(d, p3).find((m) => m.id === piece.id)!;
        const before = moved.w / moved.h;
        const now = squished.w / squished.h;
        assert(Math.abs(now / before - 1) > 0.05, `the side handle kept the proportions (${before.toFixed(3)} → ${now.toFixed(3)})`);
        assert(squished.shape === shape || JSON.stringify(squished.shape) === JSON.stringify(shape), "the squish changed the outline");
        const node2 = await clippedNode(o, p3, piece.id);
        const hit2 = shows(node2, centreOf(squished));
        assert(hit2.yes, `the squished outline's centre shows ${describeEl(hit2.got)}`);
        assert(!shows(node2, cornerOf(squished)).yes, "the squished piece's box corner shows the piece");

        // the fill stayed, and its outline still holds the old centre
        const f = marksOf(d, p3).find((m) => m.id === fill.id);
        assert(JSON.stringify(f) === JSON.stringify(fill), `the fill changed: ${JSON.stringify(f)}`);
        const fillNode = d.view.overlay(p3)?.querySelector<SVGGeometryElement>(`path[data-id="${fill.id}"]`) ?? null;
        assert(fillNode !== null, `the fill draws ${describeEl(d.view.overlay(p3)?.querySelector(`[data-id="${fill.id}"]`) ?? null)}, not a path`);
        const fc = inBox(CUT, PENTAGON_IN.u, PENTAGON_IN.v);
        assert(fillNode!.isPointInFill(new DOMPoint(fc.x, fc.y)), "the fill's outline does not hold the old centre");
        return `pentagon on a turned page moved ${dx} px and squished ${before.toFixed(2)} → ${now.toFixed(2)}; outline hit, box corner missed; fill in place — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    await test("pdf-cutout-shape-export-pixels", async () => {
      const t0 = performance.now();
      let out = "";
      let written = "";
      let doc: { destroy(): Promise<void> } | null = null;
      try {
        const base = await baseProject("Autotest cut shapes export");
        const { addCutout } = await import("../pdf/model");
        const p1 = base.pdf!.pages[0]!;
        const ellipse: CutShape = { k: "ellipse" };
        // the piece moved down to the empty part of the page and squished 1.5 × 1
        const TARGET: Box = [60, 420, CUT[2] * 1.5, CUT[3]];
        const piece: PdfCutout = { id: "e2e-ell", t: "cutout", x: TARGET[0], y: TARGET[1], w: TARGET[2], h: TARGET[3], src: base.pdf!.sources[0]!.id, page: p1.page, cut: [...CUT], shape: ellipse };
        const fill: PdfCutFill = { id: "e2e-ell-fill", t: "cutfill", x: CUT[0], y: CUT[1], w: CUT[2], h: CUT[3], of: piece.id, c: "#ff00ff", shape: ellipse };
        const project = addCutout(base, p1.id, piece, fill);
        assert(project !== base, "addCutout refused the cut");

        const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
        assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
        out = `${dir}\\autotest-cut-shapes-${Date.now().toString(36)}.pdf`;
        const { exportPdf } = await import("../pdf/export/export");
        const res = await within(exportPdf(project, { flattenMarks: false, flattenForms: false }, out), 8_000, "the export").catch((e: unknown) => {
          throw new Error(`export failed: ${errorDetail(e).message}`);
        });
        written = res.path;

        const { openPdf } = await import("../pdf/view");
        const opened = await within(openPdf("autotest-cut-shapes-export", res.path), 5_000, "pdf.js to open the export");
        doc = opened;
        const proxy = opened.doc as { getPage(n: number): Promise<{ getViewport(o: { scale: number }): { width: number; height: number }; render(o: Record<string, unknown>): { promise: Promise<void> }; cleanup(): void }> };
        const page = await proxy.getPage(1);
        const K = 2;
        let px: Uint8ClampedArray;
        let W = 0;
        let H = 0;
        try {
          const vp = page.getViewport({ scale: K });
          const c = document.createElement("canvas");
          W = c.width = Math.ceil(vp.width);
          H = c.height = Math.ceil(vp.height);
          try {
            await within(page.render({ canvas: c, viewport: vp, background: "#ffffff" }).promise, 5_000, "pdf.js to paint page 1");
            px = c.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
          } finally {
            c.width = 0;
            c.height = 0;
          }
        } finally {
          page.cleanup();
        }
        const at = (x: number, y: number): [number, number, number] => {
          const i = (Math.min(H - 1, Math.max(0, Math.round(y * K))) * W + Math.min(W - 1, Math.max(0, Math.round(x * K)))) * 4;
          return [px![i]!, px![i + 1]!, px![i + 2]!];
        };
        const dark = (c: [number, number, number]): boolean => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] < 80;
        const magenta = (c: [number, number, number]): boolean => c[0] > 200 && c[1] < 80 && c[2] > 200;
        const white = (c: [number, number, number]): boolean => c[0] > 230 && c[1] > 230 && c[2] > 230;
        /** dark / magenta pixels of the device pixels whose centre is in box b (page space), optionally only inside (or outside) its ellipse */
        const count = (b: Box, where: "all" | "in" | "out"): { dark: number; magenta: number; total: number } => {
          const r = { dark: 0, magenta: 0, total: 0 };
          for (let y = Math.ceil(b[1] * K); y < Math.floor((b[1] + b[3]) * K); y++) {
            for (let x = Math.ceil(b[0] * K); x < Math.floor((b[0] + b[2]) * K); x++) {
              const u = (x / K - b[0]) / b[2] - 0.5;
              const v = (y / K - b[1]) / b[3] - 0.5;
              const inside = u * u + v * v < 0.25 * 0.92; // a hair inside the edge (antialiasing)
              if (where === "in" && !inside) continue;
              if (where === "out" && (u * u + v * v) < 0.25 * 1.08) continue;
              const c = at(x / K, y / K);
              r.total++;
              if (dark(c)) r.dark++;
              if (magenta(c)) r.magenta++;
            }
          }
          return r;
        };
        const corner = (b: Box): Box => [b[0] + CORNER_UV[0] * b[2] + 0.5, b[1] + CORNER_UV[1] * b[3] + 0.5, CORNER_UV[2] * b[2] - 1, CORNER_UV[3] * b[3] - 1];
        const inPiece = count(TARGET, "in");
        assert(inPiece.dark > inPiece.total * 0.005, `inside the piece's ellipse ${inPiece.dark} of ${inPiece.total} px are dark: the page was not drawn there`);
        const pieceCorner = count(corner(TARGET), "all");
        assert(pieceCorner.total > 0 && pieceCorner.dark === 0 && pieceCorner.magenta === 0, `the piece's box corner paints ${pieceCorner.dark} dark and ${pieceCorner.magenta} magenta px of ${pieceCorner.total}: the outline does not clip it`);
        const c2 = at(TARGET[0] + 2, TARGET[1] + 2);
        assert(white(c2), `2 pt inside the piece's box corner paints rgb(${c2.join(", ")}), not the page's white`);
        const fillCentre = at(CUT[0] + CUT[2] / 2, CUT[1] + CUT[3] / 2);
        assert(magenta(fillCentre), `the fill's centre paints rgb(${fillCentre.join(", ")}), not #ff00ff`);
        const f2 = at(CUT[0] + 2, CUT[1] + 2);
        assert(!magenta(f2), "2 pt inside the fill's box corner paints magenta: the fill covers its box, not its outline");
        const fillCorner = count(corner(CUT), "all");
        assert(fillCorner.dark > 0 && fillCorner.magenta === 0, `the fill's box corner paints ${fillCorner.dark} dark and ${fillCorner.magenta} magenta px: the page's own "P" should show there`);
        return `${res.bytes} bytes; inside the ellipse ${inPiece.dark}/${inPiece.total} dark, its box corner 0/${pieceCorner.total}; fill centre magenta, its corner shows the page (${fillCorner.dark} dark px) — ${ms(t0)}`;
      } finally {
        if (doc) await doc.destroy().catch(() => {});
        if (out) await removeTestFile(out).catch(() => {});
        if (written && written !== out) await removeTestFile(written).catch(() => {});
      }
    });

    await test("pdf-scrollbar-press-draws-nothing", async () => {
      const t0 = performance.now();
      const o = await shared();
      const { d } = o;
      const key = o.pages[0]!;
      const el = d.view.el;
      const start = steps(d.session);
      const before = d.view.state.get();
      try {
        // Zoomed until the page is wider than the strip, so the bar under the
        // pages exists, and scrolled so page 1 runs behind it.
        d.view.setZoom(Math.max(before.zoom * 2.5, 2.2));
        await until(() => el.scrollWidth > el.clientWidth + 40, 3_000, () => `a page wider than the strip (content ${el.scrollWidth}, box ${el.clientWidth})`);
        el.scrollTop = 120;
        el.scrollLeft = Math.round((el.scrollWidth - el.clientWidth) / 2);
        await frames(3);
        const r = el.getBoundingClientRect();
        const boxBottom = r.top + el.clientTop + el.clientHeight;
        const barHeight = r.bottom - boxBottom;
        assert(barHeight >= 6, `the strip shows no bar under the pages (${barHeight} px below its client box)`);
        const x = Math.round(r.left + el.clientLeft + el.clientWidth / 2);
        const onBar: Pt = { x, y: boxBottom + barHeight / 2 };
        const onPage: Pt = { x, y: boxBottom - 10 };
        // what a real press would meet: the strip itself on the bar, and page
        // 1 both just above it and (by the page maths) behind it
        const under = document.elementFromPoint(onBar.x, onBar.y);
        assert(under === el, `the point on the bar is ${describeEl(under)}, not the strip`);
        assert(d.view.clientToPage(onPage.x, onPage.y)?.key === key, "page 1 is not just above the bar");
        const behind = d.view.clientToPageOf(key, onBar.x, onBar.y);
        const above = d.view.clientToPageOf(key, onPage.x, onPage.y);
        assert(!!behind && !!above && behind.y > above.y && behind.y < 700, `page 1 does not run behind the bar (${JSON.stringify(behind)})`);
        assert(!d.view.inView(onBar.x, onBar.y) && d.view.clientToPage(onBar.x, onBar.y) === null, "the view calls the bar a place where pages show");

        d.ctx.tools.update((s) => ({ ...s, tool: "pen" }));
        await frames(2);
        const count = marksOf(d, key).length;
        const drag = async (from: Pt): Promise<boolean> => {
          const down = new PointerEvent("pointerdown", {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: from.x,
            clientY: from.y,
            button: 0,
            buttons: 1,
            pointerId: 1,
            pointerType: "mouse",
            isPrimary: true,
          });
          (document.elementFromPoint(from.x, from.y) ?? el).dispatchEvent(down);
          for (const c of line({ x: from.x + 20, y: from.y - 40 }, { x: from.x + 140, y: from.y - 200 }, 6)) {
            sendPointer(d.view, "pointermove", c, 1);
            await frames(1);
          }
          sendPointer(d.view, "pointerup", { x: from.x + 140, y: from.y - 200 }, 0);
          await frames(2);
          return down.defaultPrevented;
        };
        // the press on the bar, then a drag up over the page, as in the report
        const took = await drag(onBar);
        assert(!took, "the tools took the press on the bar");
        assert(marksOf(d, key).length === count, `a press on the bar drew: ${marksOf(d, key).length - count} new mark(s)`);
        assert(steps(d.session) === start, "a press on the bar made a history step");
        // the control: the same drag from ten pixels higher is a line
        const tookPage = await drag(onPage);
        assert(tookPage, "the tools did not take the press on the page");
        const added = marksOf(d, key).slice(count);
        assert(added.length === 1 && added[0]!.t === "ink", `the press on the page drew ${added.map((m) => m.t).join(",") || "nothing"}`);
        assert(steps(d.session) === start + 1, "the line on the page is not one history step");
        return `the bar under the pages (${Math.round(barHeight)} px, the strip's own) keeps its press with the Brush in hand: no mark, no step; ten pixels higher the same drag is one line — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
        if (before.fit) d.view.fit(before.fit);
        else d.view.setZoom(before.zoom);
        el.scrollLeft = 0;
        d.view.scrollToPage(0);
        await frames(2);
      }
    });

    await test("pdf-cutout-shape-format", async () => {
      const t0 = performance.now();
      // Lasso picked through the real chooser in the editor that is open now
      const a = await shared();
      const rows = await chooserRows();
      rows[2]!.click();
      await frames(2);
      await until(() => settingsStore.get().cutShape === "lasso", 2_000, () => `Settings.cutShape "lasso" (it is ${settingsStore.get().cutShape})`);
      void a;

      // a second project, written by hand, saved and opened by the real load path
      const base = await baseProject(`Autotest cut shapes format ${Date.now().toString(36)}`);
      const { encodeOutline } = await import("../core/cut-outline");
      const { checkPdfInvariants } = await import("../core/pdf-sanitize");
      const { sameCutShape } = await import("../core/cut-shape");
      const ring = new Float64Array(48);
      for (let i = 0; i < 24; i++) {
        ring[i * 2] = 0.5 + 0.5 * Math.cos((i / 24) * 2 * Math.PI);
        ring[i * 2 + 1] = 0.5 + 0.5 * Math.sin((i / 24) * 2 * Math.PI);
      }
      const ellipse: CutShape = { k: "ellipse" };
      const lasso: CutShape = { k: "lasso", p: encodeOutline(ring, 24) };
      const src = base.pdf!.sources[0]!.id;
      const [p1, p2] = [base.pdf!.pages[0]!, base.pdf!.pages[1]!];
      const written: PdfAnnot[] = [
        { id: "fe", t: "cutfill", x: 55, y: 50, w: 260, h: 120, of: "ce", c: "#fafafa", shape: ellipse },
        { id: "ce", t: "cutout", x: 70, y: 420, w: 260, h: 120, src, page: p1.page, cut: [55, 50, 260, 120], shape: ellipse },
        { id: "fl", t: "cutfill", x: 60, y: 200, w: 180, h: 90, of: "cl", shape: lasso },
        { id: "cl", t: "cutout", x: 300, y: 600, w: 120, h: 180, src, page: p1.page, cut: [60, 200, 180, 90], r: 90, shape: lasso },
      ];
      const proj: ProjectFile = { ...base, pdf: { ...base.pdf!, annots: { [p1.id]: written.slice(0, 2), [p2.id]: written.slice(2) } } };
      const b = await openProject(proj);
      const loaded = Object.values(b.d.session.project.pdf!.annots).flat();
      for (const w of written) {
        const got = loaded.find((m) => m.id === w.id) as { shape?: CutShape } | undefined;
        const want = (w as { shape?: CutShape }).shape;
        assert(got !== undefined, `mark ${w.id} did not load`);
        assert(sameCutShape(got!.shape, want), `mark ${w.id} came back with outline ${JSON.stringify(got!.shape)}, not ${JSON.stringify(want)}`);
      }
      const errors = checkPdfInvariants(b.d.session.project);
      assert(errors.length === 0, `the loaded project breaks the invariants: ${errors.join("; ")}`);
      // the outlines are drawn, not their boxes
      b.d.view.reveal(b.pages[0]!, [70, 420, 260, 120]);
      await frames(2);
      await clippedNode(b, b.pages[0]!, "ce");
      // the reopened editor still cuts with Lasso
      assert(b.d.ctx.tools.get().cutShape === "lasso", `the reopened editor's shape is ${b.d.ctx.tools.get().cutShape}`);
      const again = await chooserRows();
      const checked = again.map((r) => r.getAttribute("aria-checked")).join(",");
      assert(checked === "false,false,true,false", `the reopened chooser shows ${checked}`);
      return `ellipse and lasso (piece + fill) back equal after a save and an open, invariants clean, clip drawn; Lasso still picked after the reopen — ${ms(t0)}`;
    });
  } finally {
    closeMenu();
    await backHome();
    for (const p of made) await ipc.deleteProject(p).catch(() => {});
    if (settingsStore.get().cutShape !== savedShape) await updateSettings({ cutShape: savedShape }).catch(() => {});
  }
}
