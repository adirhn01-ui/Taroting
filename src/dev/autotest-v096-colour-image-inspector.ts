// E2E blocks for 0.9.6: colour-image-inspector, the colour button in the
// image editor's layer sections (a solid's and a text's colour). DEV-only:
// imported lazily by autotest-v096.ts.
//
// NOTHING under src/image or src/editor is imported statically here: each
// block reaches the module it drives with `await import(...)`, so loading
// this file loads no lazy chunk.
//
// What a block asserts is what is ON SCREEN: the stage's own pixels, the
// element hit at a point, where the keyboard is, the history's length. The
// picker is driven through its real controls (the hex field's input and
// Enter, a preset, Done).
//
// Every block works on its own temporary project and ends on Home with every
// file it wrote deleted. Waits poll at 20 ms with their own short deadline.

import { ipc } from "../core/ipc";
import { createBlankImageProject } from "../core/image-project";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { Generator, ProjectFile } from "../core/types";
import type { ImageEditorCtx, ViewController } from "../image/context";
import type { Layer } from "../image/layers";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

type TextGen = Extract<Generator, { type: "text" }>;
type Rgb = [number, number, number];

/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  session: ProjectSession;
  view: ViewController;
  selection: Store<string | null>;
  canvas: HTMLCanvasElement;
  ctx: ImageEditorCtx;
  renderNow(): void;
  layers(): readonly Layer[];
}

const W = 301;
const H = 203;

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

const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

/** Undo steps in the session's history (its own stack, read for the count). */
const steps = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;

/** A left press at a client point, delivered to what is THERE. */
function pressAt(x: number, y: number): Element | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit) return null;
  const init: PointerEventInit = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true };
  hit.dispatchEvent(new PointerEvent("pointerdown", init));
  hit.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
  return hit;
}

/** A press then a click on a control, as a mouse makes them. */
function pressClick(el: HTMLElement): void {
  const r = el.getBoundingClientRect();
  const init: PointerEventInit = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true };
  el.dispatchEvent(new PointerEvent("pointerdown", init));
  el.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
  el.click();
}

/** The element painted at the centre of `el`, and whether it is `el` (or inside it). */
function hitsItself(el: Element): { ok: boolean; hit: string } {
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: hit === el || (hit !== null && el.contains(hit)), hit: describeEl(hit) };
}

