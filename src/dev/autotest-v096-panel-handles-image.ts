// E2E blocks for 0.9.6: the image editor's panel handles. DEV-only: imported lazily by
// autotest-v096.ts.
//
// The image editor's two panel handles: slim buttons on the inner edge of the
// layers panel and of the properties panel, at mid-height, in zero-width
// slots. What is asserted is what is ON SCREEN: client rectangles, the
// element hit at a point, the handle's painted grip, the stage's own pixels.
// Nothing under src/image is imported (types only), so loading this file
// loads no editor chunk. The block works on its own temporary project and
// ends on Home with it deleted, both panels open again.

import { ipc } from "../core/ipc";
import { createBlankImageProject } from "../core/image-project";
import { navigate } from "../core/nav";
import { currentSession } from "../core/session";
import type { ViewController } from "../image/context";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  view: ViewController;
  canvas: HTMLCanvasElement;
  renderNow(): void;
}

type Rgb = readonly [number, number, number];

/** A solid no part of the app paints (autotest-image.ts uses the same). */
const SOLID_HEX = "#a0f0c8";
const SOLID_RGB: Rgb = [160, 240, 200];
const W = 641;
const H = 361;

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
const fmt = (c: readonly number[]): string => `(${c.slice(0, 3).join(",")})`;
const dist = (a: readonly number[], b: readonly number[]): number =>
  Math.max(Math.abs(a[0]! - b[0]!), Math.abs(a[1]! - b[1]!), Math.abs(a[2]! - b[2]!));

/** Laid out AND painted: a box, no display:none ancestor, not visibility:hidden. */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
}

const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

/** The stage pixel over canvas point (x, y), read back from the editor's own
 *  canvas at the current view. Null when that point is off the stage. */
