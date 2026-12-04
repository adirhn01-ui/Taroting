// E2E blocks for 0.9.7: Elements in the PDF editor. DEV-only: imported
// lazily by autotest-v097.ts; nothing under src/pdf is imported statically
// (every runtime module the blocks drive is reached with `await import(...)`).
//
// ONE temporary project of plain_3p.pdf is saved through ipc and opened in the
// PDF editor (the real load path) by the first block; the blocks after it
// reuse it and undo their own edits in finally:
//   pdf-elements-cut-keeps     — a pointer lasso on page 1: the shelf, the
//     right-hand panel's last section, shows ONE tile "Lasso, page 1"; the
//     piece deleted with the Delete key leaves the tile; undoing both steps
//     empties the shelf (its empty line shows) and the project is as before.
//   pdf-elements-removed-page  — a rectangle cut of page 1's title, then page
//     1 deleted: the tile says "from a removed page"; a real click on it lands
//     a piece in the middle of the view, selected, no fill, and its canvas
//     holds the source page's dark text (drawn from a page no page shows).
//   pdf-elements-collapsed     — three elements and the right-hand panel
//     collapsed by its handle: Cut out picked, the tiles hold no canvas; the
//     panel opened, each tile in view gets a canvas with ink in it.
//   pdf-elements-drag          — a mouse drag from a tile: the media drag's
//     ghost follows 12 px off the pointer; released over page 1 the piece is
//     centred within 1 pt of the release point; released over the panel, or
//     after Escape, nothing lands.
// The project is deleted in finally, the remembered shape is put back, and the
// run ends on Home. Block time about 5-6 s (see the estimates per block).

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { CutShapeKind, PdfAnnot, PdfCutout, PdfElement, ProjectFile } from "../core/types";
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
}
type Pt = { x: number; y: number };
/** Page space [x, y, w, h], points, y down. */
type Box = [number, number, number, number];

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
/** Laid out and not hidden. An SVG node is measured the same way (it is an
 *  Element, not an HTMLElement). */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
}
const onScreen = (): string => ($(".pdfed") ? "PDF editor" : $(".home") ? "home" : $("#vw") ? "viewer" : "?");
/** History depth: the session's undo stack (no public count). */
const steps = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;
const marksOf = (d: PdfEditorDev, key: string): readonly PdfAnnot[] => d.session.project.pdf?.annots[key] ?? [];
const cutsOf = (d: PdfEditorDev, key: string): PdfCutout[] => marksOf(d, key).filter((m): m is PdfCutout => m.t === "cutout");
const elementsOf = (d: PdfEditorDev): PdfElement[] => (d.session.project.elements ?? []) as PdfElement[];

const panel = (): HTMLElement | null => $("#pdfed-inspector");
const shelf = (): HTMLElement | null => $("#pdfed-inspector > .elem-shelf");
const tiles = (): HTMLButtonElement[] => $$<HTMLButtonElement>("#pdfed-inspector .elem-shelf__place");

/** A canvas's share of dark pixels (alpha over half, luminance under 80) and
 *  of any ink at all (alpha over 0), through a small copy. */
function inkOf(src: HTMLCanvasElement): { dark: number; any: number } {
  if (src.width === 0 || src.height === 0) return { dark: 0, any: 0 };
  const k = Math.min(1, 256 / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k));
  const h = Math.max(1, Math.round(src.height * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return { dark: 0, any: 0 };
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  c.width = 0;
  let dark = 0;
  let any = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3]! > 0) any++;
    if (d[i + 3]! > 128 && 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]! < 80) dark++;
  }
  return { dark: dark / (w * h), any: any / (w * h) };
}

/** One mouse event, as a real pointer sends it: to the element under it (a
 *  window event bubbles there from any target). */
function pointer(type: string, c: Pt, buttons: number, target?: Element | null): void {
  const t = target ?? document.elementFromPoint(c.x, c.y) ?? document.body;
  t.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, button: 0, buttons, pointerId: 1, pointerType: "mouse", isPrimary: true }),
  );
}
function press(key: string, code: string): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true });
  document.body.dispatchEvent(e);
  return e;
}

