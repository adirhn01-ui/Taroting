// E2E blocks for 0.9.6: ink-image-editor. DEV-only: imported lazily by
// autotest-v096.ts.
//
// The image editor's Brush, read off the screen:
// - ink-image-size-follows-picture: a size is picture px at every zoom (two
//   pen lines drawn at zoom 0.8 and 4 are the same thickness on the picture),
//   P / B / H light the one Brush button with the preset's icon, the Marker
//   paints at its 40 %, the Part eraser rubs a line out, and at the narrowest
//   column the Brush, the size button and the Fill pair are each the control
//   painted at their own centre.
// - ink-image-brush-popup: the real pop-up, opened by a second click on the
//   Brush: its three presets with sample strokes actually painted, More closed
//   until clicked, a preset row and the Size slider writing the tool, and the
//   pop-up closing when the pointer goes down on the picture.
//
// Nothing under src/image is imported statically (type-only imports are
// erased): modules are reached with `await import(...)`. Each block works on
// its own temporary project and ends on Home with that file deleted.

import { ipc } from "../core/ipc";
import { createBlankImageProject } from "../core/image-project";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, type ProjectSession } from "../core/session";
import { normalizeChord } from "../core/shortcuts";
import type { Store } from "../core/store";
import { DEFAULT_SHORTCUTS } from "../core/types";
import type { ActionId, InkKind, Stroke } from "../core/types";
import type { ViewController } from "../image/context";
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
  canvas: HTMLCanvasElement;
  renderNow(): void;
  layers(): readonly Layer[];
}
const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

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

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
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
/** The element painted at the centre of `el`, and whether it is `el` (or inside it). */
function hitsItself(el: HTMLElement): { ok: boolean; hit: string } {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: hit === el || (hit !== null && el.contains(hit)), hit: describeEl(hit) };
}

type Rgb = [number, number, number];
const rgbStr = (c: Rgb): string => `rgb(${c.join(", ")})`;
const lum = (c: Rgb): number => (c[0] + c[1] + c[2]) / 3;

function pointer(type: string, x: number, y: number, o: { id: number; kind: "pen" | "mouse"; buttons: number; button: number; pressure?: number }): PointerEvent {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    clientX: x,
    clientY: y,
    pointerId: o.id,
    pointerType: o.kind,
    pressure: o.pressure ?? (o.buttons ? 0.5 : 0),
    button: o.button,
    buttons: o.buttons,
    isPrimary: true,
  });
}

/** The live binding for `action` (the Shortcuts card can change it). */
function chordFor(action: ActionId): string {
  const stored = (settingsStore.get().shortcuts as Partial<Record<ActionId, string>>)[action];
  return typeof stored === "string" && stored !== "" ? stored : DEFAULT_SHORTCUTS[action];
}
/** A keydown for a stored chord ("Shift+P"), as a keyboard sends it. */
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

