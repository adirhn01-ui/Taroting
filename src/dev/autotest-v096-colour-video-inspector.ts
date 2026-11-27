// E2E blocks for 0.9.6: the video inspector's Solid and Text colour, now the
// shared colour button (ui/color-button.ts) opening the shared picker. DEV-only:
// imported lazily by autotest-v096.ts, never part of a release bundle.
//
// Nothing under src/editor is imported statically except types. What is checked
// is what the WebView renders: the button's caption and hit-test, the picker's
// focused hex field, the stage layer's computed colour under a typed code, the
// panel NOT being rebuilt under the open picker (the same button element stays
// connected), and the undo steps a pick leaves. Each block writes its own
// temporary project, ends on Home and deletes it; the recent colours a pick
// pushes are put back.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { createProject, uid } from "../core/project";
import { currentSession, settingsStore, updateSettings } from "../core/session";
import type { Clip, Generator, MediaRef, ProjectFile, Track } from "../core/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { DevHook } from "./autotest";
import type { Wave1Ctx } from "./autotest-wave1";

type TextGen = Extract<Generator, { type: "text" }>;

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
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

const centre = (el: Element): { x: number; y: number } => {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

/** The undo depth (History keeps it private; a dev block may read it). */
const steps = (dev: DevHook): number => (dev.session.history as unknown as { undoStack: unknown[] }).undoStack.length;

const PROJ_W = 1280;
const PROJ_H = 720;

const SOLID_HEX = "#123456";
const SOLID_RGB = "rgb(18, 52, 86)";
const PICK_HEX = "#12ab34";
const PICK_RGB = "rgb(18, 171, 52)";
const TEXT_PICK_HEX = "#ff3300";
const TEXT_PICK_RGB = "rgb(255, 51, 0)";
const WHITE = "rgb(255, 255, 255)";

const TEXT: TextGen = {
  type: "text",
  text: "Colour",
  fontFamily: "Segoe UI",
  sizePx: 120,
  color: "#ffffff",
  bold: true,
  italic: false,
};

const genMedia = (g: Generator, w: number, h: number, name: string): MediaRef => ({
  id: uid(),
  path: name,
  size: 0,
  mtimeMs: 0,
  kind: "image",
  duration: 0,
  hasAudio: false,
  width: w,
  height: h,
  generator: g,
});

/** A 3 s clip at the start; the user scale cancels the fit, so the layer shows
 *  at its own size (a full-frame solid fills the stage). */
const clipOf = (m: MediaRef): Clip => {
  const fit = Math.min(PROJ_W / m.width!, PROJ_H / m.height!);
  return {
    id: uid(),
    mediaId: m.id,
    timelineStart: 0,
    srcIn: 0,
    srcOut: 3,
    speed: 1,
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1 / fit, x: 0, y: 0, opacity: 1 },
    audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
  };
};

