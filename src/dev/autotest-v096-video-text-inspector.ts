// E2E blocks for 0.9.6: styling part of a video text from the inspector. The
// text field's selection is held, the controls style that part, a note says
// so and "Whole text" lets it go. DEV-only: imported lazily by
// autotest-v096.ts, never part of a release bundle.
//
// Nothing under src/editor is imported statically except types. What is
// checked is what the WebView renders: the note row's box, the stage spans'
// computed colours found by hit-testing under the manipulation overlay, the
// row's height, and the undo steps a part's style leaves. Each block writes
// its own temporary project, ends on Home and deletes it; the recent colours a
// pick pushes are put back.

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
const f1 = (n: number): string => n.toFixed(1);

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}${el.textContent ? ` "${el.textContent.slice(0, 16)}"` : ""}`;
}

const centre = (el: Element): { x: number; y: number } => {
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

/** The undo depth (History keeps it private; a dev block may read it). */
const steps = (dev: DevHook): number => (dev.session.history as unknown as { undoStack: unknown[] }).undoStack.length;

const PROJ_W = 1280;
const PROJ_H = 720;
const BLUE_HEX = "#00aaff";
const BLUE = "rgb(0, 170, 255)";
const WHITE = "rgb(255, 255, 255)";
const NOTE_WORLD = "Changes apply to the selected text: “world”";

const PLAIN: TextGen = {
  type: "text",
  text: "Hello world",
  fontFamily: "Segoe UI",
  sizePx: 96,
  color: "#ffffff",
  bold: false,
  italic: false,
};

const textMedia = (g: TextGen, size: { width: number; height: number }): MediaRef => ({
  id: uid(),
  path: "Text",
  size: 0,
  mtimeMs: 0,
  kind: "image",
  duration: 0,
  hasAudio: false,
  width: size.width,
  height: size.height,
  generator: g,
});

/** A 3 s clip at the start whose user scale cancels the fit (k = 1). */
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
      console.error("video text inspector autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
    try {
      if (JSON.stringify(settingsStore.get().inkColors) !== JSON.stringify(inkColors)) await updateSettings({ inkColors: [...inkColors] });
    } catch (e) {
      console.error("video text inspector autotest: recent colours not restored", e);
    }
  };

  /** The text layer on the stage (re-read each time: the stage may swap it). */
  const genLayer = (): HTMLElement | null => $$(".preview__canvas .stage-layer__gen").find(rendered) ?? null;
  /** The stage span reading `text`, or null. */
  const stageSpan = (text: string): HTMLElement | null => {
    const g = genLayer();
    return g ? ($$("span", g).find((s) => s.textContent === text) ?? null) : null;
  };
  /** The first stage element at the centre of `el`, under the overlay and
   *  any picker. */
  const stageHitAt = (el: Element): HTMLElement | null => {
    const c = centre(el);
    const stack = document.elementsFromPoint(c.x, c.y);
    return (stack.find((e) => !e.closest(".stage-overlay") && !e.closest(".cp")) as HTMLElement | undefined) ?? null;
  };
  /** The colour the stage paints at `text`'s span, found by hit-testing. */
  const colourAt = (text: string): string => {
    const s = stageSpan(text);
    if (!s) return `no "${text}" span (layer: ${describeEl(genLayer())})`;
    const hit = stageHitAt(s);
    if (hit !== s && !(hit && s.contains(hit))) return `the hit at "${text}" is ${describeEl(hit)}`;
    return getComputedStyle(s).color;
  };

  /** Save a one-text project as a temp .trt, open it in the video editor,
   *  seek into the clip and select it with a press on the stage. */
  const openWith = async (g: TextGen, name: string, paths: string[]) => {
    const { measureText } = await import("../editor/media/generators");
    const m = textMedia(g, measureText(g));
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
    const layer = await until(() => genLayer(), 3_000, () => "the text layer on the stage");
    await frames(2);
    const overlay = await until(() => $(".stage-overlay"), 2_000, () => "the stage overlay");
    const at = centre(layer);
    for (const type of ["pointerdown", "pointerup"]) {
      overlay.dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: at.x, clientY: at.y }),
      );
    }
    await textField();
    const genNow = (): TextGen => dev.session.project.media.find((x) => x.id === m.id)!.generator as TextGen;
    return { dev, genNow };
  };

  /** The inspector's text field (looked up afresh: a commit rebuilds it). */
  const textField = (): Promise<HTMLTextAreaElement> =>
    until(
      () => {
        const t = $<HTMLTextAreaElement>("#ed-inspector .gen-textarea");
        return rendered(t) ? t : null;
      },
      2_000,
      () => `the inspector's text field (inspector: ${describeEl($("#ed-inspector .insp-section"))})`,
    );
  const textSection = async (): Promise<HTMLElement> => (await textField()).closest<HTMLElement>(".insp-section")!;
  /** The note row, when it is laid out with a box. */
  const shownNote = (): HTMLElement | null => {
    const row = $("#ed-inspector .gen-part");
    return row && rendered(row) && row.getBoundingClientRect().height > 0 ? row : null;
  };

  /** Select [s, e) in the text field as a person does: focus, select, and
   *  the select event the field sends. */
  const selectPart = async (s: number, e: number): Promise<void> => {
    const t = await textField();
    t.focus();
    t.setSelectionRange(s, e);
    t.dispatchEvent(new Event("select", { bubbles: true }));
    await frames(2);
  };

  /** Pick `hex` for the colour button of the text section: open, type, Enter,
   *  Done. */
  const pickColour = async (hex: string): Promise<void> => {
    const sec = await textSection();
    const button = sec.querySelector<HTMLButtonElement>(".colorbtn");
    assert(rendered(button), "no colour button in the text section");
    const b = centre(button!);
    const hit = document.elementFromPoint(b.x, b.y);
    assert(hit === button || button!.contains(hit), `at the colour button's centre the hit is ${describeEl(hit)}, not the button`);
    button!.click();
    const field = await until(
      () => {
        const h = $<HTMLInputElement>(".cp .cp__hex");
        return rendered(h) && document.activeElement === h ? h : null;
      },
      2_000,
      () => `the picker's hex field to take focus (active: ${describeEl(document.activeElement)})`,
    );
    field.value = hex;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await frames(2);
    const done = $<HTMLButtonElement>(".cp .cp__done");
    assert(done !== null, "no Done button on the picker");
    done!.click();
    await until(() => !$(".cp"), 1_000, () => "the picker to close on Done");
    // the panel describes the pick one frame after the picker closed
    await frames(3);
  };

  await test("video-text-part-style", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const { dev, genNow } = await openWith(PLAIN, "Autotest video text part style", paths);
      const steps0 = steps(dev);

      await selectPart(6, 11);
      const note = await until(() => shownNote(), 1_000, () => `the note row to show (row: ${describeEl($("#ed-inspector .gen-part"))})`);
      const noteText = note.querySelector(".gen-part__note")?.textContent ?? "";
      assert(noteText === NOTE_WORLD, `the note reads "${noteText}"`);

      await pickColour(BLUE_HEX);
      const runs = JSON.stringify(genNow().runs);
      assert(runs === JSON.stringify([{ s: 6, e: 11, c: BLUE_HEX }]), `the text's runs are ${runs}`);
      assert(genNow().color === "#ffffff", `the text's own colour became ${genNow().color}`);
      assert(steps(dev) === steps0 + 1, `the part's colour left ${steps(dev) - steps0} undo step(s), not one`);
      const world = await until(() => (colourAt("world") === BLUE ? true : null), 1_500, () => `"world" to turn ${BLUE} on the stage (${colourAt("world")})`);
      assert(world && colourAt("Hello ") === WHITE, `"Hello " is ${colourAt("Hello ")}, not white`);
      // the panel kept the part through its rebuild
      const kept = await textField();
      assert(kept.selectionStart === 6 && kept.selectionEnd === 11, `after the rebuild the field holds ${kept.selectionStart}..${kept.selectionEnd}, not 6..11`);
      assert(shownNote() !== null, "the note row went away with the rebuild");

      dev.session.undo();
      dev.engine.refresh();
      await until(
        () => {
          const g = genLayer();
          return !("runs" in genNow()) && g && g.childNodes.length === 1 && g.firstChild!.nodeType === Node.TEXT_NODE ? true : null;
        },
        1_500,
        () => `the undo to give back the plain text (runs ${JSON.stringify(genNow().runs)}, layer ${genLayer()?.childNodes.length ?? 0} node(s))`,
      );
      dev.session.redo();
      dev.engine.refresh();
      await until(() => (colourAt("world") === BLUE ? true : null), 1_500, () => `the redo to bring "world" back to ${BLUE} (${colourAt("world")})`);
      assert(JSON.stringify(genNow().runs) === runs, `after the redo the runs are ${JSON.stringify(genNow().runs)}`);
      return `note "${noteText}", "world" ${BLUE} / "Hello " white, one step, undo plain, redo back — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });

  await test("video-text-part-whole", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const inkColors = [...settingsStore.get().inkColors];
    try {
      const styled: TextGen = { ...PLAIN, runs: [{ s: 6, e: 11, c: BLUE_HEX, size: 140 }] };
      const { genNow } = await openWith(styled, "Autotest video text part whole", paths);
      const rowH = (): number => {
        const g = genLayer();
        const row = g?.children[0];
        return row ? row.getBoundingClientRect().height : 0;
      };
      const h0 = await until(() => (stageSpan("world") ? rowH() : null), 2_000, () => `the styled row on the stage (layer: ${describeEl(genLayer())})`);

      await selectPart(6, 11);
      await until(() => shownNote(), 1_000, () => "the note row to show");
      const sec = await textSection();
      const whole = Array.from(sec.querySelectorAll<HTMLButtonElement>(".gen-part .btn")).find((b) => b.textContent === "Whole text");
      assert(rendered(whole ?? null), "no Whole text button on screen");
      const wc = centre(whole!);
      const hit = document.elementFromPoint(wc.x, wc.y);
      assert(hit === whole || whole!.contains(hit), `at Whole text's centre the hit is ${describeEl(hit)}`);
      whole!.click();
      await frames(2);
      assert(shownNote() === null, "the note row still shows after Whole text");
      const size = (await textSection()).querySelector<HTMLInputElement>('input[type="number"]');
      assert(size !== null && size.value === "96", `the Size field reads "${size?.value}" after Whole text, not the text's 96`);

      size!.value = "50";
      size!.dispatchEvent(new Event("change", { bubbles: true }));
      await until(() => genNow().sizePx === 50, 1_500, () => `the text's size to become 50 (${genNow().sizePx})`);
      const runs = JSON.stringify(genNow().runs);
      assert(runs === JSON.stringify([{ s: 6, e: 11, c: BLUE_HEX }]), `a whole-text size left the runs ${runs}`);
      const h1 = await until(() => (rowH() > 0 && rowH() < h0 ? rowH() : null), 1_500, () => `the stage row to get shorter than ${f1(h0)} px (${f1(rowH())})`);

      // "Big " typed at the start, then the field left: the part moves with it
      await frames(2);
      const field = await textField();
      field.focus();
      field.value = `Big ${field.value}`;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      field.dispatchEvent(new Event("change", { bubbles: true }));
      field.blur();
      await until(() => genNow().text === "Big Hello world", 1_500, () => `the text to become "Big Hello world" ("${genNow().text}")`);
      const moved = JSON.stringify(genNow().runs);
      assert(moved === JSON.stringify([{ s: 10, e: 15, c: BLUE_HEX }]), `after typing "Big " the runs are ${moved}`);
      await until(() => (colourAt("world") === BLUE ? true : null), 1_500, () => `"world" to stay ${BLUE} on the stage (${colourAt("world")})`);
      return `row ${f1(h0)} → ${f1(h1)} px at size 50, runs ${runs} → ${moved} — ${ms(t0)}`;
    } finally {
      await backHome(paths, inkColors);
    }
  });
}
