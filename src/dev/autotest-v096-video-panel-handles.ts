// E2E blocks for 0.9.6: the video editor's panel handles (the media bin and
// the inspector hide and show from a slim handle on each panel's inner edge,
// or F4 / Shift+F4). DEV-only: imported lazily by autotest-v096.ts, never part
// of a release bundle.
//
// Nothing under src/editor is imported statically. Every check reads the
// screen: getBoundingClientRect, getClientRects, elementFromPoint. Keys are
// real keydown events at window, where the editor's ShortcutManager listens;
// the divider drag is dispatched on #ed-tl-resize the way the existing
// timeline-panel-resize block does it. The block reopens both panels and
// cancels a drag in `finally`, then parks on Home and deletes its project.
//
// Fixture: direct_h264.mp4, one clip on V1.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { createProject, uid } from "../core/project";
import { currentSession, settingsStore } from "../core/session";
import type { Clip, MediaRef, ProjectFile, Track } from "../core/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { DevHook } from "./autotest";
import type { Wave1Ctx } from "./autotest-wave1";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const f1 = (n: number): string => n.toFixed(1);

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;
const box = (r: DOMRect): string => `(${f1(r.left)}, ${f1(r.top)}) ${f1(r.width)}×${f1(r.height)}`;
const sameRect = (a: DOMRect, b: DOMRect, tol: number): boolean =>
  near(a.left, b.left, tol) && near(a.top, b.top, tol) && near(a.width, b.width, tol) && near(a.height, b.height, tol);

const AUDIO = { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false };

function projectOf(media: MediaRef): ProjectFile {
  const p = createProject("Panel handles");
  const clip: Clip = {
    id: uid(),
    mediaId: media.id,
    timelineStart: 0,
    srcIn: 2,
    srcOut: 8,
    speed: 1,
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 },
    audio: { ...AUDIO },
  };
  const v1: Track = { id: uid(), kind: "video", name: "V1", muted: false, clips: [clip] };
  return { ...p, media: [media], timeline: { ...p.timeline, tracks: [v1] } };
}

