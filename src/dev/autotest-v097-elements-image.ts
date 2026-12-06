// E2E blocks for 0.9.7: Elements in the image editor. DEV-only: imported
// lazily by autotest-v097.ts; nothing under src/image is imported statically
// (type-only imports are erased), every module the blocks drive is reached
// with `await import(...)`.
//
// ONE picture is written to the autotest scratch folder: 400×300, its left
// half red and its right half blue. ONE temporary project is made from it (a
// 560×380 transparent canvas, the photo at scale 1 at (80, 40)) and opened in
// the image editor by the first block; the second builds on it:
//   image-elements-cut-keeps-place — a lasso around the middle of the red
//     half keeps one element (one tile on the shelf, only while Cut out is the
//     tool); the piece deleted, the tile stays; a click on the tile places a
//     new "Cut-out 1" at the view's centre, red there on the stage and in the
//     export where the photo was blue or empty; one undo takes the layer away
//     and leaves the tile.
//   image-elements-missing-file — an element naming a picture that does not
//     exist: scrolled into view, its tile turns aria-disabled and dims, a
//     click shows the refusal and adds no layer and no step.
// The shelf is the last section of the properties panel, below a piece's
// settings, so every press on a tile first scrolls the panel to it.
// The project and the picture are deleted in finally, the remembered shape is
// put back, and the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { CutShapeKind, ProjectFile } from "../core/types";
import type { ImageEditorCtx, ViewController } from "../image/context";
import type { Layer } from "../image/layers";
import type { ToolState } from "../image/tool-state";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  session: ProjectSession;
  tools: Store<ToolState>;
  view: ViewController;
  selection: Store<string | null>;
  ctx: ImageEditorCtx;
  canvas: HTMLCanvasElement;
  renderNow(): void;
  layers(): readonly Layer[];
}
const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

type Pt = { x: number; y: number };
type Px = [number, number, number, number];

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });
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
const $$ = <E extends Element = HTMLElement>(sel: string): E[] => Array.from(document.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const f1 = (n: number): string => n.toFixed(1);
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));
const pxStr = (c: readonly number[]): string => `rgba(${c.join(",")})`;

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
}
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

/** One mouse pointer event, as the browser sends it to `target`. */
function send(target: EventTarget, type: string, c: Pt, buttons: number): void {
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: c.x,
      clientY: c.y,
      button: 0,
      buttons,
      pointerId: 73,
      pointerType: "mouse",
      isPrimary: true,
    }),
  );
}
/** A press, moves and a release on `target`, one frame per few moves. */
async function dragOn(target: EventTarget, pts: readonly Pt[]): Promise<void> {
  send(target, "pointerdown", pts[0]!, 1);
  for (let i = 1; i < pts.length; i++) {
    send(target, "pointermove", pts[i]!, 1);
    if (i % 4 === 0 || i === pts.length - 1) await frames(1);
  }
  send(target, "pointerup", pts[pts.length - 1]!, 0);
  await frames(2);
}
/** A mouse click as a pointer sends it: press, release, click (detail 1). */
async function clickEl(el: HTMLElement): Promise<void> {
  const r = el.getBoundingClientRect();
  const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  send(el, "pointerdown", c, 1);
  send(el, "pointerup", c, 0);
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, clientX: c.x, clientY: c.y }));
  await frames(2);
}

/** History depth: the session's undo stack (no public count). */
const steps = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;