/** The stage pixel over canvas point (x, y), after a synchronous repaint. */
function stagePx(dev: ImageDev, x: number, y: number): Rgb | null {
  dev.renderNow();
  const v = dev.view.store.get();
  const dx = Math.floor(v.panX + (x + 0.5) * v.zoom);
  const dy = Math.floor(v.panY + (y + 0.5) * v.zoom);
  if (dx < 0 || dy < 0 || dx >= dev.canvas.width || dy >= dev.canvas.height) return null;
  const d = dev.canvas.getContext("2d")!.getImageData(dx, dy, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}
const dist = (a: Rgb, b: Rgb): number => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const fmt = (c: readonly number[] | null): string => (c ? `rgb(${c.join(", ")})` : "off the stage");
const rgbOf = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** Two hex colours within ±1 per channel (the picker keeps HSV inside). */
const nearHex = (a: string, b: string): boolean => /^#[0-9a-f]{6}$/.test(a) && /^#[0-9a-f]{6}$/.test(b) && dist(rgbOf(a), rgbOf(b)) <= 1;

/** Counts of pixels of the stage inside a canvas rectangle, per line band of
 *  a two-line text box, sorted by what they look like. */
interface Bands {
  top: { red: number; green: number; dark: number };
  bottom: { red: number; green: number; dark: number };
}
function bandsOf(dev: ImageDev, x0: number, y0: number, w: number, step: number): Bands {
  dev.renderNow();
  const v = dev.view.store.get();
  const dx0 = Math.max(0, Math.floor(v.panX + x0 * v.zoom));
  const dy0 = Math.max(0, Math.floor(v.panY + y0 * v.zoom));
  const dx1 = Math.min(dev.canvas.width, Math.ceil(v.panX + (x0 + w) * v.zoom));
  const dy1 = Math.min(dev.canvas.height, Math.ceil(v.panY + (y0 + 2 * step) * v.zoom));
  const out: Bands = { top: { red: 0, green: 0, dark: 0 }, bottom: { red: 0, green: 0, dark: 0 } };
  if (dx1 <= dx0 || dy1 <= dy0) return out;
  const data = dev.canvas.getContext("2d")!.getImageData(dx0, dy0, dx1 - dx0, dy1 - dy0).data;
  const bw = dx1 - dx0;
  for (let j = 0; j < dy1 - dy0; j++) {
    // the canvas row of this device row: which line of the text it is on
    const cy = (dy0 + j + 0.5 - v.panY) / v.zoom;
    const band = cy < y0 + step ? out.top : out.bottom;
    for (let i = 0; i < bw; i++) {
      const k = (j * bw + i) * 4;
      const r = data[k]!;
      const g = data[k + 1]!;
      const b = data[k + 2]!;
      if (r > 170 && g < 130 && b < 130) band.red++;
      else if (g > 120 && r < 110 && b < 150 && g - r > 50) band.green++;
      else if (0.299 * r + 0.587 * g + 0.114 * b < 100) band.dark++;
    }
  }
  return out;
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close a picker or dialog, discard a temp session, park on Home, delete
   *  `paths`. Never throws. */
  const backHome = async (paths: readonly string[] = []): Promise<void> => {
    try {
      if ($(".cp")) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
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
      console.error("colour image inspector autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  /** A white 301×203 image project with one layer, opened at 100%. */
  const openImage = async (name: string, paths: string[], build: (p: ProjectFile) => Promise<ProjectFile>): Promise<ImageDev> => {
    const p = await build(createBlankImageProject(name, W, H, "#ffffff"));
    const path = await ipc.tempProjectPath(name);
    paths.push(path);
    await ipc.saveProject(path, p);
    const prev = imageDev();
    navigate({ view: "editor", projectPath: path, temp: true });
    const dev = await until(() => {
      const d = imageDev();
      return d && d !== prev && $(".imged") ? d : null;
    }, 8_000, () => `the image editor on "${name}" — on screen: ${onScreen()}`);
    await frames(2);
    dev.view.actual();
    await frames(2);
    return dev;
  };

  /** The canvas px of a layer's box top-left. */
  const originOf = async (l: Layer): Promise<{ x: number; y: number }> => {
    const { layerToCanvas } = await import("../image/geom");
    const m = layerToCanvas(l.transform, l.media.width!, l.media.height!, W, H);
    return { x: m[4], y: m[5] };
  };

  /** Click a colour button and wait for its picker, hex field focused. */
  const openPicker = async (btn: HTMLElement, what: string): Promise<{ cp: HTMLElement; hex: HTMLInputElement }> => {
    pressClick(btn);
    const cp = await until(() => $<HTMLElement>(".cp"), 2_000, () => `the colour picker of ${what}`);
    const hex = await until(
      () => {
        const a = document.activeElement;
        return a instanceof HTMLInputElement && a.classList.contains("cp__hex") ? a : null;
      },
      1_000,
      () => `the picker's hex field to take the keyboard (it is on ${describeEl(document.activeElement)})`,
    );
    return { cp, hex };
  };
  const typeHex = (hex: HTMLInputElement, v: string): void => {
    hex.value = v;
    hex.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const enter = (el: HTMLElement): void => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  };

  await test("colour-image-solid-live", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const START = "#123456";
      const dev = await openImage("Autotest colour image solid", paths, async (p) => {
        const { addGeneratorLayer } = await import("../image/layers");
        return addGeneratorLayer(p, { type: "solid", color: START }, 180, 110, "Solid").project;
      });
      const { session } = dev;
      const id = dev.layers()[0]!.trackId;
      dev.selection.set(id);
      await frames(2);
      const l = dev.layers()[0]!;
      const o = await originOf(l);
      const mid = { x: Math.round(o.x + l.media.width! / 2), y: Math.round(o.y + l.media.height! / 2) };
      const atMid = stagePx(dev, mid.x, mid.y);
      assert(atMid !== null && dist(atMid, rgbOf(START)) <= 2, `the solid's centre shows ${fmt(atMid)}, not ${START}`);

      const btn = await until(() => $<HTMLButtonElement>("#imged-inspector .colorbtn"), 1_500, () => "the solid's colour button in the inspector");
      const hit = hitsItself(btn);
      assert(hit.ok, `the colour button is covered by ${hit.hit}`);
      const caption = btn.querySelector(".colorbtn__hex")?.textContent ?? "";
      assert(caption === START, `the button reads "${caption}", not ${START}`);
      assert($$('#imged-inspector input[type="color"]').length === 0, "a native colour input is still in the inspector");
      const stepsAt = steps(session);

      const { cp, hex } = await openPicker(btn, "the solid");
      assert(hex.selectionStart === 0 && hex.selectionEnd === hex.value.length, `the hex field opened with [${hex.selectionStart}, ${hex.selectionEnd}) of "${hex.value}" selected`);
      // Three live previews: the stage follows each, nothing is recorded, and
      // the panel is not rebuilt under the picker (same button, still there).
      for (const c of ["#ff0000", "#00ff00", "#0000ff"]) {
        typeHex(hex, c);
        const px = await until(
          () => {
            const g = stagePx(dev, mid.x, mid.y);
            return g && dist(g, rgbOf(c)) <= 2 ? g : null;
          },
          1_500,
          () => `the stage to preview ${c} (it shows ${fmt(stagePx(dev, mid.x, mid.y))})`,
        );
        assert(px !== null, "no stage pixel");
        assert(cp.isConnected && $(".cp") === cp, `the picker closed during the ${c} preview`);
        assert(btn.isConnected, `the panel was rebuilt under the picker during the ${c} preview`);
        assert(steps(session) === stepsAt, `a preview of ${c} recorded ${steps(session) - stepsAt} undo steps`);
      }
      enter(hex);
      await frames(1);
      assert(steps(session) === stepsAt + 1, `Enter recorded ${steps(session) - stepsAt} undo steps, not one`);
      $<HTMLButtonElement>(".cp__done", cp)!.click();
      await until(() => !$(".cp"), 1_000, () => "the picker to close on Done");
      assert(steps(session) === stepsAt + 1, `Done added ${steps(session) - stepsAt - 1} more undo steps`);
      const stored = (dev.layers()[0]!.media.generator as { color: string }).color;
      assert(nearHex(stored, "#0000ff"), `the solid holds ${stored}, not #0000ff`);
      // After the release the panel describes the result.
      const after = await until(
        () => {
          const b = $<HTMLButtonElement>("#imged-inspector .colorbtn");
          const c = b?.querySelector(".colorbtn__hex")?.textContent ?? "";
          return b && nearHex(c, "#0000ff") ? c : null;
        },
        1_000,
        () => `the button to read #0000ff (it reads "${$("#imged-inspector .colorbtn .colorbtn__hex")?.textContent ?? "nothing"}")`,
      );
      session.undo();
      await frames(1);
      const back = await until(
        () => {
          const g = stagePx(dev, mid.x, mid.y);
          return g && dist(g, rgbOf(START)) <= 2 ? g : null;
        },
        1_500,
        () => `one undo to bring back ${START} (the stage shows ${fmt(stagePx(dev, mid.x, mid.y))})`,
      );
      assert(steps(session) === stepsAt, `one undo left ${steps(session) - stepsAt} steps: the pick was more than one`);
      return `three previews live on the stage with no step and no rebuild; Enter = one step; caption ${after}; undo back to ${fmt(back)} — ${ms(t0)}`;
    } finally {
      await backHome(paths);
    }
  });

  await test("colour-image-text-part", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const BASE = "#203040";
      const g: TextGen = { type: "text", text: "AAAA\nBBBB", fontFamily: "Arial", sizePx: 44, color: BASE, bold: true, italic: false };
      const dev = await openImage("Autotest colour image text", paths, async (p) => {
        const { addGeneratorLayer } = await import("../image/layers");
        const { measureText } = await import("../editor/media/generators");
        const box = measureText(g);
        return addGeneratorLayer(p, g, box.width, box.height, "Text").project;
      });
      const { session } = dev;
      const id = dev.layers()[0]!.trackId;
      dev.selection.set(id);
      await frames(2);
      const l0 = dev.layers()[0]!;
      const o = await originOf(l0);
      const step = g.sizePx * 1.25;
      const box = { x: o.x, y: o.y, w: l0.media.width! };
      const b0 = bandsOf(dev, box.x, box.y, box.w, step);
      assert(b0.top.dark > 30 && b0.bottom.dark > 30 && b0.top.red === 0, `before: top ${JSON.stringify(b0.top)}, bottom ${JSON.stringify(b0.bottom)}`);

      // Open it for typing and select the first line, "AAAA" [0, 4).
      const editBtn = await until(() => $<HTMLButtonElement>(".imged-text-section .imged-text-edit-btn"), 1_000, () => "the Edit text button");
      editBtn.click();
      const ed = await until(() => $<HTMLElement>(".imged-textedit"), 1_000, () => "the in-place text editor");
      const selectFirstLine = async (): Promise<void> => {
        const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
        const first = walker.nextNode() as Text | null;
        assert(first !== null && first.data.startsWith("AAAA"), `the editor's first text is ${JSON.stringify(first?.data ?? null)}`);
        ed.focus();
        window.getSelection()!.setBaseAndExtent(first!, 0, first!, 4);
        await until(
          () => {
            const r = dev.ctx.textEdit?.get()?.range;
            return r && r.s === 0 && r.e === 4;
          },
          1_000,
          () => `the editor to publish the range [0, 4) (it has ${JSON.stringify(dev.ctx.textEdit?.get()?.range ?? null)})`,
        );
      };
      await selectFirstLine();
      const stepsAt = steps(session);

      // A preset (one finished pick) colours the selected line only.
      const btn = await until(() => $<HTMLButtonElement>(".imged-text-section .colorbtn"), 1_000, () => "the text section's colour button");
      const { cp } = await openPicker(btn, "the text");
      assert(document.querySelector(".imged-textedit") === ed && ed.isConnected, "opening the picker closed the text");
      const RED = "#e5484d";
      const preset = await until(() => $<HTMLButtonElement>(`.cp__preset[title="${RED}"]`, cp), 1_000, () => `the ${RED} preset`);
      pressClick(preset);
      await frames(1);
      assert(ed.isConnected && $(".imged-textedit") === ed, "the preset closed the open text");
      const b1 = bandsOf(dev, box.x, box.y, box.w, step);
      assert(b1.top.red > 30 && b1.bottom.red === 0 && b1.bottom.dark > 30, `after the preset: top ${JSON.stringify(b1.top)}, bottom ${JSON.stringify(b1.bottom)}`);
      const gNow = dev.layers()[0]!.media.generator as TextGen;
      assert(gNow.color === BASE, `the whole text took ${gNow.color}`);
      $<HTMLButtonElement>(".cp__done", cp)!.click();
      await until(() => !$(".cp"), 1_000, () => "the picker to close on Done");
      // The keyboard goes back into the text once the picker is gone.
      await until(() => document.activeElement === ed, 1_000, () => `the keyboard back in the text (it is on ${describeEl(document.activeElement)})`);
      // One Ctrl+Z inside the text takes the colour back: the pick was one
      // step of the editor's own, and Done added none.
      ed.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true }));
      await frames(1);
      const b2 = bandsOf(dev, box.x, box.y, box.w, step);
      assert(b2.top.red === 0 && b2.top.dark > 30, `after one Ctrl+Z: top ${JSON.stringify(b2.top)}`);
      assert(steps(session) === stepsAt, "the open text's colour pick reached the session's history");

      // Picker open again on the part, a code typed, then a press on the
      // empty canvas: it closes the text BEFORE the picker, and the picker's
      // closing commit must not colour the whole layer.
      await selectFirstLine();
      const again = await openPicker(btn.isConnected ? btn : $<HTMLButtonElement>(".imged-text-section .colorbtn")!, "the text, again");
      typeHex(again.hex, "#30a46c");
      await frames(1);
      const corner = dev.view.canvasToClient(W - 4, H - 4);
      const pressed = pressAt(corner.x, corner.y);
      await until(() => !$(".cp") && !$(".imged-textedit"), 1_000, () => `the press on ${describeEl(pressed)} to close the text and the picker (picker ${$(".cp") ? "open" : "closed"}, text ${$(".imged-textedit") ? "open" : "closed"})`);
      await frames(1);
      const gEnd = dev.layers()[0]!.media.generator as TextGen;
      assert(gEnd.color === BASE, `the press left the whole text ${gEnd.color}, not ${BASE}`);
      assert(!(gEnd.runs ?? []).some((r) => r.c !== undefined), `the text kept coloured parts ${JSON.stringify(gEnd.runs)}`);
      const b3 = bandsOf(dev, box.x, box.y, box.w, step);
      assert(b3.top.green === 0 && b3.bottom.green === 0 && b3.bottom.dark > 30 && b3.top.dark > 30, `after the press: top ${JSON.stringify(b3.top)}, bottom ${JSON.stringify(b3.bottom)}`);
      return `preset coloured line 1 only (${b1.top.red} red px, line 2 ${b1.bottom.dark} dark); keyboard back in the text; one Ctrl+Z undid it; a press on the canvas with the picker open left the text ${BASE} — ${ms(t0)}`;
    } finally {
      await backHome(paths);
    }
  });
}