/* ================================================================== */

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const DIRECT = `${fixturesDir}\\direct_h264.mp4`;
  const paths: string[] = [];

  const hook = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;

  /** Close menus and dialogs, discard the temp session, park on Home. Never throws. */
  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("video panel handles autotest: cleanup did not finish", e);
    }
  };

  try {
    await test("v096-video-panel-handles", async () => {
      const t0 = performance.now();
      assert(await ipc.pathExists(DIRECT), `fixture ${DIRECT} is missing — run npm run fixtures`);
      const media: MediaRef = { id: uid(), ...(await ipc.probeMedia(DIRECT)) };
      const sc = settingsStore.get().shortcuts;
      assert(sc.editorMedia === "F4" && sc.editorProperties === "Shift+F4", `the panel chords are "${sc.editorMedia}" / "${sc.editorProperties}", not the defaults F4 / Shift+F4`);

      const path = await ipc.tempProjectPath("Panel handles");
      assert(/taroting-autotest/i.test(path), `the temp project path ${path} is not inside the autotest root — refusing to write there`);
      paths.push(path);
      await ipc.saveProject(path, projectOf(media));
      const prev = hook();
      navigate({ view: "editor", projectPath: path, temp: true });
      const dev = await until(
        () => {
          const d = hook();
          return d && d !== prev && $(".editor:not(.imged)") && rendered($(".timeline-canvas")) && rendered($("#ed-media-toggle")) ? d : null;
        },
        8_000,
        () => `the video editor with its panel handles — on screen: ${onScreen()}`,
      );
      await until(() => dev.media.status.get()[media.id]?.state === "ready", 8_000, () => `the clip ready — ${JSON.stringify(dev.media.status.get())}`);
      dev.engine.pause();
      dev.engine.seek(1.5);
      await sleep(60);

      const body = $(".editor__body")!;
      const bin = $("#ed-media")!;
      const main = $(".editor__main")!;
      const insp = $("#ed-inspector")!;
      const stage = $("#ed-stage")!;
      const tl = $(".timeline-panel")!;
      const divider = $("#ed-tl-resize")!;
      const left = $<HTMLButtonElement>("#ed-media-toggle")!;
      const right = $<HTMLButtonElement>("#ed-insp-toggle")!;
      assert(left.parentElement?.classList.contains("panel-edge--left") === true, "the left handle is not in its slot");
      assert(right.parentElement?.classList.contains("panel-edge--right") === true, "the right handle is not in its slot");
      assert(!$(".transport")!.contains(left) && !$(".transport")!.contains(right), "a panel handle sits in the transport row");

      const time0 = dev.engine.time;
      const playing0 = dev.engine.playing;
      const playbackSame = (when: string): void => {
        assert(dev.engine.time === time0 && dev.engine.playing === playing0, `${when}: playback moved (time ${dev.engine.time} vs ${time0}, playing ${dev.engine.playing})`);
      };

      /** The handle's 12 × 48 box is what elementFromPoint finds at its centre. */
      const hitAtCentre = (h: HTMLElement, name: string): DOMRect => {
        assert(rendered(h), `${name} is not rendered`);
        const r = h.getBoundingClientRect();
        assert(near(r.width, 12, 0.5) && near(r.height, 48, 0.5), `${name} is ${f1(r.width)}×${f1(r.height)}, not 12×48`);
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        assert(hit === h, `elementFromPoint at ${name}'s centre is ${hit instanceof HTMLElement ? hit.id || hit.className : String(hit)}`);
        return r;
      };
      /** Over the preview, its bottom at least 12 px above the timeline. */
      const overPreview = (h: HTMLElement, name: string, when: string): void => {
        const r = h.getBoundingClientRect();
        const s = stage.getBoundingClientRect();
        const tTop = tl.getBoundingClientRect().top;
        assert(r.top >= s.top - 0.5 && r.bottom <= s.bottom + 0.5, `${when}: ${name} ${box(r)} is not within the preview ${box(s)} vertically`);
        assert(r.bottom <= tTop - 12 + 0.5, `${when}: ${name}'s bottom ${f1(r.bottom)} is not 12 px above the timeline's top ${f1(tTop)}`);
      };

      let dragging = false;
      const pev = (type: string, clientY: number): void => {
        const b = tl.getBoundingClientRect();
        divider.dispatchEvent(new PointerEvent(type, { button: 0, pointerId: 7, clientX: b.left + b.width / 2, clientY, bubbles: true, cancelable: true }));
      };
      const press = (shift: boolean): KeyboardEvent => {
        const ev = new KeyboardEvent("keydown", { key: "F4", code: "F4", shiftKey: shift, bubbles: true, cancelable: true });
        window.dispatchEvent(ev);
        return ev;
      };

      try {
        // 1. Both handles drawn, the layout exactly as without them.
        const bodyR = body.getBoundingClientRect();
        const binR = bin.getBoundingClientRect();
        const mainR = main.getBoundingClientRect();
        const inspR = insp.getBoundingClientRect();
        const stage0 = stage.getBoundingClientRect();
        assert(near(binR.width + mainR.width + inspR.width, bodyR.width, 1), `bin ${f1(binR.width)} + main ${f1(mainR.width)} + inspector ${f1(inspR.width)} ≠ body ${f1(bodyR.width)}: the slots take room`);
        const l0 = hitAtCentre(left, "the left handle");
        const r0 = hitAtCentre(right, "the right handle");
        assert(near(l0.left, binR.right, 0.5), `the left handle starts at ${f1(l0.left)}, not at the bin's edge ${f1(binR.right)}`);
        assert(near(r0.right, inspR.left, 0.5), `the right handle ends at ${f1(r0.right)}, not at the inspector's edge ${f1(inspR.left)}`);
        assert(left.getAttribute("aria-label") === "Hide media" && left.title === "Hide media (F4)", `left handle reads "${left.getAttribute("aria-label")}" / "${left.title}"`);
        assert(right.getAttribute("aria-label") === "Hide properties" && right.title === "Hide properties (Shift+F4)", `right handle reads "${right.getAttribute("aria-label")}" / "${right.title}"`);

        // 2. Over the preview, clear of the transport and the lanes.
        overPreview(left, "the left handle", "at rest");
        overPreview(right, "the right handle", "at rest");

        // 3. F4 hides the bin, Shift+F4 the inspector; the handles stay at the
        // window edge, and bring them back with a click.
        assert(press(false).defaultPrevented, "F4 was not claimed by the editor's shortcuts");
        await sleep(40);
        assert(bin.getClientRects().length === 0, "the bin is still rendered after F4");
        const stage1 = stage.getBoundingClientRect();
        assert(near(stage1.width, stage0.width + binR.width, 4), `the preview is ${f1(stage1.width)} wide, not ${f1(stage0.width)} + the bin's ${f1(binR.width)}`);
        const l1 = hitAtCentre(left, "the left handle (bin hidden)");
        assert(near(l1.left, bodyR.left, 0.5), `the left handle sits at ${f1(l1.left)}, not at the window edge ${f1(bodyR.left)}`);
        assert(left.getAttribute("aria-label") === "Show media" && left.title === "Show media (F4)", `left handle reads "${left.getAttribute("aria-label")}" / "${left.title}" with the bin hidden`);
        playbackSame("after F4");

        assert(press(true).defaultPrevented, "Shift+F4 was not claimed by the editor's shortcuts");
        await sleep(40);
        assert(insp.getClientRects().length === 0, "the inspector is still rendered after Shift+F4");
        const r1 = hitAtCentre(right, "the right handle (inspector hidden)");
        assert(near(r1.right, bodyR.right, 0.5), `the right handle ends at ${f1(r1.right)}, not at the window edge ${f1(bodyR.right)}`);
        assert(right.getAttribute("aria-label") === "Show properties", `right handle reads "${right.getAttribute("aria-label")}" with the inspector hidden`);
        assert(near(stage.getBoundingClientRect().width, bodyR.width, 1), "with both panels hidden the preview is not the full width");
        playbackSame("after Shift+F4");

        left.click();
        right.click();
        await sleep(40);
        assert(rendered(bin) && rendered(insp), "a click on the handles did not bring both panels back");
        assert(sameRect(left.getBoundingClientRect(), l0, 1) && sameRect(right.getBoundingClientRect(), r0, 1), `the handles are not back where they were: ${box(left.getBoundingClientRect())} / ${box(right.getBoundingClientRect())}`);
        assert(sameRect(stage.getBoundingClientRect(), stage0, 1), `the preview is not back to ${box(stage0)}: ${box(stage.getBoundingClientRect())}`);
        playbackSame("after the handle clicks");

        // 4. A tall timeline: at mid-height the handle would sit over the
        // transport or the lanes, so it rises to stay 12 px above them.
        const bodyH = bodyR.height;
        const maxH = Math.min(640, bodyH - 120); // TIMELINE_HEIGHT_MAX, PREVIEW_MIN_H
        const target = Math.min(maxH - 2, Math.round(bodyH / 2 + 40));
        assert(target > bodyH / 2 - 36 + 4, `the window is too short (body ${f1(bodyH)} px) for a timeline that would cover the handles' mid-height`);
        const tlBefore = tl.getBoundingClientRect();
        const bottom0 = tlBefore.bottom;
        pev("pointerdown", tlBefore.top);
        dragging = true;
        pev("pointermove", bottom0 - target);
        await sleep(80); // the apply is coalesced into a frame
        const tTop = tl.getBoundingClientRect().top;
        assert(near(tl.getBoundingClientRect().height, target, 1.5), `the timeline is ${f1(tl.getBoundingClientRect().height)} px, not the dragged ${target}`);
        // the rule would have failed at plain mid-height: the floor is what moved it
        assert(bodyR.top + bodyH / 2 + 24 > tTop - 12, "the drag did not make the timeline tall enough to test the floor");
        overPreview(left, "the left handle", "with a tall timeline");
        overPreview(right, "the right handle", "with a tall timeline");
        hitAtCentre(left, "the left handle (tall timeline)");
        hitAtCentre(right, "the right handle (tall timeline)");

        // Escape abandons the drag: height and floor back together.
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        dragging = false;
        await sleep(80);
        assert(sameRect(tl.getBoundingClientRect(), tlBefore, 1), `the timeline is not back to ${box(tlBefore)} after Escape: ${box(tl.getBoundingClientRect())}`);
        assert(sameRect(left.getBoundingClientRect(), l0, 1) && sameRect(right.getBoundingClientRect(), r0, 1), `the handles did not return after Escape: ${box(left.getBoundingClientRect())} / ${box(right.getBoundingClientRect())}`);
        playbackSame("after the divider drag");

        return `handles 12×48 at the panel edges over the preview, layout unmoved; F4 / Shift+F4 hide and the handles stay at the window edge; a ${target} px timeline lifts them to ${f1(tTop - left.getBoundingClientRect().bottom)} px above it — ${ms(t0)}`;
      } finally {
        if (dragging) pev("pointercancel", 0);
        for (const h of [left, right]) if (h.isConnected && h.getAttribute("aria-pressed") === "false") h.click();
      }
    });
  } finally {
    await backHome();
    for (const p of paths) await ipc.deleteProject(p).catch(() => {});
  }
}