/** The strokes of a drawing layer, flattened. */
function strokesOf(l: Layer | undefined): readonly Stroke[] {
  const g = l?.media.generator;
  return g?.type === "drawing" ? g.chunks.flat() : [];
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close the pop-up, menus and dialogs, discard the temp session, park on
   *  Home, delete `paths`. Never throws. */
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
      console.error("image brush autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  /** A blank white W×H image project, saved as a temp project and opened. */
  const open = async (name: string, W: number, H: number, paths: string[]): Promise<ImageDev> => {
    const path = await ipc.tempProjectPath(name);
    paths.push(path);
    await ipc.saveProject(path, createBlankImageProject(name, W, H, "#ffffff"));
    const prev = imageDev();
    navigate({ view: "editor", projectPath: path, temp: true });
    const dev = await until(
      () => {
        const d = imageDev();
        return d && d !== prev && $(".imged") ? d : null;
      },
      8_000,
      () => `the image editor on "${name}" — on screen: ${onScreen()}`,
    );
    await frames(2);
    return dev;
  };

  /** Zoom 1 on whole device pixels: stage pixels are canvas pixels. */
  const atActual = async (dev: ImageDev): Promise<void> => {
    dev.view.actual();
    const v0 = dev.view.store.get();
    const dx = Math.round(v0.panX) - v0.panX;
    const dy = Math.round(v0.panY) - v0.panY;
    if (dx !== 0 || dy !== 0) dev.view.panBy(dx / v0.dpr, dy / v0.dpr);
    const v1 = dev.view.store.get();
    if (!Number.isInteger(v1.panX) || !Number.isInteger(v1.panY)) dev.view.store.set({ ...v1, panX: Math.round(v1.panX), panY: Math.round(v1.panY) });
    await frames(2);
  };

  /** A synthetic drag on the ink surface through canvas points. */
  const drag = (surface: HTMLElement, dev: ImageDev, pts: readonly [number, number][], kind: "pen" | "mouse" = "pen"): void => {
    const at = pts.map(([x, y]) => dev.view.canvasToClient(x, y));
    const p = { id: 61, kind, pressure: 0.5 };
    surface.dispatchEvent(pointer("pointerdown", at[0]!.x, at[0]!.y, { ...p, buttons: 1, button: 0 }));
    for (let i = 1; i < at.length; i++) surface.dispatchEvent(pointer("pointermove", at[i]!.x, at[i]!.y, { ...p, buttons: 1, button: -1 }));
    const last = at[at.length - 1]!;
    surface.dispatchEvent(pointer("pointerup", last.x, last.y, { ...p, buttons: 0, button: 0 }));
  };
  /** Points every `step` canvas px from (x0, y) to (x1, y). */
  const hline = (x0: number, x1: number, y: number, step = 20): [number, number][] => {
    const out: [number, number][] = [];
    for (let x = x0; x <= x1; x += step) out.push([x, y]);
    return out;
  };

  await test("ink-image-size-follows-picture", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    let main: HTMLElement | null = null;
    try {
      const W = 480;
      const H = 300;
      const dev = await open(`Autotest brush sizes ${Date.now().toString(36)}`, W, H, paths);
      const SIZE = 10;
      // Pressure Off: a pen tablet at half pressure still draws the whole size.
      const st = dev.tools.get();
      dev.tools.set({
        ...st,
        tool: "pen",
        brush: "pen",
        colors: { ...st.colors, pen: "#000000" },
        sizes: { ...st.sizes, pen: SIZE },
        pressure: { ...st.pressure, pen: "off" },
      });
      const surface = await until(() => $<HTMLElement>(".imged-ink"), 2_000, () => "the ink surface after picking the Pen");

      // --- 1. the same size at zoom 0.8 and at zoom 4 ---
      await atActual(dev);
      const stage = $("#imged-stage")!;
      const sr = stage.getBoundingClientRect();
      const cx = sr.left + sr.width / 2;
      const cy = sr.top + sr.height / 2;
      dev.view.zoomAt(0.8, cx, cy);
      const zA = dev.view.store.get().zoom;
      assert(Math.abs(zA - 0.8) < 0.01, `the view zoomed to ${zA}, not 0.8`);
      drag(surface, dev, hline(60, 420, 60));
      // zoom 4 around the second line, so it is drawn on screen
      const anchor = dev.view.canvasToClient(240, 130);
      dev.view.zoomAt(4 / zA, anchor.x, anchor.y);
      const zB = dev.view.store.get().zoom;
      assert(Math.abs(zB - 4) < 0.01, `the view zoomed to ${zB}, not 4`);
      drag(surface, dev, hline(200, 280, 130, 10));

      const drawing = dev.layers().find((l) => l.kind === "drawing");
      const strokes = strokesOf(drawing);
      assert(strokes.length === 2, `the drawing holds ${strokes.length} strokes after two pen lines, not 2`);
      assert(strokes.every((s) => s.w === SIZE), `the two pen lines stored widths ${strokes.map((s) => s.w).join(", ")}, not ${SIZE} at both zooms`);

      // --- 2. the Marker at its 40 %, and the Part eraser across a pen line ---
      dev.tools.set({ ...dev.tools.get(), tool: "marker", colors: { ...dev.tools.get().colors, marker: "#000000" }, sizes: { ...dev.tools.get().sizes, marker: 24 } });
      await atActual(dev);
      drag(surface, dev, hline(60, 420, 190));
      dev.tools.set({ ...dev.tools.get(), tool: "pen" });
      drag(surface, dev, hline(60, 420, 250));
      dev.selection.set(drawing!.trackId);
      dev.tools.set({ ...dev.tools.get(), tool: "eraser", eraserMode: "pixel", sizes: { ...dev.tools.get().sizes, eraser: 24 } });
      const eraseSurface = await until(() => $<HTMLElement>(".imged-ink"), 1_000, () => "the ink surface with the eraser");
      drag(eraseSurface, dev, [
        [240, 222],
        [240, 236],
        [240, 250],
        [240, 264],
        [240, 278],
      ]);
      const after = strokesOf(dev.layers().find((l) => l.kind === "drawing"));
      assert(after.length === 5 && after[4]!.t === "erase", `after the marker, a pen line and the Part eraser the drawing holds [${after.map((s) => s.t).join(", ")}]`);

      // --- read it all back at 100 % ---
      await atActual(dev);
      dev.renderNow();
      const v = dev.view.store.get();
      assert(v.zoom === 1, `the stage is at zoom ${v.zoom}, not 1`);
      assert(
        v.panX >= 0 && v.panY >= 0 && v.panX + W <= dev.canvas.width && v.panY + H <= dev.canvas.height,
        `the ${W}x${H} canvas at zoom 1 (${v.panX}, ${v.panY}) does not fit the ${dev.canvas.width}x${dev.canvas.height} stage`,
      );
      const data = dev.canvas.getContext("2d")!.getImageData(v.panX, v.panY, W, H).data;
      const at = (x: number, y: number): Rgb => {
        const i = (y * W + x) * 4;
        return [data[i]!, data[i + 1]!, data[i + 2]!];
      };
      /** Rows of column x between y0 and y1 darker than half way: the line's thickness. */
      const thickness = (x: number, y0: number, y1: number): number => {
        let n = 0;
        for (let y = y0; y <= y1; y++) if (lum(at(x, y)) < 128) n++;
        return n;
      };
      const tA = thickness(240, 40, 80);
      const tB = thickness(240, 110, 150);
      assert(Math.abs(tA - SIZE) <= 1, `the pen line drawn at zoom 0.8 is ${tA} picture px thick, not ${SIZE} ± 1`);
      assert(Math.abs(tB - SIZE) <= 1, `the pen line drawn at zoom 4 is ${tB} picture px thick, not ${SIZE} ± 1`);
      // black at 40 % over white: 255 × 0.6
      const mk = at(240, 190);
      assert(Math.abs(lum(mk) - 153) <= 12, `the marker's middle is ${rgbStr(mk)}: not black at about 40 % (153)`);
      const rubbed = at(240, 250);
      const kept = at(120, 250);
      assert(lum(rubbed) > 230, `the Part eraser's path across the pen line still shows ${rgbStr(rubbed)}`);
      assert(lum(kept) < 60, `the pen line beside the eraser's path is ${rgbStr(kept)}: the eraser took more than its part`);

      // --- 3. P, B and H light the one Brush button with that preset's icon ---
      const { imgIcon } = await import("../image/icons");
      const brush = $<HTMLButtonElement>('#imged-tools [data-tool="brush"]');
      const eraserBtn = $<HTMLButtonElement>('#imged-tools [data-tool="eraser"]');
      assert(rendered(brush) && rendered(eraserBtn), "the Brush or the Eraser button is not rendered");
      for (const old of ["pen", "pencil", "marker"]) assert($(`#imged-tools [data-tool="${old}"]`) === null, `a separate ${old} button is still on the tool row`);
      const iconOf = (k: InkKind): string => {
        const probe = document.createElement("span");
        probe.innerHTML = imgIcon(k);
        return probe.innerHTML;
      };
      const actions: Record<InkKind, ActionId> = { pen: "imgPen", pencil: "imgPencil", marker: "imgMarker" };
      const lit: string[] = [];
      for (const kind of ["pencil", "marker", "pen"] as const) {
        (document.activeElement as HTMLElement | null)?.blur?.();
        window.dispatchEvent(chordEvent(chordFor(actions[kind])));
        await until(() => dev.tools.get().tool === kind, 1_000, () => `${chordFor(actions[kind])} to pick the ${kind} (tool ${dev.tools.get().tool})`);
        assert(dev.tools.get().brush === kind, `${chordFor(actions[kind])} left the Brush on ${dev.tools.get().brush}`);
        await frames(1);
        const hit = hitsItself(brush!);
        assert(hit.ok, `with the ${kind} the Brush button's centre hits ${hit.hit}`);
        const on = getComputedStyle(brush!).backgroundColor;
        const off = getComputedStyle(eraserBtn!).backgroundColor;
        assert(on !== off, `with the ${kind} the Brush button is painted like the unpressed Eraser (${on})`);
        assert(brush!.innerHTML === iconOf(kind), `with the ${kind} the Brush button does not wear the ${kind} icon`);
        assert(brush!.title.startsWith(`Brush: ${kind[0]!.toUpperCase()}${kind.slice(1)}`), `with the ${kind} the Brush is titled "${brush!.title}"`);
        lit.push(`${chordFor(actions[kind])} ${kind}`);
      }

      // --- 4. the narrowest column: every control hit at its centre ---
      main = $(".imged .editor__main");
      assert(rendered(main), "the editor's main column is not rendered");
      main!.style.flex = "0 0 420px";
      await frames(2);
      const colW = main!.getBoundingClientRect().width;
      assert(Math.abs(colW - 420) <= 1, `the main column is ${f1(colW)} px wide, not 420`);
      const hitAll = async (what: string, sels: readonly string[]): Promise<void> => {
        await frames(2);
        const col = main!.getBoundingClientRect();
        for (const sel of sels) {
          const b = $(`#imged-tools ${sel}`);
          assert(rendered(b), `${what}: ${sel} is not rendered`);
          const hit = hitsItself(b!);
          assert(hit.ok, `${what}: the centre of ${sel} hits ${hit.hit}`);
          const r = b!.getBoundingClientRect();
          assert(r.left >= col.left - 0.5 && r.right <= col.right + 0.5, `${what}: ${sel} spans ${f1(r.left)}-${f1(r.right)}, outside the column ${f1(col.left)}-${f1(col.right)}`);
        }
      };
      await hitAll("Pen", ['[data-tool="brush"]', ".imged-brush__btn", ".imged-swatch-btn"]);
      dev.tools.set({ ...dev.tools.get(), tool: "shape", shape: "rect" });
      await hitAll("Rectangle", ['[data-tool="brush"]', ".imged-brush__btn", ".imged-fill-none", ".imged-fill-btn"]);

      return `pen ${SIZE}: ${tA} px thick drawn at zoom 0.8, ${tB} px at 4 (w ${SIZE} both); marker ${rgbStr(mk)}; Part eraser ${rgbStr(rubbed)} vs ${rgbStr(kept)} beside; ${lit.join(", ")} light the Brush; 420 px column hits OK — ${ms(t0)}`;
    } finally {
      if (main) main.style.flex = "";
      try {
        const d = imageDev();
        if (d) d.tools.set({ ...d.tools.get(), tool: "select" });
      } catch {
        /* the editor may already be gone */
      }
      await backHome(paths);
    }
  });

  await test("ink-image-brush-popup", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const dev = await open(`Autotest brush pop-up ${Date.now().toString(36)}`, 480, 300, paths);
      const brush = $<HTMLButtonElement>('#imged-tools [data-tool="brush"]');
      assert(rendered(brush), "the Brush button is not rendered");
      const flyout = (): HTMLElement | null => $(".imged-brush__flyout");
      const st0 = dev.tools.get();
      dev.tools.set({ ...st0, tool: "select", colors: { ...st0.colors, pen: "#000000", pencil: "#3a3a3a", marker: "#ffd400" } });
      await frames(1);

      // From Select a click picks the preset in hand; the second opens the pop-up.
      brush!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      assert(dev.tools.get().tool === "pen", `a click on the Brush from Select picked ${dev.tools.get().tool}, not the Pen`);
      assert(!rendered(flyout()), "the first click on the Brush opened its pop-up already");
      await frames(1);
      brush!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      const pop = await until(() => (rendered(flyout()) ? flyout() : null), 1_000, () => "the Brush pop-up after a second click on the Brush");
      assert(pop.classList.contains("imged-brush__flyout--panel"), `the pop-up is ${describeEl(pop)}, not the panel variant`);
      await frames(2);
      const pr = pop.getBoundingClientRect();
      assert(pr.top >= 0 && pr.left >= 0 && pr.right <= window.innerWidth + 0.5, `the pop-up spans (${f1(pr.left)}, ${f1(pr.top)})-(${f1(pr.right)}, ${f1(pr.bottom)}), outside the ${window.innerWidth}x${window.innerHeight} window`);

      // The three presets, each the control painted at its centre.
      const rows = Array.from(pop.querySelectorAll<HTMLElement>(".ink-presets .ink-preset"));
      assert(rows.map((r) => r.dataset.preset).join(",") === "pen,pencil,marker", `the preset rows are [${rows.map((r) => r.dataset.preset).join(", ")}]`);
      for (const r of rows) {
        assert(rendered(r), `the ${r.dataset.preset} row is not rendered`);
        const hit = hitsItself(r);
        assert(hit.ok, `the centre of the ${r.dataset.preset} row hits ${hit.hit}`);
      }
      assert(rows[0]!.getAttribute("aria-checked") === "true", `the Pen row is not the checked one (${rows.map((r) => r.getAttribute("aria-checked")).join(", ")})`);

      // Each sample is really painted: ink pixels on its paper, in its colour.
      const PAPER: Rgb = [0xf4, 0xf4, 0xf4];
      const want: Record<string, (c: Rgb) => boolean> = {
        pen: (c) => lum(c) < 120,
        pencil: (c) => lum(c) < 200 && Math.abs(c[0] - c[2]) < 30,
        marker: (c) => c[0] > 200 && c[2] < 200 && c[0] - c[2] > 40,
      };
      const sampleNotes: string[] = [];
      const hashes: string[] = [];
      for (const r of rows) {
        const k = r.dataset.preset!;
        const cv = r.querySelector<HTMLCanvasElement>("canvas.ink-preset__sample");
        assert(rendered(cv), `the ${k} sample canvas is not rendered`);
        const box = cv!.getBoundingClientRect();
        assert(Math.abs(box.width - 96) <= 1 && Math.abs(box.height - 24) <= 1, `the ${k} sample is ${f1(box.width)} x ${f1(box.height)} px, not 96 x 24`);
        assert(cv!.width > 0 && cv!.height > 0, `the ${k} sample's backing store is ${cv!.width}x${cv!.height}`);
        const d = cv!.getContext("2d")!.getImageData(0, 0, cv!.width, cv!.height).data;
        let ink = 0;
        let paper = 0;
        let h = 0;
        for (let i = 0; i < d.length; i += 4) {
          const c: Rgb = [d[i]!, d[i + 1]!, d[i + 2]!];
          h = (h * 31 + c[0] * 7 + c[1] * 3 + c[2]) >>> 0;
          if (Math.abs(c[0] - PAPER[0]) + Math.abs(c[1] - PAPER[1]) + Math.abs(c[2] - PAPER[2]) <= 6) paper++;
          else if (want[k]!(c)) ink++;
        }
        assert(paper > d.length / 4 / 3, `the ${k} sample shows only ${paper} paper pixels: no paper under the stroke`);
        assert(ink >= 20, `the ${k} sample has ${ink} pixels of its own ink colour: the stroke was not painted`);
        hashes.push(String(h));
        sampleNotes.push(`${k} ${ink}`);
      }
      assert(new Set(hashes).size === 3, "two preset samples are the same picture");

      // More starts closed; a click opens Pressure and Smoothing.
      const more = pop.querySelector<HTMLElement>(".ink-more");
      const body = pop.querySelector<HTMLElement>(".ink-more__body");
      assert(rendered(more), "the More button is not rendered");
      assert(more!.getAttribute("aria-expanded") === "false" && !rendered(body), "More is not closed when the pop-up opens");
      more!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      await frames(1);
      assert(rendered(body), "a click on More did not show its body");
      const selects = Array.from(body!.querySelectorAll<HTMLSelectElement>("select")).filter(rendered);
      assert(selects.map((s) => s.getAttribute("aria-label")).join(",") === "Pressure,Smoothing", `More shows [${selects.map((s) => s.getAttribute("aria-label")).join(", ")}]`);
      assert(rendered(flyout()), "the click on More closed the pop-up");

      // A row click picks that preset; the Brush wears it at once.
      rows[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      assert(dev.tools.get().tool === "pencil" && dev.tools.get().brush === "pencil", `the Pencil row picked tool ${dev.tools.get().tool}, Brush ${dev.tools.get().brush}`);
      await frames(1);
      assert(rows[1]!.getAttribute("aria-checked") === "true", "the Pencil row is not checked after picking it");
      assert(rendered(flyout()), "picking a preset closed the pop-up");
      const { imgIcon } = await import("../image/icons");
      const probe = document.createElement("span");
      probe.innerHTML = imgIcon("pencil");
      assert(brush!.innerHTML === probe.innerHTML, "the Brush button does not wear the Pencil icon after the row click");

      // The pop-up's Size acts on the preset in hand, in picture px.
      const range = pop.querySelector<HTMLInputElement>('input[type="range"][aria-label="Size in pixels"]');
      const num = pop.querySelector<HTMLInputElement>('input[type="number"][aria-label="Size in pixels"]');
      assert(rendered(range) && rendered(num), "the pop-up's Size slider or box is not rendered");
      const penSize = dev.tools.get().sizes.pen;
      range!.value = range!.max;
      range!.dispatchEvent(new Event("input", { bubbles: true }));
      assert(dev.tools.get().sizes.pencil === 1000, `the Size slider at its end set the pencil to ${dev.tools.get().sizes.pencil}, not 1000`);
      assert(dev.tools.get().sizes.pen === penSize, "the Size slider changed the Pen's size too");
      assert(num!.value === "1000", `the Size box shows "${num!.value}" after the slider moved to 1000`);
      await frames(1);
      const sizeLabel = rows[1]!.querySelector(".ink-preset__size")?.textContent ?? "";
      assert(sizeLabel === "1000 px", `the Pencil row reads "${sizeLabel}", not "1000 px"`);

      // The pointer going down on the picture closes it (right button: no mark).
      const surface = await until(() => $<HTMLElement>(".imged-ink"), 1_000, () => "the ink surface with the Pencil");
      const layersBefore = dev.layers().length;
      const c = dev.view.canvasToClient(240, 150);
      surface.dispatchEvent(pointer("pointerdown", c.x, c.y, { id: 62, kind: "mouse", buttons: 2, button: 2 }));
      surface.dispatchEvent(pointer("pointerup", c.x, c.y, { id: 62, kind: "mouse", buttons: 0, button: 2 }));
      await frames(1);
      assert(!rendered(flyout()), "a press on the picture left the Brush pop-up open");
      assert(pop.querySelector(".ink-panel") === null, "the closed pop-up still holds its panel");
      assert(dev.layers().length === layersBefore, "the right-button press drew a mark");

      // Reopened from the size button, More is closed again; Escape closes it.
      const sizeBtn = $<HTMLButtonElement>("#imged-tools .imged-brush__btn")!;
      sizeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      const pop2 = await until(() => (rendered(flyout()) ? flyout() : null), 1_000, () => "the Brush pop-up from the size button");
      assert(!rendered(pop2.querySelector(".ink-more__body")), "More is open again on a fresh pop-up");
      // the key as it arrives from the Size slider the pop-up opened on
      const focusAt = pop2.querySelector<HTMLElement>('input[type="range"]') ?? pop2;
      focusAt.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await frames(1);
      assert(!rendered(flyout()), `Escape (at ${describeEl(focusAt)}) did not close the pop-up`);

      // The Eraser's pop-up is its own panel: Size only (Whole / Part stay on the row).
      dev.tools.set({ ...dev.tools.get(), tool: "eraser" });
      await frames(1);
      sizeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      const pop3 = await until(() => (rendered(flyout()) ? flyout() : null), 1_000, () => "the Eraser pop-up");
      assert(rendered(pop3.querySelector(".ink-panel--eraser")) && pop3.querySelector(".ink-presets") === null, "the Eraser pop-up is not the eraser panel");
      sizeBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
      await frames(1);
      assert(!rendered(flyout()), "a second click on the size button did not close the Eraser pop-up");

      return `pop-up at (${f1(pr.left)}, ${f1(pr.top)}) ${f1(pr.width)}x${f1(pr.height)}; samples painted (${sampleNotes.join(", ")} ink px); More closed until clicked; Pencil row + Size 1000 written; closes on a press, on Escape — ${ms(t0)}`;
    } finally {
      try {
        const d = imageDev();
        if (d) d.tools.set({ ...d.tools.get(), tool: "select" });
      } catch {
        /* the editor may already be gone */
      }
      await backHome(paths);
    }
  });
}
