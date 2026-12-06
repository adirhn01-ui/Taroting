// E2E blocks for 0.9.7: Cut out in the image editor. DEV-only: imported
// lazily by autotest-v097.ts; nothing under src/image is imported statically
// (type-only imports are erased), every module the blocks drive is reached
// with `await import(...)`.
//
// ONE picture is written to the autotest scratch folder: 320×240, its left
// half red and its right half blue. ONE temporary project is made from it (a
// 480×320 transparent canvas, the photo at scale 1 at (80, 40), so the photo
// is neither the canvas size nor at 0) and opened in the image editor by the
// first block; the blocks after it build on each other in that project:
//   image-cutout-plain-project    — the project with no cut opens without
//     the cut drawing or the tool's code; an edit saved holds no cut key.
//   image-cutout-lasso-transparent — C picks Cut out and opens nothing; the
//     real button opens the four shapes; Lasso picked there; a pointer lasso
//     around the red half: "Cut-out 1" directly above the photo, the export
//     red at the centre and unchanged away from the outline.
//   image-cutout-move-reveals-spot — the piece dragged 160 px right through
//     the cut surface: the old centre is empty (alpha 0), the new one red over
//     the blue half; a side handle is the element at its own centre.
//   image-cutout-fill-behind      — the inspector's None shows the red again,
//     a colour paints the spot green, two undos empty it again.
//   image-cutout-squish           — the right side handle dragged 50 px: the
//     piece's box on screen 50 px wider, its left side and height unchanged.
//   image-cutout-across-spot      — a rectangle cut across half the spot,
//     moved to the empty margin: it shows the spot (alpha 0) and the red.
//   image-cutout-polygon-undo     — four corner clicks and Enter cut a
//     polygon; one Ctrl+Z takes it back to identical export pixels.
//   image-cutout-refusal          — a cut over a text layer with no photo
//     under it says so and adds no layer.
//   image-cutout-turned-photo     — everything undone, the photo turned 90°,
//     a rectangle cut across its colour line and moved: the hole is exactly
//     where the outline was drawn, the piece shows the same colours the same
//     way up.
// The project and the picture are deleted in finally, the remembered shape is
// put back, and the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { ipc, mediaUrl } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import { normalizeChord } from "../core/shortcuts";
import type { Store } from "../core/store";
import { DEFAULT_SHORTCUTS } from "../core/types";
import type { ActionId, CutShapeKind, ProjectFile } from "../core/types";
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
      pointerId: 71,
      pointerType: "mouse",
      isPrimary: true,
    }),
  );
}
/** A press, moves and a release on `target`, one frame per move (moves paint per frame). */
async function dragOn(target: EventTarget, pts: readonly Pt[]): Promise<void> {
  send(target, "pointerdown", pts[0]!, 1);
  for (let i = 1; i < pts.length; i++) {
    send(target, "pointermove", pts[i]!, 1);
    if (i % 4 === 0 || i === pts.length - 1) await frames(1);
  }
  send(target, "pointerup", pts[pts.length - 1]!, 0);
  await frames(2);
}
/** `n` evenly spaced points from a to b, both ends included. */
const line = (a: Pt, b: Pt, n = 6): Pt[] => Array.from({ length: n + 1 }, (_, i) => ({ x: a.x + ((b.x - a.x) * i) / n, y: a.y + ((b.y - a.y) * i) / n }));

/** The live binding for `action` (the Shortcuts card can change it). */
function chordFor(action: ActionId): string {
  const stored = (settingsStore.get().shortcuts as Partial<Record<ActionId, string>>)[action];
  return typeof stored === "string" && stored !== "" ? stored : DEFAULT_SHORTCUTS[action];
}
/** A keydown for a stored chord ("Ctrl+Z"), as a keyboard sends it. */
function chordEvent(stored: string): KeyboardEvent {
  const parts = normalizeChord(stored).split("+");
  const key = parts[parts.length - 1] ?? "";
  const shift = parts.includes("Shift");
  const single = key.length === 1;
  return new KeyboardEvent("keydown", {
    key: single ? (shift ? key.toUpperCase() : key.toLowerCase()) : key,
    code: single ? (/[A-Z]/i.test(key) ? `Key${key.toUpperCase()}` : /[0-9]/.test(key) ? `Digit${key}` : "") : key,
    ctrlKey: parts.includes("Ctrl"),
    altKey: parts.includes("Alt"),
    shiftKey: shift,
    bubbles: true,
    cancelable: true,
  });
}
/** A plain key pressed with nothing focused (window capture, then the shortcuts). */
function pressKey(key: string, code: string): void {
  (document.activeElement as HTMLElement | null)?.blur?.();
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true }));
}

