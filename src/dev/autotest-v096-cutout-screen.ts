// E2E blocks for 0.9.6: cutout-screen. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (every
// runtime module the blocks drive is reached with `await import(...)`).
//
// Two blocks, each on a TEMPORARY project whose cut-out is written by hand
// (the Cut out tool is tested in autotest-v096-cutout-tool.ts), saved through ipc and
// opened in the PDF editor (the real load path):
//   pdf-cutout-sharp   — plain_3p.pdf page 1's header [50, 40, 220, 40] cut
//     and moved to y 400 with a white fill, shown at zoom 4 (300 %): the
//     piece's canvas is drawn at its on-screen size (backing = client width ×
//     dpr, so it is redrawn, not stretched), holds dark text pixels, the fill
//     sits exactly over the cut region, and the piece's centre shows the piece.
//   pdf-cutout-rotated — rotated.pdf page 2 (/Rotate 90), the header cut in
//     place: the piece covers exactly the region on screen and its text lands
//     where the page's own text is (dark-pixel centroids within 3 px).
// Each project is deleted in finally and the run ends on Home.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { PdfAnnot, ProjectFile } from "../core/types";
import type { PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfEditorDev {
  session: ProjectSession;
  view: PdfView;
}

type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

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

/** A page-space box's client rect (its four corners through the view: right
 *  for every page turn). */
function regionRect(view: PdfView, key: string, b: readonly [number, number, number, number]): Rect | null {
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
const near = (a: Rect, b: Rect, tol: number): boolean =>
  Math.abs(a.left - b.left) <= tol && Math.abs(a.top - b.top) <= tol && Math.abs(a.width - b.width) <= tol && Math.abs(a.height - b.height) <= tol;

/** A canvas's pixels through a scratch copy at most `max` px on a side. */
function pixelsOf(src: HTMLCanvasElement, max = 256): { d: Uint8ClampedArray; w: number; h: number } | null {
  if (src.width === 0 || src.height === 0) return null;
  const k = Math.min(1, max / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k));
  const h = Math.max(1, Math.round(src.height * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  c.width = 0;
  return { d, w, h };
}
/** Dark = covered (alpha over half) and luminance under 80. */
const dark = (d: Uint8ClampedArray, i: number): boolean => d[i + 3]! > 128 && 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]! < 80;
function darkShare(src: HTMLCanvasElement): number {
  const p = pixelsOf(src);
  if (!p) return 0;
  let n = 0;
  for (let i = 0; i < p.d.length; i += 4) if (dark(p.d, i)) n++;
  return n / (p.w * p.h);
}
/** The share of a canvas's pixels that are see-through (alpha under 16). */
function clearShare(src: HTMLCanvasElement): number {
  const p = pixelsOf(src);
  if (!p) return 0;
  let n = 0;
  for (let i = 3; i < p.d.length; i += 4) if (p.d[i]! < 16) n++;
  return n / (p.w * p.h);
}

/** Scroll the strip so a client rect's centre sits inside the stage. */
async function centreInStage(view: PdfView, r: () => Rect | null): Promise<void> {
  const box = r();
  if (!box) return;
  const s = view.el.getBoundingClientRect();
  view.el.scrollLeft += box.left + box.width / 2 - (s.left + s.width / 2);
  view.el.scrollTop += box.top + box.height / 2 - (s.top + s.height / 2);
  await frames(2);
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  let projectPath = "";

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
      console.error("cut-out screen autotest: cleanup did not finish", e);
    }
  };

  /** A temporary project of `file` with `marks(src, pageIds)`, saved and
   *  opened in the PDF editor. */
  const openWith = async (file: string, name: string, marks: (src: string, pages: string[]) => Record<string, PdfAnnot[]>): Promise<{ d: PdfEditorDev; pages: string[]; src: string }> => {
    const path = `${fixturesDir}\\pdf\\${file}`;
    assert(await ipc.pathExists(path).catch(() => false), `fixture missing (pdf/${file}) — run npm run fixtures`);
    await backHome();
    const stat = await ipc.fileStat(path);
    assert(stat !== null, `${file} could not be stat'ed`);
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
        return x && x !== prev && $(".pdfed") ? x : null;
      },
      8_000,
      () => `the PDF editor — ${onScreen()}`,
    );
    return { d, pages, src };
  };

  await test("pdf-cutout-sharp", async () => {
    const t0 = performance.now();
    const CUT = [50, 40, 220, 40] as const;
    const BOX = [50, 400, 220, 40] as const;
    try {
      const { d, pages } = await openWith("plain_3p.pdf", "Autotest cut-out sharp", (src, pg) => ({
        [pg[0]!]: [
          { id: "f1", t: "cutfill", x: CUT[0], y: CUT[1], w: CUT[2], h: CUT[3], of: "c1", c: "#ffffff" },
          { id: "c1", t: "cutout", x: BOX[0], y: BOX[1], w: BOX[2], h: BOX[3], src, page: 0, cut: [...CUT] },
        ],
      }));
      const p1 = pages[0]!;
      assert(d.session.project.pdf!.annots[p1]?.length === 2, `the cut-out and its fill did not survive loading: ${JSON.stringify(d.session.project.pdf!.annots[p1] ?? [])}`);
      // 300 %, the piece in view
      const ZOOM = 4;
      d.view.setZoom(ZOOM);
      d.view.reveal(p1, [...BOX]);
      const overlay = await until(() => d.view.overlay(p1), 3_000, () => "page 1's mark layer");
      const dpr = window.devicePixelRatio || 1;
      // drawn again after the zoom settled: backing = client size × dpr
      const canvas = await until(
        () => {
          const c = overlay.querySelector<HTMLCanvasElement>('[data-id="c1"] canvas.pdfmk-cutout__canvas');
          if (!c || !rendered(c) || d.view.state.get().zoom < ZOOM - 0.5) return null;
          const r = c.getBoundingClientRect();
          return Math.abs(c.width - r.width * dpr) <= 2 && Math.abs(c.height - r.height * dpr) <= 2 ? c : null;
        },
        6_000,
        () => {
          const c = overlay.querySelector<HTMLCanvasElement>('[data-id="c1"] canvas.pdfmk-cutout__canvas');
          return c ? `the piece drawn at its size (backing ${c.width}x${c.height}, client ${fmt(c.getBoundingClientRect())}, dpr ${dpr})` : "the piece's canvas";
        },
      );
      const cr = canvas.getBoundingClientRect();
      const z = d.view.state.get().zoom;
      assert(Math.abs(cr.width - BOX[2] * z) <= 1.5, `the piece is ${cr.width.toFixed(1)} px wide on screen, its box ${(BOX[2] * z).toFixed(1)} at zoom ${z}`);
      const share = darkShare(canvas);
      assert(share > 0.01, `the piece holds ${(share * 100).toFixed(2)} % dark pixels (the header's text should be there)`);
      // content only: where the header has no ink the piece is see-through
      // (an opaque canvas would show black there)
      const clear = clearShare(canvas);
      assert(clear > 0.5, `only ${(clear * 100).toFixed(1)} % of the piece is see-through (the paper around the header's text should be)`);

      // the fill sits exactly over the cut region
      const fill = overlay.querySelector<SVGElement>('[data-id="f1"]');
      assert(fill !== null && fill.tagName.toLowerCase() === "rect", `the fill node is ${describeEl(fill)}`);
      const want = regionRect(d.view, p1, CUT)!;
      const fr = fill!.getBoundingClientRect();
      assert(near(fr, want, 1), `the fill is at ${fmt(fr)}, the cut region at ${fmt(want)}`);
      assert(getComputedStyle(fill!).fill === "rgb(255, 255, 255)", `the fill paints ${getComputedStyle(fill!).fill}`);

      // the piece's centre on screen shows the piece
      const piece = overlay.querySelector<SVGElement>('[data-id="c1"]')!;
      await centreInStage(d.view, () => piece.getBoundingClientRect());
      const pr = piece.getBoundingClientRect();
      const was = piece.style.pointerEvents;
      piece.style.pointerEvents = "auto";
      const hit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2);
      piece.style.pointerEvents = was;
      const box = piece.querySelector(".pdfmk-cutout__box");
      assert(hit !== null && box !== null && box.contains(hit), `the piece's centre shows ${describeEl(hit)}`);
      return `piece ${canvas.width}x${canvas.height} backing at ${fmt(cr)} (dpr ${dpr}), ${(share * 100).toFixed(1)} % dark, ${(clear * 100).toFixed(0)} % clear; fill over the region ±1 px; centre hits the piece — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });

  await test("pdf-cutout-rotated", async () => {
    const t0 = performance.now();
    const CUT = [50, 40, 220, 40] as const;
    try {
      const { d, pages } = await openWith("rotated.pdf", "Autotest cut-out rotated", (src, pg) => ({
        // page 2 is stored /Rotate 90; the piece cut in place
        [pg[1]!]: [{ id: "c1", t: "cutout", x: CUT[0], y: CUT[1], w: CUT[2], h: CUT[3], src, page: 1, cut: [...CUT] }],
      }));
      const p2 = pages[1]!;
      d.view.scrollToPage(1);
      d.view.reveal(p2, [...CUT]);
      const pageCanvas = await until(
        () => {
          const c = $<HTMLCanvasElement>(`#pdfed-stage .pdfv-page[data-key="${p2}"] > canvas.pdfv-canvas`);
          return c && rendered(c) ? c : null;
        },
        5_000,
        () => "page 2 painted",
      );
      const overlay = await until(() => d.view.overlay(p2), 3_000, () => "page 2's mark layer");
      const dpr = window.devicePixelRatio || 1;
      const zoom = d.view.state.get().zoom;
      // the piece is drawn at its size: on a quarter-turned page its frame's
      // width runs down the screen
      const canvas = await until(
        () => {
          const c = overlay.querySelector<HTMLCanvasElement>('[data-id="c1"] canvas.pdfmk-cutout__canvas');
          return c && rendered(c) && Math.abs(c.width - CUT[2] * d.view.state.get().zoom * dpr) <= 2 ? c : null;
        },
        6_000,
        () => "the piece's canvas drawn",
      );
      await frames(2);
      const want = regionRect(d.view, p2, CUT)!;
      const cr = canvas.getBoundingClientRect();
      assert(near(cr, want, 1.5), `the piece is at ${fmt(cr)}, the region at ${fmt(want)} (zoom ${zoom.toFixed(3)})`);
      assert(want.height > want.width, `on a page turned 90 the header region should stand upright on screen: ${fmt(want)}`);

      // the piece's dark-pixel centroid, page space → client
      const pp = pixelsOf(canvas);
      assert(pp !== null, "the piece canvas has no pixels");
      let sx = 0;
      let sy = 0;
      let n = 0;
      for (let v = 0; v < pp!.h; v++) {
        for (let u = 0; u < pp!.w; u++) {
          if (!dark(pp!.d, (v * pp!.w + u) * 4)) continue;
          sx += CUT[0] + ((u + 0.5) / pp!.w) * CUT[2];
          sy += CUT[1] + ((v + 0.5) / pp!.h) * CUT[3];
          n++;
        }
      }
      assert(n > 20, `the piece holds only ${n} dark pixels`);
      const pieceAt = d.view.pageToClient(p2, sx / n, sy / n)!;

      // the page's own dark-pixel centroid over the same client rect
      const R = pageCanvas.getBoundingClientRect();
      const kx = pageCanvas.width / R.width;
      const ky = pageCanvas.height / R.height;
      const x0 = Math.max(0, Math.floor((want.left - R.left) * kx));
      const y0 = Math.max(0, Math.floor((want.top - R.top) * ky));
      const x1 = Math.min(pageCanvas.width, Math.ceil((want.right - R.left) * kx));
      const y1 = Math.min(pageCanvas.height, Math.ceil((want.bottom - R.top) * ky));
      assert(x1 > x0 && y1 > y0, `the region ${fmt(want)} is off page 2's canvas ${fmt(R)}`);
      const scratch = document.createElement("canvas");
      scratch.width = x1 - x0;
      scratch.height = y1 - y0;
      const g = scratch.getContext("2d", { willReadFrequently: true })!;
      g.drawImage(pageCanvas, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
      const pd = g.getImageData(0, 0, x1 - x0, y1 - y0).data;
      scratch.width = 0;
      let qx = 0;
      let qy = 0;
      let m = 0;
      for (let y = 0; y < y1 - y0; y++) {
        for (let x = 0; x < x1 - x0; x++) {
          if (!dark(pd, (y * (x1 - x0) + x) * 4)) continue;
          qx += R.left + (x0 + x + 0.5) / kx;
          qy += R.top + (y0 + y + 0.5) / ky;
          m++;
        }
      }
      assert(m > 20, `page 2's canvas holds only ${m} dark pixels in the region`);
      const pageAt = { x: qx / m, y: qy / m };
      const off = Math.hypot(pieceAt.x - pageAt.x, pieceAt.y - pageAt.y);
      assert(off <= 3, `the piece's text centre is ${off.toFixed(1)} px from the page's (${pieceAt.x.toFixed(1)},${pieceAt.y.toFixed(1)} vs ${pageAt.x.toFixed(1)},${pageAt.y.toFixed(1)})`);
      return `piece over the region ±1.5 px at ${fmt(cr)}; text centroids ${off.toFixed(1)} px apart (${n} / ${m} dark px) — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });
}
