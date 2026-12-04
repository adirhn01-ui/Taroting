// E2E blocks for 0.9.6: cutout-tool. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (every
// runtime module the blocks drive is reached with `await import(...)`).
//
// Three blocks, each on its own TEMPORARY project of plain_3p.pdf, saved
// through ipc and opened in the PDF editor (the real load path):
//   pdf-cutout-drag-move   — the real Cut out button, a pointer drag over page
//     1's header: one history step, the piece selected with its eight handles
//     on screen at its corners and edges, its fill the page's white; a drag on
//     the piece moves it 120 px on screen while the fill stays; two undos give
//     the page back.
//   pdf-cutout-paste-page2 — a piece (written by hand) copied with Ctrl+C and
//     pasted with Ctrl+V onto page 2: a cut-out there, no new fill, and its
//     canvas holds the header's dark text once drawn.
//   pdf-cutout-fill-none   — a moved piece's Fill behind set to #123456
//     through the real colour button and picker: the spot paints that colour;
//     the real None button leaves the page showing there; one undo brings the
//     colour back.
// Each project is deleted in finally and the run ends on Home.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { PdfAnnot, ProjectFile } from "../core/types";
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

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type Box4 = readonly [number, number, number, number];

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
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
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

/** A page-space box's client rect (its four corners through the view). */
function regionRect(view: PdfView, key: string, b: Box4): Rect | null {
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

/** A mouse press-drag-release through client points, each event sent to the
 *  element under it (a real pointer's target). */
async function dragClient(view: PdfView, pts: readonly { x: number; y: number }[]): Promise<void> {
  const send = (type: string, c: { x: number; y: number }, buttons: number): void => {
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
  };
  send("pointerdown", pts[0]!, 1);
  for (let i = 1; i < pts.length; i++) {
    send("pointermove", pts[i]!, 1);
    await frames(1);
  }
  send("pointerup", pts[pts.length - 1]!, 0);
  await frames(2);
}
/** `n` evenly spaced client points from a to b. */
const line = (a: { x: number; y: number }, b: { x: number; y: number }, n = 8): { x: number; y: number }[] =>
  Array.from({ length: n + 1 }, (_, i) => ({ x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n }));

/** A chord pressed on the page (the shortcut listener is the window's). */
function chord(key: string, code: string): void {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true }));
}