/** History depth: the session's undo stack (no public count). */
const steps = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;

/** Decoded RGBA of an encoded picture. */
interface Pixels {
  w: number;
  h: number;
  data: Uint8ClampedArray;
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
      data,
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
const GREEN: Px = [0, 255, 0, 255];

/** The canvas, the photo on it, and the lasso of the first cut (canvas px). */
const W = 480;
const H = 320;
const PHOTO_W = 320;
const PHOTO_H = 240;
const LASSO_C: Pt = { x: 160, y: 160 };
const LASSO_R = 40;
/** How far the first piece is moved, and the rectangle cut across its spot. */
const MOVE_1 = 160;
const RECT_2 = { x0: 160, y0: 130, x1: 220, y1: 190 };
const MOVE_2 = -150;

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;
  const savedShape: CutShapeKind = settingsStore.get().cutShape;
  const paths: string[] = [];
  let picture = "";
  let dev: ImageDev | null = null;
  /** History depth once the project is open, before any cut. */
  let baseDepth = 0;
  let pieceId = "";
  let photoId = "";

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
      console.error("image cut-out autotest: cleanup did not finish", e);
    }
    dev = null;
  };

  /** The open editor of the shared project; a block after a failed open fails here. */
  const live = (): ImageDev => {
    const d = dev;
    assert(d !== null && imageDev() === d && $(".imged") !== null, `the cut-out project is not open (on screen: ${onScreen()})`);
    return d!;
  };
  const exportPng = async (d: ImageDev): Promise<Pixels> => {
    const { renderImageExport } = await import("../image/render/export");
    const blob = await renderImageExport(d.session.project, { format: "png", quality: 100, outW: W, outH: H }, new AbortController().signal, () => {});
    const px = await pixelsOf(blob);
    assert(px.w === W && px.h === H, `the export is ${px.w}x${px.h}, not ${W}x${H}`);
    return px;
  };
  const client = (d: ImageDev, x: number, y: number): Pt => d.view.canvasToClient(x, y);
  /** The Cut out surface, once it is there and its drawing code has loaded. */
  const cutSurface = async (d: ImageDev): Promise<HTMLElement> => {
    const { cutDrawer } = await import("../image/render/cut-slot");
    const s = await until(() => (cutDrawer() !== null ? $<HTMLElement>("#imged-stage .imged-cut") : null), 3_000, () => `the Cut out surface with its code loaded (tool ${d.tools.get().tool})`);
    // the tool marks itself ready in the same turn the slot fills; one frame settles it
    await frames(1);
    return s;
  };
  /** The surface must be what a real press at `c` lands on. */
  const surfaceAt = (s: HTMLElement, c: Pt, what: string): void => {
    const hit = document.elementFromPoint(c.x, c.y);
    assert(hit === s || (hit !== null && s.contains(hit)), `${what}: a press at (${f1(c.x)}, ${f1(c.y)}) lands on ${describeEl(hit)}, not the Cut out surface`);
  };
  const useShape = async (d: ImageDev, shape: CutShapeKind): Promise<HTMLElement> => {
    d.tools.update((s) => ({ ...s, tool: "cutout", cutShape: shape }));
    await frames(2);
    return cutSurface(d);
  };

  try {
    await test("image-cutout-plain-project", async () => {
      const t0 = performance.now();
      const tmp = (await ipc.tempProjectsDir()).replace(/[\\/]+$/, "");
      const scratch = dirName(tmp);
      assert(/taroting-autotest/i.test(scratch), `the scratch folder ${scratch} is not inside the autotest root (taroting-autotest): nothing written`);
      picture = `${scratch}\\autotest-cutout-red-blue.png`;
      // Left half red, right half blue: every cut below reads which half it took.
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
      const name = `Autotest image cut-out ${Date.now().toString(36)}`;
      const made = addPhotoLayer(createBlankImageProject(name, W, H, "transparent"), info);
      photoId = made.trackId;
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, made.project);

      const { cutDrawer } = await import("../image/render/cut-slot");
      const slotBefore = cutDrawer() !== null;
      const cutEntries = (): number => performance.getEntriesByType("resource").filter((e) => /cut-(draw|tool|model)/.test(e.name)).length;
      const entriesBefore = cutEntries();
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
      await frames(2);
      d.renderNow();
      // The photo really is on the stage: red at the red half's centre.
      const v = d.view.store.get();
      const stageAt = (x: number, y: number): Px => {
        const sx = Math.floor(v.panX + (x + 0.5) * v.zoom);
        const sy = Math.floor(v.panY + (y + 0.5) * v.zoom);
        return Array.from(d.canvas.getContext("2d")!.getImageData(sx, sy, 1, 1).data) as Px;
      };
      const onStage = stageAt(LASSO_C.x, LASSO_C.y);
      const blueSide = stageAt(LASSO_C.x + MOVE_1, LASSO_C.y);
      assert(near(onStage, RED, 2) && near(blueSide, BLUE, 2), `the stage shows ${pxStr(onStage)} and ${pxStr(blueSide)} over the two halves, not red and blue: the photo is not painted`);

      assert(cutEntries() === entriesBefore, "opening a project without a cut fetched Cut out code");
      if (!slotBefore) assert(cutDrawer() === null, "opening a project without a cut loaded the cut drawing code");
      assert($("#imged-stage .imged-cut") === null, "the Cut out surface exists while Select is the tool");

      // An edit, saved: the file has it, and none of the 0.9.7 cut keys.
      const { renameLayer } = await import("../image/layers");
      d.session.commit((p) => renameLayer(p, photoId, "Red and blue"));
      await d.session.save();
      const res = await fetch(mediaUrl(path), { cache: "no-store" });
      assert(res.ok, `reading the saved project back failed: HTTP ${res.status}`);
      const text = await res.text();
      assert(text.includes('"Red and blue"'), "the saved file does not hold the rename: the save did not happen");
      const keys = ['"piece"', '"holes"', '"sy"', '"elements"', '"cutShape"'].filter((k) => text.includes(k));
      assert(keys.length === 0, `a project without a cut saved with ${keys.join(", ")}`);
      baseDepth = steps(d.session);
      return `opened with no cut code (slot ${slotBefore ? "already filled before" : "empty"}, ${cutEntries() - entriesBefore} new cut fetches); the stage shows ${pxStr(onStage)}; the saved edit holds no cut key — ${ms(t0)}`;
    });

    await test("image-cutout-lasso-transparent", async () => {
      const t0 = performance.now();
      const d = live();
      d.selection.set(photoId);
      d.tools.update((s) => ({ ...s, tool: "select" }));
      await frames(2);
      const flyout = (): HTMLElement | null => $(".imged-brush__flyout");

      // C: the tool with its remembered shape, and no pop-up.
      (document.activeElement as HTMLElement | null)?.blur?.();
      window.dispatchEvent(chordEvent(chordFor("pdfCutOut")));
      await until(() => d.tools.get().tool === "cutout", 1_000, () => `${chordFor("pdfCutOut")} to pick Cut out (tool ${d.tools.get().tool})`);
      await frames(2);
      assert(!rendered(flyout()), `${chordFor("pdfCutOut")} opened the shape pop-up`);
      await cutSurface(d);
      pressKey("Escape", "Escape");
      await until(() => d.tools.get().tool === "select", 1_000, () => `Escape to go back to Select (tool ${d.tools.get().tool})`);

      // The button: the tool AND the four shapes, on the first click.
      await frames(2);
      const btn = $<HTMLButtonElement>('#imged-tools [data-tool="cutout"]');
      assert(rendered(btn), "the Cut out button is not rendered on the tool row");
      const tip = btn!.title;
      btn!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      const rows = await until(
        () => {
          const r = $$<HTMLButtonElement>(".imged-brush__flyout .ink-preset[data-shape]");
          return r.length === 4 && r.every(rendered) && rendered(flyout()) ? r : null;
        },
        3_000,
        () => `the four shapes in the pop-up after one click (tool ${d.tools.get().tool})`,
      );
      assert(d.tools.get().tool === "cutout", `the click picked ${d.tools.get().tool}`);
      const labels = rows.map((r) => r.getAttribute("aria-label")).join(",");
      assert(labels === "Rectangle,Ellipse,Lasso,Polygon", `the pop-up's rows are [${labels}]`);
      rows[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      await frames(2);
      assert(d.tools.get().cutShape === "lasso", `the Lasso row set the shape to ${d.tools.get().cutShape}`);
      assert(settingsStore.get().cutShape === "lasso", `Settings remembers ${settingsStore.get().cutShape}, not lasso`);
      assert(!rendered(flyout()), "picking Lasso left the pop-up open");

      const surface = await cutSurface(d);
      const before = await exportPng(d);
      const layersBefore = d.layers().length;
      const ring: Pt[] = [];
      for (let i = 0; i <= 40; i++) {
        const a = (i / 40) * Math.PI * 2;
        ring.push(client(d, LASSO_C.x + LASSO_R * Math.cos(a), LASSO_C.y + LASSO_R * Math.sin(a)));
      }
      surfaceAt(surface, ring[0]!, "the lasso's start");
      await dragOn(surface, ring);
      const ls = d.layers();
      assert(ls.length === layersBefore + 1, `the lasso made ${ls.length - layersBefore} layers, not 1`);
      const at = ls.findIndex((l) => l.trackId === photoId);
      const piece = ls[at - 1];
      assert(piece !== undefined && piece.clip.piece?.shape?.k === "lasso", `the layer above the photo is ${piece?.name ?? "nothing"} (${JSON.stringify(piece?.clip.piece ?? null)}), not a lasso cut-out`);
      pieceId = piece!.trackId;
      assert(d.selection.get() === pieceId, "the new cut-out is not selected");
      assert(d.tools.get().tool === "cutout", `the tool went to ${d.tools.get().tool} after the cut`);
      await frames(2);
      const row = $(`[data-track="${pieceId}"] .media-row__name`);
      assert(rendered(row) && row!.textContent === "Cut-out 1", `the layers panel row reads "${row?.textContent ?? "nothing"}", not "Cut-out 1"`);

      const after = await exportPng(d);
      const mid = after.at(LASSO_C.x, LASSO_C.y);
      assert(near(mid, RED, 1), `the export at the lasso's centre is ${pxStr(mid)}, not red`);
      // Away from the outline the picture is exactly what it was (the edge band
      // allows for the outline's smoothing and its soft edge).
      const v = d.view.store.get();
      const band = 3 + 2 * (v.zoom > 0 ? (v.dpr || 1) / v.zoom : 1);
      let diff = 0;
      let firstDiff = "";
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const r = Math.hypot(x + 0.5 - LASSO_C.x, y + 0.5 - LASSO_C.y);
          if (Math.abs(r - LASSO_R) <= band) continue;
          const i = (y * W + x) * 4;
          for (let k = 0; k < 4; k++) {
            if (Math.abs(after.data[i + k]! - before.data[i + k]!) > 1) {
              diff++;
              if (!firstDiff) firstDiff = `(${x},${y}) ${pxStr(before.at(x, y))} → ${pxStr(after.at(x, y))}`;
              break;
            }
          }
        }
      }
      assert(diff === 0, `the cut changed ${diff} export pixels away from its outline, first ${firstDiff}`);
      return `C picks Cut out with no pop-up; the button ("${tip}") opens [${labels}]; Lasso remembered; "Cut-out 1" above the photo, export red at the centre, unchanged beyond ${f1(band)} px of the outline — ${ms(t0)}`;
    });

    await test("image-cutout-move-reveals-spot", async () => {
      const t0 = performance.now();
      const d = live();
      assert(pieceId !== "", "no cut-out from the lasso block");
      const surface = await cutSurface(d);
      const from = client(d, LASSO_C.x, LASSO_C.y);
      surfaceAt(surface, from, "the piece's centre");
      const x0 = d.layers().find((l) => l.trackId === pieceId)!.transform.x;
      const depth = steps(d.session);
      await dragOn(surface, line(from, client(d, LASSO_C.x + MOVE_1, LASSO_C.y), 8));
      const moved = d.layers().find((l) => l.trackId === pieceId)!;
      assert(Math.abs(moved.transform.x - x0 - MOVE_1) < 0.5, `the piece moved ${f1(moved.transform.x - x0)} canvas px, not ${MOVE_1}`);
      assert(steps(d.session) === depth + 1, `the move took ${steps(d.session) - depth} steps, not 1`);
      assert(d.tools.get().tool === "cutout" && d.layers().length === 2, "the press on the piece cut instead of moving it");
      const out = await exportPng(d);
      const old = out.at(LASSO_C.x, LASSO_C.y);
      const now = out.at(LASSO_C.x + MOVE_1, LASSO_C.y);
      assert(old[3] === 0, `the spot the piece left is ${pxStr(old)}, not empty (Transparent)`);
      // the photo is blue there: red can only be the piece
      assert(near(now, RED, 1), `the moved piece's centre is ${pxStr(now)}, not red`);
      await frames(2);
      const handle = $<HTMLElement>('#imged-stage .imged-select [data-handle="side-right"]');
      assert(rendered(handle), "the piece's right side handle is not shown under Cut out");
      const r = handle!.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      assert(hit === handle, `the right side handle's centre hits ${describeEl(hit)}`);
      return `moved ${MOVE_1} px in one step; old centre ${pxStr(old)}, new ${pxStr(now)}; the side handle is on top — ${ms(t0)}`;
    });

    await test("image-cutout-fill-behind", async () => {
      const t0 = performance.now();
      const d = live();
      d.selection.set(pieceId);
      await frames(2);
      const none = await until(
        () => $$<HTMLButtonElement>('.imged-insp-bg[aria-label="Fill behind"] button').find((b) => b.textContent === "None" && rendered(b)),
        2_000,
        () => "the inspector's Fill behind None",
      );
      const depth = steps(d.session);
      none.click();
      await frames(2);
      assert(steps(d.session) === depth + 1, `None took ${steps(d.session) - depth} steps`);
      const a = (await exportPng(d)).at(LASSO_C.x, LASSO_C.y);
      assert(near(a, RED, 1), `with None the spot shows ${pxStr(a)}, not the red it was`);
      const { setPieceFill } = await import("../image/layers");
      d.session.commit((p) => setPieceFill(p, pieceId, "#00ff00"));
      await frames(2);
      const b = (await exportPng(d)).at(LASSO_C.x, LASSO_C.y);
      assert(near(b, GREEN, 1), `with #00ff00 the spot shows ${pxStr(b)}, not green`);
      d.session.undo();
      d.session.undo();
      await frames(2);
      const c = (await exportPng(d)).at(LASSO_C.x, LASSO_C.y);
      assert(c[3] === 0, `two undos leave the spot ${pxStr(c)}, not empty`);
      return `None ${pxStr(a)}, green ${pxStr(b)}, two undos ${pxStr(c)} — ${ms(t0)}`;
    });

    await test("image-cutout-squish", async () => {
      const t0 = performance.now();
      const d = live();
      d.selection.set(pieceId);
      await frames(2);
      const box = $<HTMLElement>("#imged-stage .imged-select .stage-overlay__selbox");
      const handle = $<HTMLElement>('#imged-stage .imged-select [data-handle="side-right"]');
      assert(rendered(box) && rendered(handle), "the piece's box or its right side handle is not shown");
      const b0 = box!.getBoundingClientRect();
      const r = handle!.getBoundingClientRect();
      const c0 = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      const depth = steps(d.session);
      // pressed on the handle (the stage hears it), moved and let go anywhere
      send(handle!, "pointerdown", c0, 1);
      for (const p of line(c0, { x: c0.x + 50, y: c0.y }, 5).slice(1)) {
        send(handle!, "pointermove", p, 1);
        await frames(1);
      }
      send(handle!, "pointerup", { x: c0.x + 50, y: c0.y }, 0);
      await frames(2);
      const b1 = $<HTMLElement>("#imged-stage .imged-select .stage-overlay__selbox")!.getBoundingClientRect();
      assert(Math.abs(b1.width - b0.width - 50) <= 1, `the box went from ${f1(b0.width)} to ${f1(b1.width)} px wide, not 50 wider`);
      assert(Math.abs(b1.left - b0.left) <= 1, `the left side moved from ${f1(b0.left)} to ${f1(b1.left)}`);
      assert(Math.abs(b1.height - b0.height) <= 1, `the height went from ${f1(b0.height)} to ${f1(b1.height)}`);
      assert(steps(d.session) === depth + 1, `the squish took ${steps(d.session) - depth} steps`);
      const t = d.layers().find((l) => l.trackId === pieceId)!.transform;
      assert(t.sy !== undefined && t.sy < 1, `the squished piece stores sy ${t.sy}`);

      // The panel names both sides of a squished piece: one Scale could only
      // say its width's.
      const numField = (label: string): HTMLInputElement | null => {
        for (const f of $$("#imged-inspector .insp-field")) if (f.querySelector("label")?.textContent === label) return f.querySelector("input");
        return null;
      };
      const pct = (k: number): string => String(Number((k * 100).toFixed(2)));
      const wIn = numField("Width (%)");
      const hIn = numField("Height (%)");
      assert(rendered(wIn) && rendered(hIn), `a squished piece shows Width (%) ${rendered(wIn) ? "" : "not "}on screen and Height (%) ${rendered(hIn) ? "" : "not "}on screen`);
      assert(!rendered(numField("Scale (%)")), "a squished piece still shows the one Scale (%) field");
      const turned = t.rotate === 90 || t.rotate === 270;
      const wantW = pct(turned ? t.scale * t.sy! : t.scale);
      const wantH = pct(turned ? t.scale : t.scale * t.sy!);
      assert(wIn!.value === wantW && hIn!.value === wantH && wantW !== wantH, `the fields read ${wIn!.value} / ${hIn!.value}, the piece is ${wantW} / ${wantH}`);
      // a typed height changes the height alone, in one step
      hIn!.value = String(Number(wantH) / 2);
      hIn!.dispatchEvent(new Event("input", { bubbles: true }));
      hIn!.dispatchEvent(new Event("change", { bubbles: true }));
      await frames(2);
      const b2 = $<HTMLElement>("#imged-stage .imged-select .stage-overlay__selbox")!.getBoundingClientRect();
      assert(Math.abs(b2.height - b1.height / 2) <= 1 && Math.abs(b2.width - b1.width) <= 1, `half the height typed: the box went from ${f1(b1.width)}x${f1(b1.height)} to ${f1(b2.width)}x${f1(b2.height)}`);
      assert(steps(d.session) === depth + 2, `the typed height took ${steps(d.session) - depth - 1} steps`);
      d.session.undo();
      await frames(2);
      const b3 = $<HTMLElement>("#imged-stage .imged-select .stage-overlay__selbox")!.getBoundingClientRect();
      assert(Math.abs(b3.height - b1.height) <= 1 && numField("Height (%)")?.value === wantH, `after the undo the box is ${f1(b3.height)} px tall and Height (%) reads ${numField("Height (%)")?.value}, not ${f1(b1.height)} and ${wantH}`);
      return `box ${f1(b0.width)}x${f1(b0.height)} → ${f1(b1.width)}x${f1(b1.height)}, left ${f1(b0.left)} → ${f1(b1.left)}, sy ${t.sy!.toFixed(3)}; Width ${wantW} %, Height ${wantH} % — ${ms(t0)}`;
    });

    await test("image-cutout-across-spot", async () => {
      const t0 = performance.now();
      const d = live();
      const surface = await useShape(d, "rect");
      const n0 = d.layers().length;
      const a = client(d, RECT_2.x0, RECT_2.y0);
      surfaceAt(surface, a, "the rectangle's corner");
      await dragOn(surface, line(a, client(d, RECT_2.x1, RECT_2.y1), 6));
      assert(d.layers().length === n0 + 1, `the rectangle made ${d.layers().length - n0} layers`);
      const second = d.selection.get()!;
      const l2 = d.layers().find((l) => l.trackId === second)!;
      assert(l2.clip.piece !== undefined && (l2.clip.holes ?? []).some((h) => h.of === pieceId), "the second piece does not carry the first piece's spot");
      // moved into the empty margin, so what shows there is the piece alone
      const inside = client(d, (RECT_2.x0 + RECT_2.x1) / 2, (RECT_2.y0 + RECT_2.y1) / 2);
      await dragOn(surface, line(inside, client(d, (RECT_2.x0 + RECT_2.x1) / 2 + MOVE_2, (RECT_2.y0 + RECT_2.y1) / 2), 8));
      const out = await exportPng(d);
      // (180, 160): inside the first spot and the rectangle; (215, 135): outside
      // the spot, inside the rectangle, red on the photo
      const spot = out.at(180 + MOVE_2, 160);
      const red = out.at(215 + MOVE_2, 135);
      assert(spot[3] === 0, `where the earlier spot was, the moved piece shows ${pxStr(spot)}, not empty`);
      assert(near(red, RED, 1), `beside the spot the moved piece shows ${pxStr(red)}, not red`);
      return `piece 2 carries the spot: ${pxStr(spot)} there, ${pxStr(red)} beside it — ${ms(t0)}`;
    });

    await test("image-cutout-polygon-undo", async () => {
      const t0 = performance.now();
      const d = live();
      const surface = await useShape(d, "polygon");
      const before = await exportPng(d);
      const n0 = d.layers().length;
      const corners = [
        [260, 50],
        [380, 55],
        [360, 100],
        [270, 95],
      ].map(([x, y]) => client(d, x!, y!));
      surfaceAt(surface, corners[0]!, "the polygon's first corner");
      for (const c of corners) {
        send(surface, "pointerdown", c, 1);
        send(surface, "pointerup", c, 0);
        await frames(1);
      }
      assert(d.layers().length === n0, "the polygon cut before it was closed");
      assert($(".imged-cut-drafting") !== null, "the stage is not marked as drafting while the polygon is open");
      // an SVG circle: measured by its own box (it is no HTMLElement)
      const ring = $<SVGCircleElement>("#imged-stage .imged-cut__first");
      if (!ring) throw new Error("the open polygon's first-corner ring is not drawn");
      const rr = ring.getBoundingClientRect();
      assert(
        rr.width > 0 && rr.height > 0 && getComputedStyle(ring).visibility !== "hidden",
        "the open polygon's first-corner ring has no size on screen",
      );
      const off = Math.hypot(rr.left + rr.width / 2 - corners[0]!.x, rr.top + rr.height / 2 - corners[0]!.y);
      assert(off <= 1.5, `the first-corner ring sits ${f1(off)} px off the first corner`);
      pressKey("Enter", "Enter");
      await frames(2);
      assert(d.layers().length === n0 + 1, `Enter made ${d.layers().length - n0} layers, not 1`);
      const made = d.layers().find((l) => l.trackId === d.selection.get());
      assert(made?.clip.piece?.shape?.k === "polygon", `the new piece's outline is ${JSON.stringify(made?.clip.piece?.shape ?? null)}`);
      window.dispatchEvent(chordEvent(chordFor("undo")));
      await frames(2);
      assert(d.layers().length === n0, `${chordFor("undo")} left ${d.layers().length - n0} extra layers`);
      const after = await exportPng(d);
      let diff = 0;
      for (let i = 0; i < after.data.length; i++) if (after.data[i] !== before.data[i]) diff++;
      assert(diff === 0, `after the undo ${diff} export bytes differ from before the cut`);
      return `four corners + Enter cut a polygon; ${chordFor("undo")} gives identical export pixels — ${ms(t0)}`;
    });

    await test("image-cutout-refusal", async () => {
      const t0 = performance.now();
      const d = live();
      const { addTextLayer } = await import("../image/layers");
      const { newTextGen } = await import("../image/text/text-style");
      const depth = steps(d.session);
      // a text layer in the top margin, where no photo is
      d.session.commit((p) => addTextLayer(p, { ...newTextGen(d.tools.get(), 1, 1), text: "Cut" }, 80, 24, { x: 200, y: 12 }).project);
      try {
        const surface = await useShape(d, "rect");
        const n0 = d.layers().length;
        const msg = "Cut out works on photos. There's no photo inside that outline.";
        const shown = (): number => $$(".toast").filter((t) => rendered(t) && (t.textContent ?? "").startsWith(msg)).length;
        const t1 = shown();
        const a = client(d, 150, 3);
        surfaceAt(surface, a, "the cut over the text");
        await dragOn(surface, line(a, client(d, 330, 37), 6));
        await until(() => shown() > t1, 2_000, () => `the toast "${msg}"`);
        assert(d.layers().length === n0, `the refused cut added ${d.layers().length - n0} layers`);
        assert(d.tools.get().tool === "cutout", `the refusal left the tool on ${d.tools.get().tool}`);
        assert($("#imged-stage .imged-cut__svg") === null, "the refused outline is still drawn");
        return `the toast shows, no layer added, still Cut out — ${ms(t0)}`;
      } finally {
        while (steps(d.session) > depth) d.session.undo();
      }
    });

    await test("image-cutout-turned-photo", async () => {
      const t0 = performance.now();
      const d = live();
      d.tools.update((s) => ({ ...s, tool: "select" }));
      while (steps(d.session) > baseDepth) d.session.undo();
      const { setLayerTransform } = await import("../image/layers");
      d.session.commit((p: ProjectFile) => setLayerTransform(p, photoId, { rotate: 90 }));
      d.selection.set(photoId);
      await frames(2);
      // Turned, the photo stands 240 wide and 320 tall at x 120..360; its colour
      // line is now across, at y 160. The rectangle straddles it.
      const R = { x0: 200, y0: 130, x1: 260, y1: 190 };
      const MOVE = -180;
      const e0 = await exportPng(d);
      const top = e0.at(205, 135);
      const bottom = e0.at(205, 185);
      assert(top[3] === 255 && bottom[3] === 255 && !near(top, bottom, 10), `the turned photo shows ${pxStr(top)} and ${pxStr(bottom)} across its line: not two colours`);
      const surface = await useShape(d, "rect");
      const a = client(d, R.x0, R.y0);
      surfaceAt(surface, a, "the rectangle's corner on the turned photo");
      await dragOn(surface, line(a, client(d, R.x1, R.y1), 6));
      const piece = d.layers().find((l) => l.trackId === d.selection.get());
      assert(piece?.clip.piece !== undefined, "the rectangle on the turned photo made no cut-out");
      const mid = client(d, 230, 160);
      await dragOn(surface, line(mid, client(d, 230 + MOVE, 160), 8));
      const e1 = await exportPng(d);
      const bad: string[] = [];
      // the hole: inside the drawn rectangle, nothing
      for (const [x, y] of [
        [R.x0 + 2, R.y0 + 2],
        [R.x1 - 2, R.y0 + 2],
        [R.x0 + 2, R.y1 - 2],
        [R.x1 - 2, R.y1 - 2],
        [230, 160],
      ] as const) {
        if (e1.at(x, y)[3] !== 0) bad.push(`(${x},${y}) ${pxStr(e1.at(x, y))} inside the hole`);
      }
      // just outside it, the photo as it was
      for (const [x, y] of [
        [R.x0 - 3, 160],
        [R.x1 + 3, 160],
        [230, R.y0 - 3],
        [230, R.y1 + 3],
      ] as const) {
        if (!near(e1.at(x, y), e0.at(x, y), 1)) bad.push(`(${x},${y}) ${pxStr(e1.at(x, y))} beside the hole, was ${pxStr(e0.at(x, y))}`);
      }
      // the moved piece: the same colours, the same way up
      for (const [x, y] of [
        [205, 135],
        [255, 135],
        [205, 185],
        [255, 185],
      ] as const) {
        if (!near(e1.at(x + MOVE, y), e0.at(x, y), 1)) bad.push(`piece (${x + MOVE},${y}) ${pxStr(e1.at(x + MOVE, y))}, the photo had ${pxStr(e0.at(x, y))}`);
      }
      assert(bad.length === 0, bad.join("; "));
      return `turned 90°: the hole sits where the outline was drawn, the moved piece shows ${pxStr(top)} over ${pxStr(bottom)} as the photo did — ${ms(t0)}`;
    });
  } finally {
    try {
      const d = imageDev();
      if (d) d.tools.update((s) => ({ ...s, tool: "select" }));
    } catch {
      /* the editor may already be gone */
    }
    await backHome();
    for (const p of paths) await ipc.deleteProject(p).catch(() => {});
    if (picture) await removeTestFile(picture).catch(() => {});
    if (settingsStore.get().cutShape !== savedShape) await updateSettings({ cutShape: savedShape }).catch(() => {});
  }
}