function stagePx(dev: ImageDev, x: number, y: number): Rgb | null {
  const v = dev.view.store.get();
  const dx = Math.floor(v.panX + (x + 0.5) * v.zoom);
  const dy = Math.floor(v.panY + (y + 0.5) * v.zoom);
  if (dx < 0 || dy < 0 || dx >= dev.canvas.width || dy >= dev.canvas.height) return null;
  const d = dev.canvas.getContext("2d")!.getImageData(dx, dy, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close menus and dialogs, discard the temp session, park on Home, delete
   *  `paths`. Never throws: a cleanup failure must not mask the result. */
  const backHome = async (paths: readonly string[]): Promise<void> => {
    try {
      closeMenu();
      for (const b of Array.from(document.querySelectorAll<HTMLElement>(".modal-backdrop"))) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close], [data-close-btn]');
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("image panel handles autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  await test("v096-image-panel-handles", async () => {
    // 0.9.6: the two show / hide buttons left the tool row for slim handles on
    // the panels' inner edges. Each sits in a zero-width slot, so the layout
    // is exactly as without it; a closed panel leaves its handle at the window
    // edge, still hit at its centre, so the panel can be brought back. The
    // handle's hit area stops at 12 px, and the canvas stays painted in the
    // middle of the stage through every toggle.
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const name = "Autotest v096 image handles";
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, createBlankImageProject(name, W, H, SOLID_HEX));
      const prev = imageDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      const dev = await until(
        () => {
          const d = imageDev();
          return d && d !== prev && $(".imged") && $("#ed-save") ? d : null;
        },
        8_000,
        () => `the image editor on "${name}" — on screen: ${onScreen()}`,
      );

      const body = $(".imged .editor__body")!;
      const main = $(".imged .editor__main")!;
      const stage = $("#imged-stage")!;
      const layers = $("#imged-layers")!;
      const insp = $("#imged-inspector")!;
      const lb = $<HTMLButtonElement>("#imged-layers-toggle");
      const rb = $<HTMLButtonElement>("#imged-insp-toggle");
      assert(rendered(lb) && rendered(rb), `the handles are not both rendered (layers ${rendered(lb)}, properties ${rendered(rb)})`);
      // A panel an earlier failure left shut (per app session): start open.
      if (!rendered(layers)) lb!.click();
      if (!rendered(insp)) rb!.click();
      await frames(3);
      assert(rendered(layers) && rendered(insp), `the panels do not start open (layers ${layers.getClientRects().length} rects, properties ${insp.getClientRects().length} rects)`);

      // 1. Nothing of the old buttons in the tool row.
      const row = $(".imged-toolrow")!;
      assert(!row.querySelector("#imged-layers-toggle") && !row.querySelector("#imged-insp-toggle"), "a panel toggle is still inside the tool row");
      assert(lb!.parentElement?.classList.contains("panel-edge--left") === true, `the layers handle sits in ${describeEl(lb!.parentElement)}, not the left slot`);
      assert(rb!.parentElement?.classList.contains("panel-edge--right") === true, `the properties handle sits in ${describeEl(rb!.parentElement)}, not the right slot`);
      assert(lb!.getAttribute("aria-controls") === "imged-layers" && rb!.getAttribute("aria-controls") === "imged-inspector", "aria-controls does not name the panels");

      // 2. The slots take no width: the three columns fill the body.
      const wOf = (e: Element): number => e.getBoundingClientRect().width;
      const sum = wOf(layers) + wOf(main) + wOf(insp);
      assert(Math.abs(sum - wOf(body)) <= 1, `layers ${f1(wOf(layers))} + main ${f1(wOf(main))} + properties ${f1(wOf(insp))} = ${f1(sum)} px, the body is ${f1(wOf(body))}`);

      const b = body.getBoundingClientRect();
      const midY = b.top + b.height / 2;
      /** A handle's box, its grip painted, its centre hit, the stage just past
       *  its hit area. `edgeX` is where its outer side must sit. */
      const checkHandle = (btn: HTMLButtonElement, side: "left" | "right", edgeX: number, what: string): DOMRect => {
        const r = btn.getBoundingClientRect();
        assert(Math.abs(r.width - 12) <= 0.5 && Math.abs(r.height - 48) <= 0.5, `${what}: the handle is ${f1(r.width)} x ${f1(r.height)}, not 12 x 48`);
        const outer = side === "left" ? r.left : r.right;
        assert(Math.abs(outer - edgeX) <= 0.5, `${what}: the handle's ${side} edge is at ${f1(outer)}, the panel edge at ${f1(edgeX)}`);
        const cy = r.top + r.height / 2;
        assert(Math.abs(cy - midY) <= 1, `${what}: the handle's centre is at y ${f1(cy)}, the body's middle at ${f1(midY)}`);
        const hit = document.elementFromPoint(r.left + r.width / 2, cy);
        assert(hit === btn, `${what}: the handle's centre hits ${describeEl(hit)}`);
        // Past the 12 px hit area the stage takes the pointer again.
        const past = document.elementFromPoint(side === "left" ? r.right + 2 : r.left - 2, cy);
        assert(past !== null && stage.contains(past), `${what}: 2 px past the handle hits ${describeEl(past)}, not the stage`);
        // Always faintly visible: the grip is painted, never hover-only.
        const grip = getComputedStyle(btn, "::before");
        const op = Number(grip.opacity);
        assert(grip.width === "4px" && op >= 0.5 && grip.backgroundColor !== "rgba(0, 0, 0, 0)", `${what}: the grip is ${grip.width} wide, opacity ${grip.opacity}, colour ${grip.backgroundColor}`);
        const label = btn.getAttribute("aria-label") ?? "";
        assert(btn.title === label || btn.title.startsWith(`${label} (`), `${what}: the tooltip "${btn.title}" does not name "${label}"`);
        return r;
      };
      /** The canvas still painted, centred, in the stage as it is now. */
      const painted = (what: string): void => {
        dev.renderNow();
        const v = dev.view.store.get();
        const sr = stage.getBoundingClientRect();
        assert(Math.abs(v.stageW - Math.round(sr.width * v.dpr)) <= 1, `${what}: the view's stage is ${v.stageW} device px, the stage ${f1(sr.width * v.dpr)} — the view did not take the new width`);
        const px = stagePx(dev, (W - 1) / 2, (H - 1) / 2);
        assert(px !== null && dist(px, SOLID_RGB) <= 2, `${what}: the stage shows ${px ? fmt(px) : "nothing"} at the canvas centre, not ${fmt(SOLID_RGB)}`);
      };
      /** The layers list scrolls inside its panel: the handle starts at or past
       *  the panel's border, never over the list's scrollbar. */
      const list = layers.querySelector(".media-list");

      // 3. Both open: each handle on its panel's inner edge, at mid-height.
      const l0 = checkHandle(lb!, "left", layers.getBoundingClientRect().right, "layers open");
      if (list) assert(l0.left >= list.getBoundingClientRect().right - 0.5, `the layers handle starts at ${f1(l0.left)}, inside the list (its right edge ${f1(list.getBoundingClientRect().right)})`);
      const r0 = checkHandle(rb!, "right", insp.getBoundingClientRect().left, "properties open");
      assert(lb!.getAttribute("aria-label") === "Hide layers" && rb!.getAttribute("aria-label") === "Hide properties", `open labels read "${lb!.getAttribute("aria-label")}" / "${rb!.getAttribute("aria-label")}"`);
      painted("both open");

      // 5. Properties closed: the handle stays, at the window edge.
      rb!.click();
      await frames(3);
      assert(insp.getClientRects().length === 0, `after the properties handle the inspector still has ${insp.getClientRects().length} client rects`);
      assert(rendered(rb), "the properties handle went with its panel");
      assert(rb!.classList.contains("panel-handle--closed"), "the closed properties handle has no closed look");
      assert(rb!.getAttribute("aria-label") === "Show properties", `the closed properties handle reads "${rb!.getAttribute("aria-label")}"`);
      const r1 = checkHandle(rb!, "right", b.right, "properties closed");
      assert(Math.abs(r1.right - window.innerWidth) <= 1, `the closed properties handle ends at ${f1(r1.right)}, the window at ${window.innerWidth}`);
      painted("properties closed");
      rb!.click();
      await frames(3);
      assert(rendered(insp), "the properties handle did not bring the inspector back");
      const r2 = rb!.getBoundingClientRect();
      assert(Math.abs(r2.left - r0.left) <= 1 && Math.abs(r2.top - r0.top) <= 1, `the properties handle came back at ${f1(r2.left)},${f1(r2.top)}, was ${f1(r0.left)},${f1(r0.top)}`);
      painted("properties back");

      // 6. Layers closed: the handle at the window's left edge.
      lb!.click();
      await frames(3);
      assert(layers.getClientRects().length === 0, `after the layers handle the layers panel still has ${layers.getClientRects().length} client rects`);
      assert(lb!.classList.contains("panel-handle--closed") && lb!.getAttribute("aria-label") === "Show layers", `the closed layers handle reads "${lb!.getAttribute("aria-label")}", closed look ${lb!.classList.contains("panel-handle--closed")}`);
      const l1 = checkHandle(lb!, "left", b.left, "layers closed");
      assert(Math.abs(l1.left) <= 0.5, `the closed layers handle starts at ${f1(l1.left)}, not the window edge`);
      painted("layers closed");
      lb!.click();
      await frames(3);
      assert(rendered(layers), "the layers handle did not bring the panel back");
      const l2 = lb!.getBoundingClientRect();
      assert(Math.abs(l2.left - l0.left) <= 1 && Math.abs(l2.top - l0.top) <= 1, `the layers handle came back at ${f1(l2.left)},${f1(l2.top)}, was ${f1(l0.left)},${f1(l0.top)}`);
      painted("layers back");

      return `handles 12x48 at x ${f1(l0.left)} / ${f1(r0.right)} (panel edges), y-centre ${f1(midY)}; closed at x ${f1(l1.left)} / ${f1(r1.right)} (window ${window.innerWidth}), hit at their centres, the stage 2 px past them; columns sum to the body; canvas painted throughout — ${ms(t0)}`;
    } finally {
      // Both panels open again BEFORE leaving (they are remembered per app
      // session): later image blocks click inside both.
      if (!rendered($("#imged-inspector"))) $<HTMLButtonElement>("#imged-insp-toggle")?.click();
      if (!rendered($("#imged-layers"))) $<HTMLButtonElement>("#imged-layers-toggle")?.click();
      await backHome(paths);
    }
  });
}