/** Opt a mark node into hit testing for one probe (the layer opts out on purpose). */
function hitThrough(el: Element | null, x: number, y: number): Element | null {
  const e = el as SVGElement | null;
  const was = e?.style.pointerEvents ?? "";
  if (e) e.style.pointerEvents = "auto";
  try {
    return document.elementFromPoint(x, y);
  } finally {
    if (e) e.style.pointerEvents = was;
  }
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  let projectPath = "";

  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      // a colour picker left open by a failed block
      for (const b of $$(".cp .cp__done")) b.click();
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
      console.error("cut-out tool autotest: cleanup did not finish", e);
    }
  };

  /** A temporary project of plain_3p.pdf with `marks(src, pageIds)`, saved
   *  and opened in the PDF editor. */
  const openWith = async (name: string, marks: (src: string, pages: string[]) => Record<string, PdfAnnot[]>): Promise<{ d: PdfEditorDev; pages: string[]; src: string }> => {
    const path = `${fixturesDir}\\pdf\\plain_3p.pdf`;
    assert(await ipc.pathExists(path).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
    await backHome();
    const stat = await ipc.fileStat(path);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const base: ProjectFile = createPdfProject(name, { path, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(path) });
    const src = base.pdf!.sources[0]!.id;
    const pages = base.pdf!.pages.map((pg) => pg.id);
    const rec = Object.create(null) as Record<string, PdfAnnot[]>;
    for (const [k, v] of Object.entries(marks(src, pages))) rec[k] = v;
    projectPath = await ipc.tempProjectPath(name);
    await ipc.saveProject(projectPath, { ...base, pdf: { ...base.pdf!, annots: rec } });
    const prev = pdfEdDev();
    navigate({ view: "editor", projectPath, temp: true });
    const d = await until(
      () => {
        const x = pdfEdDev();
        return x && x !== prev && $(".pdfed") && x.session.project.name === name ? x : null;
      },
      8_000,
      () => `the PDF editor — ${onScreen()}`,
    );
    // page 1 painted and its mark layer up
    await until(() => d.view.overlay(pages[0]!) && rendered($(`#pdfed-stage .pdfv-page[data-key="${pages[0]}"] > canvas.pdfv-canvas`)), 5_000, () => "page 1 painted");
    return { d, pages, src };
  };

  const HEAD: Box4 = [50, 40, 220, 40];

  await test("pdf-cutout-drag-move", async () => {
    const t0 = performance.now();
    try {
      const { d, pages } = await openWith(`Autotest cut-out tool ${Date.now().toString(36)}`, () => ({}));
      const p1 = pages[0]!;
      d.view.reveal(p1, [...HEAD]);
      await frames(2);
      const start = steps(d.session);
      const empty = d.session.project.pdf!.annots[p1];

      // the real Cut out button
      const btn = await until(() => $<HTMLButtonElement>('.pdfmk-toolbar [data-tool="cutout"]'), 2_000, () => "the Cut out button");
      assert(btn.title.startsWith("Cut out"), `the Cut out button's title is "${btn.title}"`);
      btn.click();
      await frames(2);
      assert(d.ctx.tools.get().tool === "cutout", `the tool after the click is ${d.ctx.tools.get().tool}`);
      // the cut code loads when the tool is picked: the cross cursor says a press can cut
      await until(() => d.view.el.classList.contains("pdfmk-cur-cross"), 2_000, () => "the strip to wear the cross cursor (the cut code loaded)");

      // drag over page 1's header (a little past each corner of the region)
      const a = d.view.pageToClient(p1, HEAD[0], HEAD[1])!;
      const b = d.view.pageToClient(p1, HEAD[0] + HEAD[2], HEAD[1] + HEAD[3])!;
      await dragClient(d.view, line(a, b));
      const piece = await until(
        () => (d.session.project.pdf!.annots[p1] ?? []).find((m): m is Extract<PdfAnnot, { t: "cutout" }> => m.t === "cutout"),
        3_000,
        () => `a cut-out on page 1 (marks: ${JSON.stringify(d.session.project.pdf!.annots[p1] ?? [])})`,
      );
      await frames(2);
      assert(steps(d.session) === start + 1, `the cut made ${steps(d.session) - start} history steps`);
      const list = d.session.project.pdf!.annots[p1]!;
      const fill = list.find((m): m is Extract<PdfAnnot, { t: "cutfill" }> => m.t === "cutfill");
      assert(fill !== undefined && fill.of === piece.id, `no fill of the piece: ${JSON.stringify(list)}`);
      assert(fill!.c === "#ffffff", `the fill sampled ${fill!.c} on a white page`);
      assert(Math.abs(piece.w - HEAD[2]) < 2 && Math.abs(piece.h - HEAD[3]) < 2, `the piece is ${piece.w.toFixed(1)}x${piece.h.toFixed(1)} pt, the drag ${HEAD[2]}x${HEAD[3]}`);
      const sel = d.ctx.selection.get();
      assert(sel.length === 1 && sel[0]!.id === piece.id, `the selection is ${JSON.stringify(sel)}`);
      assert(d.ctx.tools.get().tool === "cutout", `the tool after the cut is ${d.ctx.tools.get().tool}`);

      // eight handles on screen at the piece's corners and edges
      const overlay = d.view.overlay(p1)!;
      const box = regionRect(d.view, p1, [piece.x, piece.y, piece.w, piece.h])!;
      const handles = $$<SVGElement>(".pdfmk-handle", overlay).filter((h) => h.getClientRects().length > 0);
      assert(handles.length === 8, `${handles.length} handles rendered`);
      const want = [
        [box.left, box.top], [box.left + box.width / 2, box.top], [box.right, box.top],
        [box.left, box.top + box.height / 2], [box.right, box.top + box.height / 2],
        [box.left, box.bottom], [box.left + box.width / 2, box.bottom], [box.right, box.bottom],
      ] as const;
      const centres = handles.map((h) => {
        const r = h.getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2] as const;
      });
      for (const [x, y] of want) {
        assert(centres.some(([cx, cy]) => Math.abs(cx - x) <= 2 && Math.abs(cy - y) <= 2), `no handle at ${x.toFixed(0)},${y.toFixed(0)} (piece ${fmt(box)}; handles ${centres.map(([cx, cy]) => `${cx.toFixed(0)},${cy.toFixed(0)}`).join(" ")})`);
      }

      // a drag on the piece moves it 120 px down; the fill stays
      const node = await until(() => overlay.querySelector<SVGElement>(`.pdfmk-cutout[data-id="${piece.id}"]`), 2_000, () => "the piece's node");
      const fillNode = overlay.querySelector<SVGElement>(`[data-id="${fill!.id}"]`);
      assert(fillNode !== null, "the fill draws no node");
      const r0 = node.getBoundingClientRect();
      const f0 = fillNode!.getBoundingClientRect();
      const c0 = { x: r0.left + r0.width / 2, y: r0.top + r0.height / 2 };
      await dragClient(d.view, line(c0, { x: c0.x, y: c0.y + 120 }));
      await until(() => steps(d.session) === start + 2, 2_000, () => `the move's step (${steps(d.session) - start} steps)`);
      await frames(2);
      const moved = await until(() => overlay.querySelector<SVGElement>(`.pdfmk-cutout[data-id="${piece.id}"]`), 2_000, () => "the moved piece's node");
      const r1 = moved.getBoundingClientRect();
      assert(Math.abs(r1.top - r0.top - 120) <= 1 && Math.abs(r1.left - r0.left) <= 1, `the piece went from ${fmt(r0)} to ${fmt(r1)} (wanted 120 px down)`);
      const f1 = overlay.querySelector<SVGElement>(`[data-id="${fill!.id}"]`)!.getBoundingClientRect();
      assert(Math.abs(f1.top - f0.top) <= 0.5 && Math.abs(f1.left - f0.left) <= 0.5, `the fill moved from ${fmt(f0)} to ${fmt(f1)}`);

      // two undos: the page as it was
      d.session.undo();
      d.session.undo();
      await frames(2);
      const after = d.session.project.pdf!.annots[p1];
      assert((after ?? []).length === (empty ?? []).length && steps(d.session) === start, `after two undos page 1 holds ${JSON.stringify(after ?? [])} (${steps(d.session) - start} steps)`);
      assert(overlay.querySelector(".pdfmk-cutout") === null, "a piece is still drawn after the undos");
      return `cut ${piece.w.toFixed(0)}x${piece.h.toFixed(0)} pt, 8 handles at ${fmt(box)}, moved 120 px with the fill in place, undone — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });

  await test("pdf-cutout-paste-page2", async () => {
    const t0 = performance.now();
    try {
      const { d, pages } = await openWith(`Autotest cut-out paste ${Date.now().toString(36)}`, (src, pg) => ({
        [pg[0]!]: [
          { id: "f1", t: "cutfill", x: HEAD[0], y: HEAD[1], w: HEAD[2], h: HEAD[3], of: "c1", c: "#ffffff" },
          { id: "c1", t: "cutout", x: HEAD[0], y: 400, w: HEAD[2], h: HEAD[3], src, page: 0, cut: [...HEAD] },
        ],
      }));
      const [p1, p2] = [pages[0]!, pages[1]!];
      d.ctx.selection.set([{ key: p1, id: "c1" }]);
      await frames(2);
      chord("c", "KeyC");
      d.view.scrollToPage(1);
      await until(() => d.view.state.get().current === 1, 3_000, () => `page 2 current (current ${d.view.state.get().current})`);
      await frames(2);
      chord("v", "KeyV");
      const pasted = await until(
        () => (d.session.project.pdf!.annots[p2] ?? []).find((m) => m.t === "cutout"),
        3_000,
        () => `a cut-out on page 2 (page 2 holds ${JSON.stringify(d.session.project.pdf!.annots[p2] ?? [])})`,
      );
      const all = Object.values(d.session.project.pdf!.annots).flat();
      assert((d.session.project.pdf!.annots[p2] ?? []).every((m) => m.t !== "cutfill"), "the paste brought a fill to page 2");
      assert(all.filter((m) => m.t === "cutfill").length === 1, `${all.filter((m) => m.t === "cutfill").length} fills in the document`);
      const sel = d.ctx.selection.get();
      assert(sel.length === 1 && sel[0]!.key === p2 && sel[0]!.id === pasted.id, `the selection after the paste is ${JSON.stringify(sel)}`);
      // its canvas holds the header's text once drawn
      const overlay = await until(() => d.view.overlay(p2), 3_000, () => "page 2's mark layer");
      const canvas = await until(
        () => {
          const c = overlay.querySelector<HTMLCanvasElement>(`[data-id="${pasted.id}"] canvas.pdfmk-cutout__canvas`);
          return c && rendered(c) && c.width > 0 && darkShare(c) > 0.01 ? c : null;
        },
        5_000,
        () => {
          const c = overlay.querySelector<HTMLCanvasElement>(`[data-id="${pasted.id}"] canvas.pdfmk-cutout__canvas`);
          return c ? `dark pixels in the pasted piece (${c.width}x${c.height}, ${(darkShare(c) * 100).toFixed(2)} % dark)` : `the pasted piece's canvas (node: ${describeEl(overlay.querySelector(`[data-id="${pasted.id}"]`))})`;
        },
      );
      return `pasted on page 2 without a fill, ${canvas.width}x${canvas.height} canvas ${(darkShare(canvas) * 100).toFixed(1)} % dark — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });

  await test("pdf-cutout-fill-none", async () => {
    const t0 = performance.now();
    try {
      const { d, pages } = await openWith(`Autotest cut-out fill ${Date.now().toString(36)}`, (src, pg) => ({
        [pg[0]!]: [
          { id: "f1", t: "cutfill", x: HEAD[0], y: HEAD[1], w: HEAD[2], h: HEAD[3], of: "c1", c: "#ffffff" },
          { id: "c1", t: "cutout", x: HEAD[0], y: 400, w: HEAD[2], h: HEAD[3], src, page: 0, cut: [...HEAD] },
        ],
      }));
      const p1 = pages[0]!;
      d.view.reveal(p1, [...HEAD]);
      d.ctx.selection.set([{ key: p1, id: "c1" }]);
      await frames(2);
      const overlay = await until(() => d.view.overlay(p1), 3_000, () => "page 1's mark layer");
      const fillRect = (): SVGElement | null => overlay.querySelector<SVGElement>('rect[data-id="f1"]');
      const spot = (): { x: number; y: number } => {
        const r = regionRect(d.view, p1, HEAD)!;
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      };

      // #123456 through the real colour button and picker
      const colorBtn = await until(
        () => $$<HTMLButtonElement>(".inspector .colorbtn").find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Fill behind")),
        2_000,
        () => `the Fill behind colour button (panel: ${$(".inspector .insp-header__name")?.textContent ?? "?"})`,
      );
      colorBtn.click();
      const hex = await until(() => $<HTMLInputElement>(".cp .cp__hex"), 2_000, () => "the colour picker's hex field");
      hex.value = "#123456";
      hex.dispatchEvent(new Event("input", { bubbles: true }));
      hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      $<HTMLButtonElement>(".cp .cp__done")?.click();
      await until(() => !$(".cp"), 2_000, () => "the picker closed");
      await until(() => (d.session.project.pdf!.annots[p1]!.find((m) => m.id === "f1") as { c?: string } | undefined)?.c === "#123456", 2_000, () => "the fill's colour #123456");
      await frames(2);
      const s0 = steps(d.session);

      // the spot paints the colour
      const c = spot();
      const hit = hitThrough(fillRect(), c.x, c.y);
      assert(hit !== null && hit === fillRect(), `the spot's centre shows ${describeEl(hit)}`);
      assert(getComputedStyle(hit!).fill === "rgb(18, 52, 86)", `the fill paints ${getComputedStyle(hit!).fill}`);

      // the real None button
      const none = await until(
        () => $$<HTMLButtonElement>('.inspector .pdfmk-swatches[aria-label="Fill behind"] button').find((b) => b.title === "None"),
        2_000,
        () => "the Fill behind None button",
      );
      none.click();
      await frames(2);
      assert(steps(d.session) === s0 + 1, `None made ${steps(d.session) - s0} steps`);
      assert(fillRect() === null, `a fill rect is still drawn: ${describeEl(fillRect())}`);
      const back = document.elementFromPoint(c.x, c.y);
      assert(back !== null && back.closest("[data-id]") === null, `the spot's centre now shows ${describeEl(back)}, not the page`);
      const r = regionRect(d.view, p1, HEAD)!;
      const painted = $$<SVGElement>("rect", overlay).filter((n) => {
        const b = n.getBoundingClientRect();
        return b.right > r.left && b.left < r.right && b.bottom > r.top && b.top < r.bottom && getComputedStyle(n).fill === "rgb(18, 52, 86)";
      });
      assert(painted.length === 0, `${painted.length} node(s) still paint #123456 over the spot`);

      // one undo: the colour is back
      d.session.undo();
      const again = await until(() => fillRect(), 2_000, () => "the fill drawn again after the undo");
      await frames(2);
      assert(getComputedStyle(again).fill === "rgb(18, 52, 86)", `after the undo the fill paints ${getComputedStyle(again).fill}`);
      return `#123456 picked and painted at the spot; None showed the page; undo brought it back — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });
}