const videoTrack = (clips: Clip[]): Track => ({ id: uid(), kind: "video", name: "Video", muted: false, clips });

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close an open picker and dialogs, discard a temp session, park on Home,
   *  delete `paths`, put the recent colours back. Never throws. */
  const backHome = async (paths: readonly string[], inkColors: readonly string[]): Promise<void> => {
    try {
      $<HTMLButtonElement>(".cp .cp__done")?.click();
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
      console.error("colour video inspector autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
    try {
      if (JSON.stringify(settingsStore.get().inkColors) !== JSON.stringify(inkColors)) await updateSettings({ inkColors: [...inkColors] });
    } catch (e) {
      console.error("colour video inspector autotest: recent colours not restored", e);
    }
  };

  /** Save a one-clip project as a temp .trt, open it in the video editor,
   *  seek into the clip and select it with a press on the stage. */
  const openWith = async (m: MediaRef, name: string, paths: string[]) => {
    const p = createProject(name);
    const project: ProjectFile = {
      ...p,
      media: [m],
      timeline: { ...p.timeline, width: PROJ_W, height: PROJ_H, tracks: [videoTrack([clipOf(m)])] },
    };
    const path = await ipc.tempProjectPath(name);
    paths.push(path);
    await ipc.saveProject(path, project);
    const hook = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
    const prev = hook();
    navigate({ view: "editor", projectPath: path, temp: true });
    const dev = await until(
      () => {
        const d = hook();
        return d && d !== prev && $(".editor:not(.imged)") && $(".preview__canvas") ? d : null;
      },
      8_000,
      () => `the video editor on "${name}" — on screen: ${onScreen()}`,
    );
    dev.engine.seek(0.5);
    dev.engine.refresh();
    const layer = await until(
      () => $$(".preview__canvas .stage-layer__gen").find(rendered) ?? null,
      3_000,
      () => "the generated layer on the stage",
    );
    await frames(2);
    // a real press and release on the layer selects it (the overlay's hit test)
    const overlay = await until(() => $(".stage-overlay"), 2_000, () => "the stage overlay");
    const at = centre(layer);
    for (const type of ["pointerdown", "pointerup"]) {
      overlay.dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: at.x, clientY: at.y }),
      );
    }
    const button = await until(
      () => {
        const b = $<HTMLButtonElement>("#ed-inspector .insp-section .colorbtn");
        return rendered(b) ? b : null;
      },
      2_000,
      () => `the inspector's colour button (inspector: ${describeEl($("#ed-inspector .insp-section"))})`,
    );
    return { dev, layer, button };
  };

  /** Click the button: the picker opens with its hex field focused and its
   *  whole text selected. */
  const openPicker = async (button: HTMLButtonElement): Promise<HTMLInputElement> => {
    const b = centre(button);
    const hit = document.elementFromPoint(b.x, b.y);
    assert(hit === button || button.contains(hit), `at the colour button's centre the hit is ${describeEl(hit)}, not the button`);
    button.click();
    const hex = await until(
      () => {
        const h = $<HTMLInputElement>(".cp .cp__hex");
        return rendered(h) && document.activeElement === h ? h : null;
      },
      2_000,
      () => `the picker's hex field to take focus (active: ${describeEl(document.activeElement)})`,
    );
    const cp = $(".cp")!;
    const c = centre(cp);
    const top = document.elementFromPoint(c.x, c.y);
    assert(top !== null && cp.contains(top), `at the picker's centre the hit is ${describeEl(top)}, not the picker`);
    assert(hex.selectionStart === 0 && hex.selectionEnd === hex.value.length, `the hex field opened with ${hex.selectionStart}..${hex.selectionEnd} of "${hex.value}" selected`);
    return hex;
  };

  const typeHex = (hex: HTMLInputElement, v: string): void => {
    hex.value = v;
    hex.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const enter = (hex: HTMLInputElement): void => {
    hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  };
  const done = async (): Promise<void> => {
    const btn = $<HTMLButtonElement>(".cp .cp__done");
    assert(btn !== null, "no Done button on the picker");
    btn!.click();
    await until(() => !$(".cp"), 1_000, () => "the picker to close on Done");
  };

  /** The stage's first element at a point left of centre (the picker sits
   *  over the right-hand inspector, never there), under the overlay. */
  const stageHit = (): HTMLElement | null => {
    const r = $(".preview__canvas")!.getBoundingClientRect();
    const stack = document.elementsFromPoint(r.left + r.width * 0.3, r.top + r.height / 2);
    return (stack.find((el) => !el.closest(".stage-overlay") && !el.closest(".cp")) as HTMLElement | undefined) ?? null;
  };

  await test("colour-video-solid-live", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const m = genMedia({ type: "solid", color: SOLID_HEX }, PROJ_W, PROJ_H, "Solid");
      const { dev, button } = await openWith(m, "Autotest colour video solid", paths);
      const caption = (b: Element): string => b.querySelector(".colorbtn__hex")?.textContent ?? "";
      assert(caption(button) === SOLID_HEX, `the button reads "${caption(button)}", not ${SOLID_HEX}`);
      const under0 = stageHit();
      assert(under0 !== null && getComputedStyle(under0).backgroundColor === SOLID_RGB, `the stage shows ${describeEl(under0)} ${under0 ? getComputedStyle(under0).backgroundColor : ""}, not the solid ${SOLID_RGB}`);
      const steps0 = steps(dev);

      const hex = await openPicker(button);
      typeHex(hex, PICK_HEX);
      await frames(3);
      const under1 = stageHit();
      const bg1 = under1 ? getComputedStyle(under1).backgroundColor : "nothing";
      assert(bg1 === PICK_RGB, `while previewing ${PICK_HEX} the stage shows ${bg1}`);
      assert(steps(dev) === steps0, `a preview left ${steps(dev) - steps0} undo step(s)`);
      assert(button.isConnected && $("#ed-inspector .colorbtn") === button, "the panel was rebuilt under the open picker");
      assert(rendered($(".cp")), "the picker closed under the preview");

      enter(hex);
      await frames(2);
      assert(steps(dev) === steps0 + 1, `Enter left ${steps(dev) - steps0} undo step(s), not one`);
      assert(button.isConnected, "the panel was rebuilt under the open picker after Enter");

      await done();
      assert(steps(dev) === steps0 + 1, `Done added a step (${steps(dev) - steps0} in all)`);
      const after = await until(
        () => {
          const b = $("#ed-inspector .insp-section .colorbtn");
          return b && b !== button && rendered(b) ? b : null;
        },
        1_000,
        () => "the panel to describe the pick one frame after the picker closed",
      );
      assert(caption(after) === PICK_HEX, `after Done the button reads "${caption(after)}", not ${PICK_HEX}`);
      assert(settingsStore.get().inkColors[0] === PICK_HEX, `the newest recent colour is ${settingsStore.get().inkColors[0]}, not ${PICK_HEX}`);

      dev.session.undo();
      dev.engine.refresh();
      await until(
        () => {
          const u = stageHit();
          return u && getComputedStyle(u).backgroundColor === SOLID_RGB;
        },
        1_000,
        () => `one undo to bring back ${SOLID_RGB} (stage: ${stageHit() ? getComputedStyle(stageHit()!).backgroundColor : "nothing"})`,
      );
      return `preview ${bg1} with no step and no rebuild, one step on Enter, caption ${PICK_HEX} after Done, undo back — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });

  await test("colour-video-text-commit", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const { measureText } = await import("../editor/media/generators");
      const box = measureText(TEXT);
      const m = genMedia(TEXT, box.width, box.height, "Text");
      const { dev, button } = await openWith(m, "Autotest colour video text", paths);
      // re-read each time: the stage may swap the layer's element
      const textColor = (): string => {
        const el = $$(".preview__canvas .stage-layer__gen").find(rendered);
        return el ? getComputedStyle(el).color : "no text layer";
      };
      const mediaNow = (): MediaRef => dev.session.project.media.find((x) => x.id === m.id)!;
      assert(textColor() === WHITE, `the text is ${textColor()}, not white`);
      const steps0 = steps(dev);

      const hex = await openPicker(button);
      typeHex(hex, TEXT_PICK_HEX);
      await frames(3);
      // no live preview for a text (it would re-measure per move): the stage
      // keeps its colour, the button's face shows the code
      assert(textColor() === WHITE, `while previewing the text turned ${textColor()}`);
      const cap = button.querySelector(".colorbtn__hex")?.textContent ?? "";
      assert(cap === TEXT_PICK_HEX, `while previewing the button reads "${cap}", not ${TEXT_PICK_HEX}`);
      assert(steps(dev) === steps0, `a preview left ${steps(dev) - steps0} undo step(s)`);

      enter(hex);
      await until(() => textColor() === TEXT_PICK_RGB, 1_500, () => `the text to take ${TEXT_PICK_RGB} on Enter (it is ${textColor()})`);
      assert(steps(dev) === steps0 + 1, `Enter left ${steps(dev) - steps0} undo step(s), not one`);
      assert(mediaNow().width === box.width && mediaNow().height === box.height, `the text's box moved: ${mediaNow().width}×${mediaNow().height}, was ${box.width}×${box.height}`);
      assert(button.isConnected, "the panel was rebuilt under the open picker after Enter");

      await done();
      await frames(2);
      assert(steps(dev) === steps0 + 1, `Done added a step (${steps(dev) - steps0} in all)`);
      return `no live text preview, ${TEXT_PICK_RGB} and one step on Enter, box ${box.width}×${box.height} kept — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });
}