/** The title and first lines of plain_3p's page 1 ("Page 1 of 3"): dark
 *  text in it. Not square, not at 0. */
const CUT: Box = [55, 50, 260, 120];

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
      console.error("elements autotest: cleanup did not finish", e);
    }
    open = null;
  };

  /** plain_3p saved as a temporary project and opened in the PDF editor. */
  const shared = async (): Promise<Open> => {
    const o = open as Open | null;
    if (o && pdfEdDev() === o.d && $(".pdfed")) return o;
    await backHome();
    assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
    const stat = await ipc.fileStat(SRC);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const p = createPdfProject(`Autotest elements ${Date.now().toString(36)}`, { path: SRC, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(SRC) });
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
    open = { d, pages, src: d.session.project.pdf!.sources[0]!.id };
    return open;
  };

  /** Back to the state a block found: its steps undone, Select, the panel open. */
  const tidy = async (o: Open | null, start: number): Promise<void> => {
    if (!o || pdfEdDev() !== o.d) return;
    try {
      for (const b of $$(".modal-backdrop")) b.remove();
      press("Escape", "Escape");
      for (let i = 0; i < 20 && steps(o.d.session) > start; i++) o.d.session.undo();
      o.d.ctx.selection.set([]);
      o.d.ctx.tools.update((s) => ({ ...s, tool: "select" }));
      if (panel()?.classList.contains("pdfed-inspector--collapsed")) $<HTMLButtonElement>("#pdfed-insp-toggle")?.click();
      await frames(2);
    } catch (e) {
      console.error("elements autotest: tidy did not finish", e);
    }
  };

  /** Cut out with `shape`; ready once the cross cursor says a press can cut
   *  (the cut code, the Elements code with it, loaded). */
  const cutWith = async (d: PdfEditorDev, shape: CutShapeKind): Promise<void> => {
    d.ctx.tools.update((s) => ({ ...s, tool: "cutout", cutShape: shape }));
    await frames(2);
    await until(() => d.view.el.classList.contains("pdfmk-cur-cross") && shelf(), 2_000, () => "the cross cursor and the Elements section");
  };
  /** A rectangle cut of `box` on page `key` by a pointer drag. */
  const rectCut = async (d: PdfEditorDev, key: string, box: Box): Promise<PdfCutout> => {
    const before = cutsOf(d, key).length;
    const a = d.view.pageToClient(key, box[0], box[1])!;
    const b = d.view.pageToClient(key, box[0] + box[2], box[1] + box[3])!;
    pointer("pointerdown", a, 1);
    for (let i = 1; i <= 6; i++) {
      pointer("pointermove", { x: a.x + ((b.x - a.x) * i) / 6, y: a.y + ((b.y - a.y) * i) / 6 }, 1);
      await frames(1);
    }
    pointer("pointerup", b, 0);
    return until(() => (cutsOf(d, key).length > before ? cutsOf(d, key).at(-1) : null), 3_000, () => `a cut-out on ${key}`);
  };

  try {
    // ~1.6 s: the project's open (~1 s) and one lasso
    await test("pdf-elements-cut-keeps", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages } = o;
        const p1 = pages[0]!;
        start = steps(d.session);
        const before = JSON.stringify(d.session.project.pdf);
        d.view.reveal(p1, [...CUT]);
        await frames(2);
        await cutWith(d, "lasso");
        // the shelf is the right-hand panel's last section, on screen, empty yet
        assert(panel()!.lastElementChild === shelf(), "the Elements section is not the panel's last child");
        assert(rendered($(".elem-shelf__empty", shelf()!)), "the empty shelf does not show its line");
        const c = d.view.pageToClient(p1, CUT[0] + CUT[2] / 2, CUT[1] + CUT[3] / 2)!;
        const a = d.view.pageToClient(p1, CUT[0], CUT[1])!;
        const rx = c.x - a.x;
        const ry = c.y - a.y;
        const ring: Pt[] = Array.from({ length: 32 }, (_, i) => ({ x: c.x + rx * Math.cos((i / 32) * 2 * Math.PI), y: c.y + ry * Math.sin((i / 32) * 2 * Math.PI) }));
        pointer("pointerdown", ring[0]!, 1);
        for (const p of ring.slice(1)) pointer("pointermove", p, 1);
        pointer("pointerup", ring[ring.length - 1]!, 0);
        const piece = await until(() => cutsOf(d, p1)[0], 3_000, () => "the lasso piece");
        assert(steps(d.session) === start + 1, `the cut made ${steps(d.session) - start} steps`);
        const els = elementsOf(d);
        assert(els.length === 1 && els[0]!.shape?.k === "lasso" && els[0]!.cut.every((v, i) => v === piece.cut[i]), `the shelf holds ${JSON.stringify(els).slice(0, 200)}`);
        await frames(2);
        const t = await until(() => (tiles().length === 1 && rendered(tiles()[0]!) ? tiles()[0] : null), 2_000, () => `one tile on screen (${tiles().length})`);
        assert(t.getAttribute("aria-description") === "Lasso, page 1", `the tile reads "${t.getAttribute("aria-description")}"`);
        // delete the piece (it is selected after the cut): the tile stays
        d.view.el.focus();
        press("Delete", "Delete");
        await until(() => cutsOf(d, p1).length === 0, 2_000, () => "the piece deleted by the Delete key");
        await frames(2);
        assert(elementsOf(d).length === 1 && tiles().length === 1, `after the delete the shelf holds ${elementsOf(d).length} (${tiles().length} tiles)`);
        // both steps undone: the shelf is empty and the document as it was
        d.session.undo();
        d.session.undo();
        await frames(2);
        assert(!("elements" in d.session.project), "the elements key is still there after the undos");
        assert(JSON.stringify(d.session.project.pdf) === before, "the document is not as before the cut");
        await until(() => tiles().length === 0 && rendered($(".elem-shelf__empty", shelf()!)), 2_000, () => `the empty shelf again (${tiles().length} tiles)`);
        return `lasso kept as one tile ("Lasso, page 1"), kept after the piece was deleted, gone with the cut's undo — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    // ~1.2 s: a cut, a page deletion, a click, one piece render
    await test("pdf-elements-removed-page", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages } = o;
        const [p1, p2] = [pages[0]!, pages[1]!];
        start = steps(d.session);
        d.view.reveal(p1, [...CUT]);
        await frames(2);
        await cutWith(d, "rect");
        await rectCut(d, p1, CUT);
        const el = await until(() => elementsOf(d)[0], 2_000, () => "the cut's element");
        // page 1 deleted: nothing in the document shows that source page now
        const { deletePages } = await import("../pdf/model");
        d.session.commit((p) => deletePages(p, [p1]));
        await frames(2);
        assert(!d.session.project.pdf!.pages.some((pg) => pg.src === el.src && pg.page === el.page), "a page still shows the element's source page");
        const t = await until(
          () => (tiles()[0]?.getAttribute("aria-description") === "Rectangle, from a removed page" ? tiles()[0] : null),
          2_000,
          () => `the tile to say it is from a removed page (it says "${tiles()[0]?.getAttribute("aria-description")}")`,
        );
        d.view.reveal(p2, [100, 300, 300, 200]);
        await frames(2);
        const at = steps(d.session);
        t.click();
        assert(steps(d.session) === at + 1, `the click made ${steps(d.session) - at} steps`);
        const sel = d.ctx.selection.get();
        assert(sel.length === 1, `the selection after the click is ${JSON.stringify(sel)}`);
        const key = sel[0]!.key;
        const placed = cutsOf(d, key).find((m) => m.id === sel[0]!.id);
        assert(placed !== undefined, "the selected mark is not a cut-out");
        assert(placed!.src === el.src && placed!.page === el.page && placed!.cut.every((v, i) => v === el.cut[i]), `the placed piece reads ${JSON.stringify(placed)}`);
        assert(!marksOf(d, key).some((m) => m.t === "cutfill"), "the placement left a fill");
        // it lands in the middle of the view (moved only as far as keeps it on its page)
        const r = d.view.el.getBoundingClientRect();
        const mid = d.view.clientToPage(r.left + r.width / 2, r.top + r.height / 2);
        assert(mid !== null && mid.key === key, `the view's middle is on ${mid?.key ?? "no page"}, the piece on ${key}`);
        const pg = d.session.project.pdf!.pages.find((x) => x.id === key)!;
        const size = await d.ctx.docs.get(pg.src!)!.pageInfo(pg.page);
        const clamp = (v: number, half: number, max: number): number => Math.min(Math.max(v, half), max - half);
        const wantX = clamp(mid!.x, placed!.w / 2, size.w);
        const wantY = clamp(mid!.y, placed!.h / 2, size.h);
        const off = Math.hypot(placed!.x + placed!.w / 2 - wantX, placed!.y + placed!.h / 2 - wantY);
        assert(off < 1, `the piece is ${off.toFixed(1)} pt from the view's middle`);
        // drawn sharp from the source page: its canvas holds the title's dark text
        const node = await until(() => d.view.overlay(key)?.querySelector<SVGElement>(`.pdfmk-cutout[data-id="${placed!.id}"]`), 2_000, () => "the placed piece's node");
        const canvas = await until(
          () => {
            const c = node.querySelector<HTMLCanvasElement>("canvas.pdfmk-cutout__canvas");
            return c && c.width > 0 && inkOf(c).dark > 0.01 ? c : null;
          },
          5_000,
          () => `dark text in the placed piece (node ${node.getAttribute("class")})`,
        );
        const box = node.getBoundingClientRect();
        assert(canvas.width >= box.width * 0.9, `the piece's canvas is ${canvas.width} px for ${Math.round(box.width)} CSS px: not sharp`);
        return `from a page no page shows: placed in the view's middle, ${(inkOf(canvas).dark * 100).toFixed(1)} % dark, ${canvas.width} px for ${Math.round(box.width)} CSS px — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    // ~1 s: three thumbnails, one at a time
    await test("pdf-elements-collapsed", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, src } = o;
        start = steps(d.session);
        const list: PdfElement[] = [
          { id: "aeA", t: "pdf", src, page: 0, cut: [...CUT] },
          { id: "aeB", t: "pdf", src, page: 1, cut: [60, 40, 200, 140], shape: { k: "ellipse" } },
          { id: "aeC", t: "pdf", src, page: 2, cut: [50, 60, 300, 100] },
        ];
        d.session.commit((p): ProjectFile => ({ ...p, elements: list }));
        // the panel collapsed by its handle, then Cut out picked
        const toggle = await until(() => $<HTMLButtonElement>("#pdfed-insp-toggle"), 1_000, () => "the panel's handle");
        toggle.click();
        await until(() => panel()!.classList.contains("pdfed-inspector--collapsed"), 1_000, () => "the panel collapsed");
        d.ctx.tools.update((s) => ({ ...s, tool: "cutout", cutShape: "rect" }));
        await until(() => tiles().length === 3, 2_000, () => `three tiles (${tiles().length})`);
        assert(!rendered(shelf()), "the shelf shows in a collapsed panel");
        await frames(10);
        const early = tiles().filter((b) => b.querySelector("canvas")).length;
        assert(early === 0, `${early} thumbnails were drawn in a collapsed panel`);
        // opened: the tiles in view are drawn, each with ink in it
        toggle.click();
        await frames(2);
        shelf()!.scrollIntoView({ block: "nearest" });
        const pr = panel()!.getBoundingClientRect();
        const inView = (b: HTMLElement): boolean => {
          const r = b.getBoundingClientRect();
          return r.bottom > pr.top && r.top < pr.bottom && r.height > 0;
        };
        const want = await until(() => (tiles().filter(inView).length > 0 ? tiles().filter(inView) : null), 1_000, () => "a tile in view");
        await until(() => want.every((b) => b.querySelector("canvas")), 3_000, () => `a thumbnail in each of the ${want.length} tiles in view`);
        for (const b of want) {
          const c = b.querySelector("canvas")!;
          const ink = inkOf(c);
          assert(ink.any > 0, `the thumbnail of "${b.getAttribute("aria-description")}" (${c.width}x${c.height}) is empty`);
          assert(rendered(c), `the thumbnail of "${b.getAttribute("aria-description")}" is not laid out`);
        }
        return `no thumbnail while collapsed; ${want.length} drawn once opened — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });

    // ~0.8 s: three drags, one placement
    await test("pdf-elements-drag", async () => {
      const t0 = performance.now();
      let o: Open | null = null;
      let start = 0;
      try {
        o = await shared();
        const { d, pages, src } = o;
        const p1 = pages[0]!;
        start = steps(d.session);
        d.session.commit((p): ProjectFile => ({ ...p, elements: [{ id: "aeD", t: "pdf", src, page: 2, cut: [50, 60, 180, 90] }] }));
        d.view.reveal(p1, [150, 300, 200, 200]);
        await frames(2);
        await cutWith(d, "rect");
        const tile = await until(() => (tiles().length === 1 && rendered(tiles()[0]!) ? tiles()[0] : null), 2_000, () => "the tile on screen");
        const tr = tile.getBoundingClientRect();
        const from = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
        const drop = d.view.pageToClient(p1, 250, 400)!;
        const at = steps(d.session);
        // a drag released over page 1
        pointer("pointerdown", from, 1, tile);
        pointer("pointermove", { x: from.x - 10, y: from.y }, 1, window.document.body);
        pointer("pointermove", drop, 1, window.document.body);
        const ghost = await until(() => $<HTMLElement>(".media-drag-ghost"), 500, () => "the drag ghost");
        const gr = ghost.getBoundingClientRect();
        assert(Math.abs(gr.left - (drop.x + 12)) < 1.5 && Math.abs(gr.top - (drop.y + 12)) < 1.5, `the ghost sits at ${Math.round(gr.left)},${Math.round(gr.top)} for a pointer at ${Math.round(drop.x)},${Math.round(drop.y)}`);
        assert(!ghost.classList.contains("media-drag-ghost--no"), "the ghost says it can't land over a page");
        pointer("pointerup", drop, 0, window.document.body);
        await frames(1);
        assert(!$(".media-drag-ghost"), "the ghost stayed after the release");
        assert(steps(d.session) === at + 1, `the drop made ${steps(d.session) - at} steps`);
        const want = d.view.clientToPage(drop.x, drop.y)!;
        const placed = cutsOf(d, want.key).at(-1)!;
        const off = Math.hypot(placed.x + placed.w / 2 - want.x, placed.y + placed.h / 2 - want.y);
        assert(off < 1, `the dropped piece's centre is ${off.toFixed(2)} pt from the release point`);
        // released over the panel: nothing
        const pr = panel()!.getBoundingClientRect();
        const over = { x: pr.left + pr.width / 2, y: pr.top + 20 };
        pointer("pointerdown", from, 1, tile);
        pointer("pointermove", { x: from.x - 10, y: from.y - 10 }, 1, window.document.body);
        pointer("pointermove", over, 1, window.document.body);
        assert($(".media-drag-ghost")?.classList.contains("media-drag-ghost--no") === true, "the ghost does not say it can't land over the panel");
        pointer("pointerup", over, 0, window.document.body);
        // Escape mid-drag, then released over the page: nothing
        pointer("pointerdown", from, 1, tile);
        pointer("pointermove", drop, 1, window.document.body);
        const esc = press("Escape", "Escape");
        assert(esc.defaultPrevented, "Escape during the drag was not taken");
        assert(!$(".media-drag-ghost"), "the ghost stayed after Escape");
        pointer("pointerup", drop, 0, window.document.body);
        await frames(2);
        assert(steps(d.session) === at + 1, `the drags off target made ${steps(d.session) - at - 1} more steps`);
        return `dropped within ${off.toFixed(2)} pt of the release; over the panel and after Escape nothing landed — ${ms(t0)}`;
      } finally {
        await tidy(o, start);
      }
    });
  } finally {
    closeMenu();
    await backHome();
    for (const p of made) await ipc.deleteProject(p).catch(() => {});
    if (settingsStore.get().cutShape !== savedShape) await updateSettings({ cutShape: savedShape }).catch(() => {});
  }
}