interface Pixels {
  w: number;
  h: number;
  at(x: number, y: number): Px;
}
async function pixelsOf(blob: Blob): Promise<Pixels> {
  const bmp = await createImageBitmap(blob, { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  try {
    const w = bmp.width;
    const h = bmp.height;
    const c = new OffscreenCanvas(w, h);
    const g = c.getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    const data = g.getImageData(0, 0, w, h).data;
    return {
      w,
      h,
      at: (x, y) => {
        const i = (Math.floor(y) * w + Math.floor(x)) * 4;
        return [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!];
      },
    };
  } finally {
    bmp.close();
  }
}
const near = (a: Px, b: readonly number[], tol: number): boolean => a.every((v, i) => Math.abs(v - b[i]!) <= tol);

const RED: Px = [255, 0, 0, 255];
const BLUE: Px = [0, 0, 255, 255];

/** The canvas, the photo on it, and the lasso (canvas px): the lasso sits
 *  inside the red half (photo x 0..200 → canvas 80..280), well off the line. */
const W = 560;
const H = 380;
const PHOTO_W = 400;
const PHOTO_H = 300;
const LASSO_C: Pt = { x: 170, y: 190 };
const LASSO_R = 45;

const TILES = "#imged-inspector .elem-shelf__place";

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;
  const savedShape: CutShapeKind = settingsStore.get().cutShape;
  const paths: string[] = [];
  let picture = "";
  let dev: ImageDev | null = null;
  let photoId = "";
  /** the panels' state as the run found it (kept per app session, so an
   *  earlier block may have closed one) */
  let panelWasCollapsed = false;
  let layersWereCollapsed = false;

  const backHome = async (): Promise<void> => {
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
      console.error("image elements autotest: cleanup did not finish", e);
    }
    dev = null;
  };

  const live = (): ImageDev => {
    const d = dev;
    assert(d !== null && imageDev() === d && $(".imged") !== null, `the elements project is not open (on screen: ${onScreen()})`);
    return d!;
  };
  const exportPng = async (d: ImageDev): Promise<Pixels> => {
    const { renderImageExport } = await import("../image/render/export");
    const blob = await renderImageExport(d.session.project, { format: "png", quality: 100, outW: W, outH: H }, new AbortController().signal, () => {});
    const px = await pixelsOf(blob);
    assert(px.w === W && px.h === H, `the export is ${px.w}x${px.h}, not ${W}x${H}`);
    return px;
  };
  const tiles = (): HTMLButtonElement[] => $$<HTMLButtonElement>(TILES);
  const elementCount = (d: ImageDev): number => d.session.project.elements?.length ?? 0;
  /** Scroll the right-hand panel until `tile` shows, as a person scrolls to
   *  it: the shelf is the panel's LAST section, and a piece's settings above
   *  it are taller than the window, so it starts below the fold. Then prove
   *  a press lands on it: the panel ends inside the window (the panel itself
   *  scrolls, the page does not), the tile is inside the panel's box, and the
   *  point at its centre hits it. Never kept across a store change. */
  const reveal = async (tile: HTMLElement): Promise<Pt> => {
    tile.scrollIntoView({ block: "nearest" });
    await frames(1);
    const panel = $("#imged-inspector")!;
    const pr = panel.getBoundingClientRect();
    assert(pr.bottom <= window.innerHeight + 1, `the properties panel reaches y ${f1(pr.bottom)}, past the window's ${window.innerHeight}: the page, not the panel, would have to scroll`);
    const tr = tile.getBoundingClientRect();
    assert(tr.top >= pr.top - 1 && tr.bottom <= pr.bottom + 1, `the tile (y ${f1(tr.top)}..${f1(tr.bottom)}) is not inside the panel's view (y ${f1(pr.top)}..${f1(pr.bottom)}) after scrolling to it`);
    const c = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
    const hit = document.elementFromPoint(c.x, c.y);
    assert(hit === tile || (hit !== null && tile.contains(hit)), `a press on the tile lands on ${describeEl(hit)}`);
    return c;
  };

  /** The tile shows as things stand, with nothing scrolled: the settings of a
   *  selected piece are taller than the panel, and the shelf still rests in
   *  sight on the panel's bottom edge instead of starting below the fold. */
  const inSight = (tile: HTMLElement, when: string): void => {
    const panel = $("#imged-inspector")!;
    const over = panel.scrollHeight - panel.clientHeight;
    // else this proves nothing: everything would fit in the panel anyway
    assert(over > 40, `${when}: the panel's content is only ${over} px taller than the panel, so the shelf was never at risk`);
    assert(panel.scrollTop === 0, `${when}: the panel is already scrolled to ${panel.scrollTop}`);
    const pr = panel.getBoundingClientRect();
    const floor = Math.min(pr.bottom, window.innerHeight);
    const tr = tile.getBoundingClientRect();
    assert(tr.top >= pr.top - 1 && tr.bottom <= floor + 1, `${when}: the tile (y ${f1(tr.top)}..${f1(tr.bottom)}) is outside the panel's view (y ${f1(pr.top)}..${f1(floor)}) with nothing scrolled`);
    const c = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
    const hit = document.elementFromPoint(c.x, c.y);
    assert(hit === tile || (hit !== null && tile.contains(hit)), `${when}: a press on the tile lands on ${describeEl(hit)}`);
  };

  try {
    // ~2.5 s: a picture written and probed, one project opened, a lasso, two
    // exports, one placement (the photo is already decoded for the stage).
    await test("image-elements-cut-keeps-place", async () => {
      const t0 = performance.now();
      const tmp = (await ipc.tempProjectsDir()).replace(/[\\/]+$/, "");
      const scratch = dirName(tmp);
      assert(/taroting-autotest/i.test(scratch), `the scratch folder ${scratch} is not inside the autotest root (taroting-autotest): nothing written`);
      picture = `${scratch}\\autotest-elements-red-blue.png`;
      const oc = new OffscreenCanvas(PHOTO_W, PHOTO_H);
      const g = oc.getContext("2d")!;
      g.fillStyle = "#ff0000";
      g.fillRect(0, 0, PHOTO_W / 2, PHOTO_H);
      g.fillStyle = "#0000ff";
      g.fillRect(PHOTO_W / 2, 0, PHOTO_W / 2, PHOTO_H);
      const { saveBlob } = await import("../image/save");
      await saveBlob({ kind: "user", path: picture, sources: [] }, "png", await oc.convertToBlob({ type: "image/png" }));
      const info = await ipc.probeMedia(picture);
      assert(info.kind === "image" && info.width === PHOTO_W && info.height === PHOTO_H, `the picture probed as ${info.kind} ${info.width}x${info.height}`);

      const { createBlankImageProject } = await import("../core/image-project");
      const { addPhotoLayer } = await import("../image/layers");
      const name = `Autotest image elements ${Date.now().toString(36)}`;
      // the photo centred: canvas x 80..480, its colour line at x 280, the
      // view's centre; the lasso sits in the red half, away from where the
      // placement lands
      const made = addPhotoLayer(createBlankImageProject(name, W, H, "transparent"), info);
      photoId = made.trackId;
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, made.project);

      const prev = imageDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      const d = await until(
        () => {
          const x = imageDev();
          return x && x !== prev && $(".imged") && x.session.project.name === name ? x : null;
        },
        8_000,
        () => `the image editor on "${name}" — on screen: ${onScreen()}`,
      );
      dev = d;
      const st = await until(
        () => {
          const s = d.ctx.res.status(photoId);
          return s.state !== "loading" ? s : null;
        },
        4_000,
        () => "the photo to decode",
      );
      assert(st.state === "ready", `the photo failed to load: ${st.message ?? "no message"}`);
      const inspector = $("#imged-inspector");
      panelWasCollapsed = inspector?.classList.contains("imged-inspector--collapsed") ?? false;
      if (panelWasCollapsed) $<HTMLButtonElement>("#imged-insp-toggle")?.click();
      // the layers panel's row is read back below
      layersWereCollapsed = $("#imged-layers")?.classList.contains("imged-layers--collapsed") ?? false;
      if (layersWereCollapsed) $<HTMLButtonElement>("#imged-layers-toggle")?.click();
      await frames(2);
      assert($(".elem-shelf") === null, "the Elements shelf is there while Select is the tool");

      // A lasso around the middle of the red half.
      d.selection.set(photoId);
      d.tools.update((s) => ({ ...s, tool: "cutout", cutShape: "lasso" }));
      await frames(2);
      const { cutDrawer } = await import("../image/render/cut-slot");
      const surface = await until(() => (cutDrawer() !== null ? $<HTMLElement>("#imged-stage .imged-cut") : null), 3_000, () => "the Cut out surface with its code loaded");
      await frames(1);
      const shelf = await until(() => (rendered($(".elem-shelf")) ? $(".elem-shelf") : null), 2_000, () => "the Elements shelf with Cut out picked");
      assert(shelf.parentElement === inspector && inspector!.lastElementChild === shelf, `the shelf sits in ${describeEl(shelf.parentElement)} as child ${Array.from(shelf.parentElement?.children ?? []).indexOf(shelf)}, not last in the properties panel`);
      assert(tiles().length === 0, `the shelf shows ${tiles().length} tiles before any cut`);
      const ring: Pt[] = [];
      for (let i = 0; i <= 40; i++) {
        const a = (i / 40) * Math.PI * 2;
        ring.push(d.view.canvasToClient(LASSO_C.x + LASSO_R * Math.cos(a), LASSO_C.y + LASSO_R * Math.sin(a)));
      }
      const hit = document.elementFromPoint(ring[0]!.x, ring[0]!.y);
      assert(hit === surface || (hit !== null && surface.contains(hit)), `a press at the lasso's start lands on ${describeEl(hit)}, not the Cut out surface`);
      const n0 = d.layers().length;
      await dragOn(surface, ring);
      assert(d.layers().length === n0 + 1, `the lasso made ${d.layers().length - n0} layers, not 1`);
      const pieceId = d.selection.get() ?? "";
      assert(elementCount(d) === 1, `the cut kept ${elementCount(d)} elements, not 1`);
      await frames(2);
      const one = await until(() => (tiles().length === 1 && rendered(tiles()[0]!) ? tiles() : null), 2_000, () => `one rendered tile (${tiles().length} tiles)`);
      // the new piece is selected, so its settings fill the panel: the shelf
      // is in sight all the same, and a press on the tile lands on it
      inSight(one[0]!, "right after the cut");
      await reveal(one[0]!);

      // The piece deleted: the element stays.
      const { removeLayer } = await import("../image/layers");
      d.session.commit((p: ProjectFile) => removeLayer(p, pieceId));
      d.selection.set(null);
      await frames(2);
      assert(d.layers().length === n0, `deleting the piece left ${d.layers().length - n0} extra layers`);
      assert(elementCount(d) === 1 && tiles().length === 1, `after deleting the piece: ${elementCount(d)} elements, ${tiles().length} tiles`);

      // A click on the tile: a new piece at the view's centre.
      const before = await exportPng(d);
      const sr = d.ctx.stage.getBoundingClientRect();
      const c = d.view.clientToCanvas(sr.left + sr.width / 2, sr.top + sr.height / 2);
      // points inside the placed disc where the photo is NOT red today (its
      // blue half or the empty canvas): each must turn red, for one reason
      const probes: Pt[] = [];
      for (const [dx, dy] of [
        [0, 0],
        [25, 0],
        [-25, 0],
        [0, 25],
        [0, -25],
        [18, 18],
        [-18, -18],
      ] as const) {
        const p = { x: Math.round(c.x + dx), y: Math.round(c.y + dy) };
        if (p.x >= 0 && p.y >= 0 && p.x < W && p.y < H && !near(before.at(p.x, p.y), RED, 40)) probes.push(p);
      }
      assert(probes.length >= 2, `the view's centre (${f1(c.x)}, ${f1(c.y)}) has only ${probes.length} non-red points around it: the placement would prove nothing`);
      const depth = steps(d.session);
      // the panel above the shelf changed with the selection: find the tile
      // again and scroll to it before pressing it
      const tile = tiles()[0]!;
      await reveal(tile);
      await clickEl(tile);
      await until(() => d.layers().length === n0 + 1, 3_000, () => `the click to place a piece (${d.layers().length - n0} new layers)`);
      assert(steps(d.session) === depth + 1, `the placement made ${steps(d.session) - depth} steps, not 1`);
      const placed = d.layers().find((l) => l.trackId === d.selection.get());
      assert(placed?.clip.piece !== undefined && placed.clip.piece.shape?.k === "lasso", `the selected layer is ${placed?.name ?? "nothing"} (${JSON.stringify(placed?.clip.piece ?? null)}), not a placed lasso piece`);
      assert(placed!.name === "Cut-out 1", `the placed piece is named "${placed!.name}", not "Cut-out 1"`);
      assert(elementCount(d) === 1, `placing changed the elements to ${elementCount(d)}`);
      await frames(2);
      const row = $(`[data-track="${placed!.trackId}"] .media-row__name`);
      assert(rendered(row) && row!.textContent === "Cut-out 1", `the layers panel row reads "${row?.textContent ?? "nothing"}"`);

      // On the stage: red at the centre.
      d.renderNow();
      const v = d.view.store.get();
      const sx = Math.floor(v.panX + (c.x + 0.5) * v.zoom);
      const sy = Math.floor(v.panY + (c.y + 0.5) * v.zoom);
      const onStage = Array.from(d.canvas.getContext("2d")!.getImageData(sx, sy, 1, 1).data) as Px;
      assert(near(onStage, RED, 3), `the stage shows ${pxStr(onStage)} at the view's centre, not red`);
      // In the export: every probe red now.
      const after = await exportPng(d);
      const bad = probes.filter((p) => !near(after.at(p.x, p.y), RED, 3)).map((p) => `(${p.x},${p.y}) ${pxStr(after.at(p.x, p.y))}, was ${pxStr(before.at(p.x, p.y))}`);
      assert(bad.length === 0, `not red where the piece was placed: ${bad.join("; ")}`);
      const blueStill = after.at(80 + PHOTO_W - 20, 40 + 20);
      assert(near(blueStill, BLUE, 3), `the photo's far corner turned ${pxStr(blueStill)}`);

      // One undo: the layer goes, the tile stays.
      d.session.undo();
      await frames(2);
      assert(d.layers().length === n0, `the undo left ${d.layers().length - n0} extra layers`);
      assert(elementCount(d) === 1 && tiles().length === 1, `after the undo: ${elementCount(d)} elements, ${tiles().length} tiles`);
      return `a lasso kept 1 element; the tile stayed after the piece was deleted; the click placed "Cut-out 1" at (${f1(c.x)}, ${f1(c.y)}), red on the stage and at ${probes.length} export points that were not red; one undo removed it, the tile stayed — ${ms(t0)}`;
    });

    // ~0.5 s: one commit, a failed stat, a click.
    await test("image-elements-missing-file", async () => {
      const t0 = performance.now();
      const d = live();
      const start = steps(d.session);
      try {
        const kept = d.session.project.elements?.[0];
        if (kept === undefined || kept.t !== "photo") throw new Error("the first block kept no photo element");
        const gone = `${dirName(picture)}\\autotest-elements-missing-${Date.now().toString(36)}.png`;
        const missing = { ...kept, id: `autotest-missing-${Date.now().toString(36)}`, media: { ...kept.media, path: gone } };
        d.session.commit((p: ProjectFile) => ({ ...p, elements: [...(p.elements ?? []), missing] }));
        await frames(2);
        assert(d.tools.get().tool === "cutout", `the tool is ${d.tools.get().tool}, not Cut out`);
        // A tile learns its photo is missing when its thumbnail is drawn,
        // and a thumbnail is drawn only for a tile in view (or on a click):
        // a person sees the tile dim once the shelf is scrolled into sight.
        const fresh = await until(() => (tiles().length === 2 ? tiles()[0] : null), 2_000, () => `two tiles (${tiles().length})`);
        await reveal(fresh);
        const blocked = await until(
          () => {
            const b = tiles().filter((t) => t.getAttribute("aria-disabled") === "true");
            return tiles().length === 2 && b.length === 1 ? b : null;
          },
          3_000,
          () => `one blocked tile of two (${tiles().length} tiles, ${tiles().filter((t) => t.getAttribute("aria-disabled") === "true").length} blocked)`,
        );
        // newest first: the missing one leads
        assert(tiles()[0] === blocked[0], "the blocked tile is not the newest (first) one");
        const dim = getComputedStyle(blocked[0]!).opacity;
        assert(dim === "0.5", `the blocked tile is drawn at opacity ${dim}, not dimmed to 0.5`);
        await reveal(blocked[0]!);
        const { PHOTO_ELEMENT_REFUSED } = await import("../image/cut/elements");
        const shown = (): number => $$(".toast").filter((t) => rendered(t) && (t.textContent ?? "").startsWith(PHOTO_ELEMENT_REFUSED)).length;
        const t1 = shown();
        const n0 = d.layers().length;
        const depth = steps(d.session);
        await clickEl(blocked[0]!);
        await until(() => shown() > t1, 2_000, () => `the toast "${PHOTO_ELEMENT_REFUSED}"`);
        assert(d.layers().length === n0, `the refused tile added ${d.layers().length - n0} layers`);
        assert(steps(d.session) === depth, `the refused tile made ${steps(d.session) - depth} steps`);
        assert(blocked[0]!.getAttribute("aria-disabled") === "true", "the tile is no longer blocked after the refusal");
        return `the missing picture's tile, scrolled into view, is aria-disabled at opacity ${dim}; a click shows the refusal, no layer, no step — ${ms(t0)}`;
      } finally {
        for (let i = 0; i < 10 && steps(d.session) > start; i++) d.session.undo();
      }
    });
  } finally {
    try {
      const d = imageDev();
      if (d) d.tools.update((s) => ({ ...s, tool: "select" }));
      if (panelWasCollapsed && !$("#imged-inspector")?.classList.contains("imged-inspector--collapsed")) $<HTMLButtonElement>("#imged-insp-toggle")?.click();
      if (layersWereCollapsed && !$("#imged-layers")?.classList.contains("imged-layers--collapsed")) $<HTMLButtonElement>("#imged-layers-toggle")?.click();
    } catch {
      /* the editor may already be gone */
    }
    await backHome();
    for (const p of paths) await ipc.deleteProject(p).catch(() => {});
    if (picture) await removeTestFile(picture).catch(() => {});
    if (settingsStore.get().cutShape !== savedShape) await updateSettings({ cutShape: savedShape }).catch(() => {});
  }
}
