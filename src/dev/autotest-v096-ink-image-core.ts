// E2E blocks for 0.9.6: the image editor's shape looks (fill,
// dashed outline, rounded corners and a fade that never darkens where the
// outline meets the fill). DEV-only: imported lazily by autotest-v096.ts.
//
// Nothing under src/image is imported statically (type-only imports are
// erased): the block reaches the modules it drives with `await import(...)`.
// What it asserts is what is ON SCREEN: the stage's own pixels at zoom 1.
// It works on its own temporary project and ends on Home with that file
// deleted.

import { ipc } from "../core/ipc";
import { createBlankImageProject } from "../core/image-project";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { Stroke } from "../core/types";
import type { ViewController } from "../image/context";
import type { Layer } from "../image/layers";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  session: ProjectSession;
  view: ViewController;
  canvas: HTMLCanvasElement;
  renderNow(): void;
  layers(): readonly Layer[];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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
const $$ = <E extends Element = HTMLElement>(sel: string): E[] => Array.from(document.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

type Rgb = [number, number, number];
const rgbStr = (c: Rgb): string => `rgb(${c.join(", ")})`;
const near = (c: Rgb, want: Rgb, tol: number): boolean => c.every((v, i) => Math.abs(v - want[i]!) <= tol);
const isDark = (c: Rgb): boolean => c[0] <= 90 && c[1] <= 90 && c[2] <= 90;
const isWhite = (c: Rgb): boolean => c[0] >= 235 && c[1] >= 235 && c[2] >= 235;
const isRed = (c: Rgb): boolean => c[0] >= 200 && c[1] <= 60 && c[2] <= 60;

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close dialogs, discard a temp session, park on Home, delete `paths`.
   *  Never throws. */
  const backHome = async (paths: readonly string[]): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close], [data-close-btn]');
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("shape look autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  await test("ink-image-shape-look", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const W = 480;
      const H = 300;
      const { addDrawingLayer, appendStrokeTo } = await import("../image/layers");

      // A: black outline 6 wide, red fill, dashed, rounded corners (0.15 of the
      // 200 px side = 30 px). Written into the file BEFORE it is opened, so it
      // reaches the stage through the loader's own stroke check.
      const A: Stroke = { t: "rect", c: "#000000", w: 6, a: [40, 50], b: [280, 250], f: "#ff0000", d: true, r: 0.15 };
      const blank = createBlankImageProject("Autotest shape look", W, H, "#ffffff");
      const drawn = addDrawingLayer(blank);
      const withA = appendStrokeTo(drawn.project, drawn.trackId, A);
      assert(withA !== drawn.project, "the filled, dashed, rounded rect was refused before the project was saved");
      const path = await ipc.tempProjectPath("Autotest shape look");
      paths.push(path);
      await ipc.saveProject(path, withA);

      const prev = imageDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      const dev = await until(() => {
        const d = imageDev();
        return d && d !== prev && $(".imged") ? d : null;
      }, 8_000, () => `the image editor on the shape-look project — on screen: ${onScreen()}`);
      await frames(2);
      // At 100 %, on whole device pixels, so stage pixels are canvas pixels.
      dev.view.actual();
      const v0 = dev.view.store.get();
      const dx = Math.round(v0.panX) - v0.panX;
      const dy = Math.round(v0.panY) - v0.panY;
      if (dx !== 0 || dy !== 0) dev.view.panBy(dx / v0.dpr, dy / v0.dpr);
      const v1 = dev.view.store.get();
      if (!Number.isInteger(v1.panX) || !Number.isInteger(v1.panY)) dev.view.store.set({ ...v1, panX: Math.round(v1.panX), panY: Math.round(v1.panY) });
      await frames(2);

      const layer = dev.layers().find((l) => l.kind === "drawing");
      assert(layer !== undefined, "the project has no drawing layer after opening");
      const trackId = layer!.trackId;
      const loaded = (layer!.media.generator as { chunks: Stroke[][] }).chunks.flat();
      assert(loaded.length === 1, `the drawing holds ${loaded.length} strokes after opening, not 1`);
      const la = loaded[0] as Record<string, unknown>;
      assert(la.f === "#ff0000" && la.d === true && la.r === 0.15, `the loader kept ${JSON.stringify(loaded[0])}: a look field was dropped`);

      /** The stage's W×H canvas rectangle as RGBA (zoom 1, whole pixels). */
      const stage = (): Uint8ClampedArray => {
        dev.renderNow();
        const v = dev.view.store.get();
        assert(v.zoom === 1, `the stage is at zoom ${v.zoom}, not 1`);
        assert(
          v.panX >= 0 && v.panY >= 0 && v.panX + W <= dev.canvas.width && v.panY + H <= dev.canvas.height,
          `the ${W}x${H} canvas at zoom 1 (${v.panX}, ${v.panY}) does not fit the ${dev.canvas.width}x${dev.canvas.height} stage`,
        );
        return dev.canvas.getContext("2d")!.getImageData(v.panX, v.panY, W, H).data;
      };
      const at = (d: Uint8ClampedArray, x: number, y: number): Rgb => {
        const i = (y * W + x) * 4;
        return [d[i]!, d[i + 1]!, d[i + 2]!];
      };

      // --- A: fill, dashes, rounded corner ---
      const d1 = stage();
      const centre = at(d1, 160, 150);
      assert(isRed(centre), `the rect's centre is ${rgbStr(centre)}, not its red fill`);
      // Row y 48 runs 2 px above the top edge's centre line, outside the fill:
      // dark under a dash, white in a gap. Between the corner arcs (x 70..250).
      let gaps = 0;
      let inDash = false;
      let darkPx = 0;
      for (let x = 70; x <= 250; x++) {
        const c = at(d1, x, 48);
        if (isDark(c)) {
          darkPx++;
          inDash = true;
        } else if (isWhite(c)) {
          if (inDash) gaps++;
          inDash = false;
        }
      }
      assert(darkPx > 30, `the top edge (row 48, x 70..250) has only ${darkPx} dark pixels: no outline drawn`);
      assert(gaps >= 2, `the top edge has ${gaps} gaps along x 70..250: the outline is not dashed`);
      // 1 px inside the box corner: a square rect is outline or fill there,
      // a rounded one leaves the page white.
      const corner = at(d1, 41, 51);
      assert(isWhite(corner), `the pixel just inside the box corner is ${rgbStr(corner)}: the corner is not rounded`);

      // --- B: a blue ellipse filled blue at 50 %, outline 10 wide ---
      // Grouped, every covered pixel is 50 % blue over white; faded pass by pass,
      // the inner half of the outline (over the fill) would be 75 %.
      const B: Stroke = { t: "ellipse", c: "#0000ff", w: 10, a: [320, 60], b: [440, 220], f: "#0000ff", o: 0.5 };
      const before = dev.session.project;
      dev.session.commit((p) => appendStrokeTo(p, trackId, B));
      assert(dev.session.project !== before, "the faded ellipse was not added");
      await frames(1);
      const d2 = stage();
      const half: Rgb = [128, 128, 255];
      const bc = at(d2, 380, 140);
      const inner = at(d2, 437, 140);
      const outer = at(d2, 442, 140);
      assert(near(bc, half, 14), `the faded ellipse's centre is ${rgbStr(bc)}, not about ${rgbStr(half)}`);
      assert(near(inner, half, 14), `the outline over the fill (437, 140) is ${rgbStr(inner)}, not ${rgbStr(half)}: stroke and fill darken where they meet`);
      assert(near(outer, half, 20), `the outline outside the fill (442, 140) is ${rgbStr(outer)}, not about ${rgbStr(half)}`);
      // A is untouched by B
      assert(isRed(at(d2, 160, 150)), "the rect's fill changed when the ellipse was added");

      // --- undo brings the page back ---
      dev.session.undo();
      await frames(1);
      const d3 = stage();
      const gone = at(d3, 380, 140);
      assert(isWhite(gone), `after undo the ellipse's centre is ${rgbStr(gone)}, not white`);
      assert(isRed(at(d3, 160, 150)), "after undo the rect's fill is gone too");
      return `fill ${rgbStr(centre)}, ${gaps} dash gaps on the top edge, corner ${rgbStr(corner)}; 50 % ellipse centre ${rgbStr(bc)}, over-fill outline ${rgbStr(inner)}, outer outline ${rgbStr(outer)}; undo → ${rgbStr(gone)} — ${ms(t0)}`;
    } finally {
      await backHome(paths);
    }
  });
}
