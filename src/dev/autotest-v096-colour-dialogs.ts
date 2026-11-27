// E2E blocks for 0.9.6: colour-dialogs, the Add text / Add solid dialogs'
// colour, now the shared colour button opening the shared picker over the
// dialog. DEV-only: imported lazily by autotest-v096.ts.
//
// Nothing under src/editor or src/image is imported statically except types.
// What is checked is what the WebView renders: the picker hit-tests above the
// dialog, the dialog's preview takes the computed colour of a typed code,
// Escape and a backdrop press close only the picker, the keyboard comes back
// into the dialog, and the confirm adds the picked colour (the image editor's
// stage pixels). Each block works on its own temporary project, ends on Home
// with it deleted, and puts the recent colours back.

import { ipc } from "../core/ipc";
import { createBlankImageProject } from "../core/image-project";
import { navigate } from "../core/nav";
import { createProject } from "../core/project";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { MediaRef, ProjectFile } from "../core/types";
import type { ImageEditorCtx, ViewController } from "../image/context";
import type { Layer } from "../image/layers";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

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

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

const centre = (el: Element): { x: number; y: number } => {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

const rgbOf = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const dist = (a: Rgb, b: Rgb): number => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
/** "rgb(1, 2, 3)" (a computed style) → [1, 2, 3]; null for anything else. */
const parseCss = (css: string): Rgb | null => {
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
/** A computed colour, or a hex, within ±1 per channel of `hex` (the picker
 *  keeps HSV inside, so a committed code may land one step off). */
const near = (v: string, hex: string): boolean => {
  const c = /^#[0-9a-f]{6}$/.test(v) ? rgbOf(v) : parseCss(v);
  return c !== null && dist(c, rgbOf(hex)) <= 1;
};

// Every value differs from the dialogs' starting colours and from each other.
const SOLID_PICK = "#2a6fd3";
const SOLID_KEPT = "#c0392b";
const TEXT_PICK = "#18a058";
const IMAGE_PICK = "#7b2ff7";
const IMG_W = 241;
const IMG_H = 167;

const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close an open picker and dialogs, discard a temp session, park on Home,
   *  delete `paths`, put the recent colours back. Never throws. */
  const backHome = async (paths: readonly string[], inkColors: readonly string[]): Promise<void> => {
    try {
      $<HTMLButtonElement>(".cp .cp__done")?.click();
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>("[data-close]");
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("colour dialogs autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
    try {
      if (JSON.stringify(settingsStore.get().inkColors) !== JSON.stringify(inkColors)) await updateSettings({ inkColors: [...inkColors] });
    } catch (e) {
      console.error("colour dialogs autotest: recent colours not restored", e);
    }
  };

  /** Wait for a generator dialog holding a colour button. */
  const dialog = async (title: string): Promise<{ dlg: HTMLElement; btn: HTMLButtonElement }> => {
    const dlg = await until(
      () => $$(".modal-backdrop").find((b) => b.querySelector(`.gen-modal[aria-label="${title}"] .colorbtn`)) ?? null,
      2_000,
      () => `the ${title} dialog with its colour button`,
    );
    const btn = dlg.querySelector<HTMLButtonElement>(".colorbtn")!;
    assert(rendered(btn), `the ${title} dialog's colour button is not rendered`);
    return { dlg, btn };
  };
  const caption = (btn: Element): string => btn.querySelector(".colorbtn__hex")?.textContent ?? "";

  /** Click the button: the picker opens ABOVE the dialog with its hex field
   *  focused and its whole text selected. */
  const openPicker = async (btn: HTMLButtonElement, dlg: HTMLElement): Promise<HTMLInputElement> => {
    const b = centre(btn);
    const hit = document.elementFromPoint(b.x, b.y);
    assert(hit === btn || btn.contains(hit), `at the dialog's colour button the hit is ${describeEl(hit)}, not the button`);
    btn.click();
    const hex = await until(
      () => {
        const h = $<HTMLInputElement>(".cp .cp__hex");
        return rendered(h) && document.activeElement === h ? h : null;
      },
      2_000,
      () => `the picker's hex field to take the keyboard (it is on ${describeEl(document.activeElement)})`,
    );
    const h = centre(hex);
    const top = document.elementFromPoint(h.x, h.y);
    assert(top === hex, `at the picker's hex field the hit is ${describeEl(top)}: the picker is not above the dialog`);
    assert(!dlg.contains(hex), "the picker opened inside the dialog instead of over it");
    assert(hex.selectionStart === 0 && hex.selectionEnd === hex.value.length, `the hex field opened with ${hex.selectionStart}..${hex.selectionEnd} of "${hex.value}" selected`);
    return hex;
  };
  const typeHex = (hex: HTMLInputElement, v: string): void => {
    hex.value = v;
    hex.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const key = (el: Element, k: string): void => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: k, bubbles: true, cancelable: true }));
  };
  const done = async (): Promise<void> => {
    const d = $<HTMLButtonElement>(".cp .cp__done");
    assert(d !== null, "no Done button on the picker");
    d!.click();
    await until(() => !$(".cp"), 1_000, () => "the picker to close on Done");
  };

  await test("colour-dialogs-video", async () => {
    // The video editor's Add solid: picker over the dialog, live preview,
    // Escape and a backdrop press close only the picker, the keyboard comes
    // back to the dialog's button and Tab still cycles inside; the confirm
    // adds the kept colour. Then Add text: its preview text follows the pick.
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const name = "Autotest colour dialogs video";
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, createProject(name));
      navigate({ view: "editor", projectPath: path, temp: true });
      const addSolid = await until(
        () => {
          const b = $<HTMLButtonElement>(".editor:not(.imged) #ed-add-solid");
          return rendered(b) && currentSession.get() ? b : null;
        },
        8_000,
        () => `the video editor's Solid button — on screen: ${onScreen()}`,
      );
      const session = currentSession.get()!;
      const mediaBefore = session.project.media.length;

      addSolid.click();
      const { dlg, btn } = await dialog("Add solid");
      const preview = dlg.querySelector<HTMLElement>(".gen-preview--solid")!;
      const bg = (): string => getComputedStyle(preview).backgroundColor;
      assert(caption(btn) === "#000000" && near(bg(), "#000000"), `the dialog opened on "${caption(btn)}" with a ${bg()} preview, not black`);
      await until(() => document.activeElement === btn, 1_000, () => `the dialog's first focus on its colour button (it is on ${describeEl(document.activeElement)})`);

      // 1. a typed code previews live; Escape cancels the picker only
      let hex = await openPicker(btn, dlg);
      typeHex(hex, SOLID_PICK);
      await frames(2);
      assert(near(bg(), SOLID_PICK), `while previewing ${SOLID_PICK} the dialog's preview is ${bg()}`);
      assert(caption(btn) === SOLID_PICK, `while previewing the button reads "${caption(btn)}"`);
      key(hex, "Escape");
      await until(() => !$(".cp"), 1_000, () => "Escape to close the picker");
      await frames(1);
      assert(dlg.isConnected, "Escape closed the dialog along with the picker");
      assert(near(bg(), "#000000") && caption(btn) === "#000000", `after Escape the preview is ${bg()} and the button "${caption(btn)}", not the opened black`);
      assert(document.activeElement === btn, `after Escape the keyboard is on ${describeEl(document.activeElement)}, not the dialog's colour button`);
      // the dialog's Tab trap still answers: Tab on its last control wraps inside
      const confirm = Array.from(dlg.querySelectorAll<HTMLButtonElement>(".gen-footer button")).find((b) => b.textContent?.trim() === "Add solid");
      assert(confirm !== undefined, "no Add solid button in the dialog");
      confirm!.focus();
      key(confirm!, "Tab");
      const wrapped = document.activeElement;
      assert(wrapped !== confirm && wrapped !== null && dlg.contains(wrapped), `Tab from the last control went to ${describeEl(wrapped)}, not back inside the dialog`);

      // 2. a finished pick, then a press on the backdrop: only the picker closes
      hex = await openPicker(btn, dlg);
      typeHex(hex, SOLID_KEPT);
      key(hex, "Enter");
      await frames(1);
      const modal = dlg.querySelector(".gen-modal")!.getBoundingClientRect();
      const px = Math.max(2, modal.left / 2);
      const py = Math.max(2, modal.top / 2);
      const under = document.elementFromPoint(px, py);
      assert(under === dlg, `beside the dialog the hit is ${describeEl(under)}, not its backdrop`);
      const init: PointerEventInit = { bubbles: true, cancelable: true, composed: true, clientX: px, clientY: py, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true };
      dlg.dispatchEvent(new PointerEvent("pointerdown", init));
      dlg.dispatchEvent(new MouseEvent("mousedown", init));
      dlg.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
      await until(() => !$(".cp"), 1_000, () => "the backdrop press to close the picker");
      await frames(1);
      assert(dlg.isConnected, "the backdrop press that closed the picker closed the dialog too");
      assert(near(caption(btn), SOLID_KEPT) && near(bg(), SOLID_KEPT), `after the backdrop press the button reads "${caption(btn)}" and the preview ${bg()}, not ${SOLID_KEPT}`);
      // the recents are written through updateSettings, which may await first
      await until(
        () => settingsStore.get().inkColors[0] === caption(btn),
        1_000,
        () => `the newest recent colour to be the kept ${caption(btn)} (it is ${settingsStore.get().inkColors[0]})`,
      );

      // 3. the confirm adds the kept colour to the bin
      const kept = caption(btn);
      confirm!.click();
      const added = await until(
        () => (session.project.media.length === mediaBefore + 1 ? session.project.media[session.project.media.length - 1] : null),
        2_000,
        () => `the new solid in the bin (${session.project.media.length} media)`,
      );
      const gen = (added as MediaRef).generator;
      assert(gen?.type === "solid" && gen.color === kept, `the bin's new solid is ${JSON.stringify(gen)}, not ${kept}`);
      assert(!dlg.isConnected && !$(".gen-modal"), "the Add solid dialog stayed after its confirm");

      // 4. Add text: the preview text takes the pick live, Cancel adds nothing
      $<HTMLButtonElement>("#ed-add-text")!.click();
      const t = await dialog("Add text");
      const previewText = t.dlg.querySelector<HTMLElement>(".gen-preview__text")!;
      const ink = (): string => getComputedStyle(previewText).color;
      assert(caption(t.btn) === "#ffffff" && near(ink(), "#ffffff"), `the Add text dialog opened on "${caption(t.btn)}" with ${ink()} preview text, not white`);
      const thex = await openPicker(t.btn, t.dlg);
      typeHex(thex, TEXT_PICK);
      await frames(2);
      assert(near(ink(), TEXT_PICK), `while previewing ${TEXT_PICK} the preview text is ${ink()}`);
      await done();
      assert(t.dlg.isConnected && near(caption(t.btn), TEXT_PICK), `after Done the dialog is ${t.dlg.isConnected ? "open" : "gone"} and its button reads "${caption(t.btn)}"`);
      const cancel = Array.from(t.dlg.querySelectorAll<HTMLButtonElement>(".gen-footer button")).find((b) => b.textContent?.trim() === "Cancel")!;
      cancel.click();
      await until(() => !t.dlg.isConnected, 1_000, () => "Cancel to close the Add text dialog");
      assert(session.project.media.length === mediaBefore + 1, `Cancel added media (${session.project.media.length - mediaBefore} in all)`);
      return `picker above the dialog, live ${SOLID_PICK} preview, Escape and backdrop close only the picker, focus back, solid ${kept} added, text preview ${TEXT_PICK} — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });

  await test("colour-dialogs-image-solid", async () => {
    // The image editor's Add layer → Solid color: a code typed into the
    // picker over the dialog, Enter and Done; the new layer's stage pixels
    // are that colour.
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const name = "Autotest colour dialogs image";
      const p: ProjectFile = createBlankImageProject(name, IMG_W, IMG_H, "#ffffff");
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
      const layersBefore = dev.layers().length;

      $<HTMLButtonElement>("#imged-add-layer")!.click();
      const item = await until(
        () => $$<HTMLButtonElement>(".ctx-menu .ctx-menu__item").find((b) => b.textContent?.trim() === "Solid color" && rendered(b) && !b.disabled),
        2_000,
        () => "a Solid color item in the Add layer menu",
      );
      item.click();
      const { dlg, btn } = await dialog("Add solid");
      const preview = dlg.querySelector<HTMLElement>(".gen-preview--solid")!;
      const hex = await openPicker(btn, dlg);
      typeHex(hex, IMAGE_PICK);
      await frames(2);
      const bg = getComputedStyle(preview).backgroundColor;
      assert(near(bg, IMAGE_PICK), `while previewing ${IMAGE_PICK} the dialog's preview is ${bg}`);
      key(hex, "Enter");
      await done();
      assert(dlg.isConnected, "Done on the picker closed the dialog");
      const kept = caption(btn);
      assert(near(kept, IMAGE_PICK), `after Done the button reads "${kept}", not ${IMAGE_PICK}`);

      const add = Array.from(dlg.querySelectorAll<HTMLButtonElement>(".gen-footer button")).find((b) => b.textContent?.trim() === "Add solid");
      assert(add !== undefined, "no Add solid button in the dialog");
      add!.click();
      const solid = await until(
        () => {
          const top = dev.layers()[0];
          return dev.layers().length === layersBefore + 1 && top?.kind === "solid" ? top : null;
        },
        2_000,
        () => `a solid layer on top (layers: ${dev.layers().map((l) => l.kind).join(", ")})`,
      );
      const g = solid.media.generator;
      assert(g?.type === "solid" && g.color === kept, `the new layer's generator is ${JSON.stringify(g)}, not ${kept}`);
      // the stage itself: the canvas centre is inside the full-size solid
      let px: Rgb | null = null;
      await until(
        () => {
          dev.renderNow();
          const v = dev.view.store.get();
          const dx = Math.floor(v.panX + (IMG_W / 2 + 0.5) * v.zoom);
          const dy = Math.floor(v.panY + (IMG_H / 2 + 0.5) * v.zoom);
          if (dx < 0 || dy < 0 || dx >= dev.canvas.width || dy >= dev.canvas.height) return false;
          const d = dev.canvas.getContext("2d")!.getImageData(dx, dy, 1, 1).data;
          px = [d[0]!, d[1]!, d[2]!];
          return dist(px, rgbOf(kept)) <= 2;
        },
        2_000,
        () => `the stage centre to show ${kept} (it shows ${px ? `rgb(${px.join(", ")})` : "nothing"})`,
      );
      return `Add layer → Solid color: ${IMAGE_PICK} typed over the dialog, preview ${bg}, layer and stage ${kept} — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });
}
