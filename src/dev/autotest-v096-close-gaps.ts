// E2E blocks for 0.9.6: Close gaps in the video editor (src/core/close-gaps.ts
// and its wiring in editor.ts / the timeline). DEV-only: imported lazily by
// autotest-v096.ts, never part of a release bundle.
//
// Nothing under src/editor is imported statically except types; the lane
// geometry comes from the timeline's own laneLayout through a dynamic import
// (the same module instance the editor draws with, so its lane scroll is the
// one on screen).
//
// Every check is on what is rendered: the timeline canvas's pixels, the menu's
// painted buttons (getClientRects + elementFromPoint), the video element's
// position. Keys are real keydown events at window, where the editor's
// ShortcutManager listens; menus open from a real contextmenu event on the
// canvas. Every wait polls with its own deadline. Each block closes its menu in
// `finally`; the last one parks on Home and deletes every project written.
//
// Fixture: direct_h264.mp4 (30 s, with a sound track). Clips use srcIn values
// that differ from their timeline starts, so a source/timeline mix-up shows.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { createProject, uid } from "../core/project";
import { currentSession, settingsStore } from "../core/session";
import { shortcutsBlocked } from "../core/shortcuts";
import type { Clip, Marker, MediaRef, ProjectFile, Track } from "../core/types";
import type { LaneRect } from "../editor/timeline/render";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { DevHook } from "./autotest";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the editor publishes on window while mounted (editor.ts, DEV). */
type EdHook = DevHook & { timeline: { xOf(t: number): number; fit(): void } };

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
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const f3 = (n: number): string => n.toFixed(3);

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && getComputedStyle(el).display !== "none";
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

const AUDIO = { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false };

function clipOf(m: MediaRef, id: string, start: number, srcIn: number, dur: number): Clip {
  return {
    id,
    mediaId: m.id,
    timelineStart: start,
    srcIn,
    srcOut: srcIn + dur,
    speed: 1,
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 },
    audio: { ...AUDIO },
  };
}

const track = (kind: "video" | "audio", name: string, clips: Clip[]): Track => ({ id: uid(), kind, name, muted: false, clips });

function project(name: string, media: MediaRef, tracks: Track[], markers: number[]): ProjectFile {
  const p = createProject(name);
  const list: Marker[] = markers.map((t) => ({ id: uid(), t, color: 0 }));
  return { ...p, media: [media], timeline: { ...p.timeline, tracks, markers: list } };
}

type Rgb = [number, number, number];

/** The canvas pixel under CSS position (x, y) relative to the canvas. The
 *  backing store is device px, so both coordinates are scaled first. */
function pixel(c: HTMLCanvasElement, x: number, y: number): Rgb {
  const r = c.getBoundingClientRect();
  const sx = c.width / r.width;
  const sy = c.height / r.height;
  const d = c.getContext("2d")!.getImageData(Math.floor(x * sx), Math.floor(y * sy), 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}
const dist = (a: Rgb, b: Rgb): number => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
/** Below this, two pixels are the same paint (allows for nothing but rounding). */
const SAME = 8;

/* ================================================================== */

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const render = await import("../editor/timeline/render");
  const DIRECT = `${fixturesDir}\\direct_h264.mp4`;
  const paths: string[] = [];
  let media: MediaRef | null = null;

  const hook = (): EdHook | undefined => (window as unknown as { __tarotingDev?: EdHook }).__tarotingDev;

  /** Close menus and dialogs, discard the temp session, park on Home. Never throws. */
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
      console.error("close gaps autotest: cleanup did not finish", e);
    }
  };

  const probe = async (): Promise<MediaRef> => {
    if (media) return media;
    assert(await ipc.pathExists(DIRECT), `fixture ${DIRECT} is missing — run npm run fixtures`);
    media = { id: uid(), ...(await ipc.probeMedia(DIRECT)) };
    return media;
  };

  /** Save `p` as a temp .trt in the autotest root and open the video editor
   *  on it, its media ready, paused at 0:00, the timeline fitted. */
  const mount = async (p: ProjectFile, name: string): Promise<EdHook> => {
    const path = await ipc.tempProjectPath(name);
    assert(/taroting-autotest/i.test(path), `the temp project path ${path} is not inside the autotest root — refusing to write there`);
    paths.push(path);
    await ipc.saveProject(path, p);
    const prev = hook();
    navigate({ view: "editor", projectPath: path, temp: true });
    const dev = await until(
      () => {
        const d = hook();
        return d && d !== prev && $(".editor:not(.imged)") && $("#media-list") && rendered($(".timeline-canvas")) ? d : null;
      },
      8_000,
      () => `the video editor on "${name}" — on screen: ${onScreen()}`,
    );
    await until(
      () => p.media.every((m) => dev.media.status.get()[m.id]?.state === "ready"),
      8_000,
      () => `every media ready — ${JSON.stringify(dev.media.status.get())}`,
    );
    dev.engine.pause();
    dev.engine.seek(0);
    dev.timeline.fit();
    await sleep(40);
    return dev;
  };

  const canvas = (): HTMLCanvasElement => {
    const c = $<HTMLCanvasElement>(".timeline-canvas");
    if (!rendered(c)) throw new Error("no painted .timeline-canvas");
    return c as HTMLCanvasElement;
  };

  const laneOf = (dev: EdHook, trackId: string): LaneRect => {
    const lane = render.laneLayout(dev.session.project).find((l) => l.track.id === trackId);
    if (!lane) throw new Error(`no lane for track ${trackId}`);
    return lane;
  };

  /** Canvas-relative CSS x of timeline time `t`, asserted inside the canvas. */
  const xAt = (dev: EdHook, t: number): number => {
    const x = dev.timeline.xOf(t);
    const w = canvas().getBoundingClientRect().width;
    assert(x > 2 && x < w - 4, `timeline time ${f3(t)} s is off the canvas (x ${x.toFixed(0)}, width ${w.toFixed(0)})`);
    return x;
  };

  /** The pixel in the middle row of `trackId`'s lane at time `t`. */
  const laneMid = (dev: EdHook, trackId: string, t: number): Rgb => {
    const lane = laneOf(dev, trackId);
    return pixel(canvas(), xAt(dev, t), lane.y + lane.h / 2);
  };

  /** Wait until the lane pixel at `t` is clip paint (differs from the empty
   *  reference at `refT`) or empty (matches it). The timeline redraws on
   *  requestRender, not synchronously, so this polls. */
  const expectPaint = async (dev: EdHook, trackId: string, t: number, refT: number, want: "clip" | "empty", when: string): Promise<void> => {
    let last = "";
    await until(
      () => {
        const ref = laneMid(dev, trackId, refT);
        const at = laneMid(dev, trackId, t);
        const d = dist(at, ref);
        last = `pixel ${at.join(",")} vs empty ${ref.join(",")} (distance ${d})`;
        return want === "clip" ? d > SAME : d <= SAME;
      },
      1_500,
      () => `${when}: the lane at ${f3(t)} s to look ${want === "clip" ? "like a clip" : "empty"} — ${last}`,
    );
  };

  const key = (k: string, code: string, ctrl = false): KeyboardEvent => {
    const ev = new KeyboardEvent("keydown", { key: k, code, ctrlKey: ctrl, bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    return ev;
  };

  /** Press G as a keyboard does; asserts the editor claimed it. */
  const pressG = (): void => {
    assert($(".modal-backdrop") === null, "a dialog is still open over the editor");
    assert(!shortcutsBlocked(), "a surface still holds the keyboard (blockShortcuts)");
    const chord = settingsStore.get().shortcuts.closeGaps;
    assert(chord === "G", `Close gaps is bound to "${chord}", not the default G`);
    const ev = key("g", "KeyG");
    assert(ev.defaultPrevented, "G was not claimed by the editor's shortcuts (no closeGaps binding or handler)");
  };

  const startsOf = (dev: EdHook, ids: readonly string[]): number[] =>
    ids.map((id) => {
      for (const t of dev.session.project.timeline.tracks) for (const c of t.clips) if (c.id === id) return c.timelineStart;
      return Number.NaN;
    });
  const markersOf = (dev: EdHook): number[] => (dev.session.project.timeline.markers ?? []).map((m) => m.t);
  const near = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) < 1e-6);

  /** V1: a at 1 (srcIn 3) and b at 5 (srcIn 10), 2 s each; A1: s at 6 (srcIn
   *  12), 3 s; markers at 4 and 8. Every layer is empty over 0-1 and 3-5. */
  const gapsProject = async (name: string): Promise<{ dev: EdHook; v1: string; a1: string }> => {
    const m = await probe();
    const v1 = track("video", "Video", [clipOf(m, "cg-a", 1, 3, 2), clipOf(m, "cg-b", 5, 10, 2)]);
    const a1 = track("audio", "Audio", [clipOf(m, "cg-s", 6, 12, 3)]);
    const dev = await mount(project(name, m, [v1, a1], [4, 8]), name);
    return { dev, v1: v1.id, a1: a1.id };
  };

  /** The rendered context menu's buttons, once it is on screen. */
  const menuButtons = async (what: string): Promise<HTMLButtonElement[]> => {
    const host = await until(() => {
      const h = $(".ctx-menu");
      return rendered(h) && h.querySelector(".ctx-menu__item") ? h : null;
    }, 1_000, () => `${what}: a rendered context menu`);
    return $$<HTMLButtonElement>(".ctx-menu__item", host);
  };

  /** A real right-click on the canvas at canvas-relative CSS (x, y). */
  const rightClick = (x: number, y: number): void => {
    closeMenu();
    const r = canvas().getBoundingClientRect();
    canvas().dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: r.left + x, clientY: r.top + y }),
    );
  };

  /** Click a menu button where it is painted (it must be the element there). */
  const clickPainted = (btn: HTMLButtonElement): void => {
    assert(rendered(btn), `the "${btn.textContent}" item is not rendered`);
    const b = btn.getBoundingClientRect();
    const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    assert(top !== null && btn.contains(top), `the "${btn.textContent}" item is covered by ${top?.className ?? "nothing"}`);
    btn.click();
  };

  try {
    /* ============================================================ */
    /* (1) nothing selected: every layer's empty time goes           */
    /* ============================================================ */
    await test("close-gaps-all-layers", async () => {
      const t0 = performance.now();
      try {
        const { dev, v1 } = await gapsProject("Close gaps all");
        const before = JSON.stringify(dev.session.project.timeline);
        // Not by construction: 0.5 s is empty before the close.
        await expectPaint(dev, v1, 0.5, 8, "empty", "before G");
        pressG();
        assert(near(startsOf(dev, ["cg-a", "cg-b", "cg-s"]), [0, 2, 3]), `starts after G: ${startsOf(dev, ["cg-a", "cg-b", "cg-s"]).join(", ")} (want 0, 2, 3)`);
        assert(near(markersOf(dev), [2, 5]), `markers after G: ${markersOf(dev).join(", ")} (want 2, 5)`);
        assert(Math.abs(dev.engine.duration() - 6) < 1e-6, `duration after G is ${f3(dev.engine.duration())} s (want 6)`);
        await expectPaint(dev, v1, 0.5, 8, "clip", "after G");
        await expectPaint(dev, v1, 3.5, 8, "clip", "after G");
        await expectPaint(dev, v1, 4.5, 8, "empty", "after G");
        // The picture at 0.5 s is clip a's source 3.5 s, not a gap.
        dev.engine.seek(0.5);
        const el = await until(
          () => {
            const v = dev.activeVideo();
            return v && !v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - 3.5) < 0.05 ? v : null;
          },
          3_000,
          () => `the video at source 3.5 s for timeline 0.5 s — active ${dev.activeVideo()?.currentTime ?? "none"}`,
        );
        const at = el.currentTime;
        dev.engine.seek(0);
        const z = key("z", "KeyZ", true);
        assert(z.defaultPrevented, "Ctrl+Z was not claimed by the editor");
        const after = JSON.stringify(dev.session.project.timeline);
        assert(after === before, "Ctrl+Z did not bring back the original timeline in one step");
        await expectPaint(dev, v1, 0.5, 8, "empty", "after Ctrl+Z");
        return `0/2/3, markers 2/5, duration 6, picture at source ${f3(at)} s; one Ctrl+Z restores — ${ms(t0)}`;
      } finally {
        closeMenu();
      }
    });

    /* ============================================================ */
    /* (2) a selected clip moves back alone                          */
    /* ============================================================ */
    await test("close-gaps-selected-clip", async () => {
      const t0 = performance.now();
      try {
        const m = await probe();
        const v1 = track("video", "Video", [clipOf(m, "cg-a", 0, 3, 2), clipOf(m, "cg-b", 5, 10, 2)]);
        const v2 = track("video", "Video 2", [clipOf(m, "cg-t", 3, 20, 1)]);
        const name = "Close gaps one";
        const dev = await mount(project(name, m, [v1, v2], [4, 8]), name);
        // Select b with a real press and release on its middle.
        const lane = laneOf(dev, v1.id);
        const r = canvas().getBoundingClientRect();
        const x = xAt(dev, 6);
        const y = lane.y + lane.h / 2;
        for (const type of ["pointerdown", "pointerup"]) {
          canvas().dispatchEvent(
            new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: type === "pointerup" ? 0 : 1, clientX: r.left + x, clientY: r.top + y }),
          );
        }
        pressG();
        assert(near(startsOf(dev, ["cg-a", "cg-b", "cg-t"]), [0, 2, 3]), `starts after G: ${startsOf(dev, ["cg-a", "cg-b", "cg-t"]).join(", ")} (want 0, 2, 3: only b moves)`);
        assert(near(markersOf(dev), [4, 8]), `markers moved: ${markersOf(dev).join(", ")} (want 4, 8)`);
        // The empty reference is 6.5 s: this timeline is 7 s long, and the
        // fitted view shows only about 7.6 s of it (8 s would be off the canvas).
        await expectPaint(dev, v1.id, 2.5, 6.5, "clip", "after G");
        await expectPaint(dev, v1.id, 5.5, 6.5, "empty", "after G");
        // Still selected: its top edge wears the selection outline, a's does not.
        let last = "";
        await until(
          () => {
            const l = laneOf(dev, v1.id);
            const sel = pixel(canvas(), xAt(dev, 3), l.y + 3.5);
            const other = pixel(canvas(), xAt(dev, 1), l.y + 3.5);
            last = `b ${sel.join(",")} vs a ${other.join(",")}`;
            return dist(sel, other) > SAME;
          },
          1_500,
          () => `the moved clip to keep its selection outline — ${last}`,
        );
        return `b 5 → 2, V2 and markers unmoved, outline kept — ${ms(t0)}`;
      } finally {
        closeMenu();
      }
    });

    /* ============================================================ */
    /* (3) the menus                                                 */
    /* ============================================================ */
    await test("close-gaps-menus", async () => {
      const t0 = performance.now();
      try {
        const { dev, v1, a1 } = await gapsProject("Close gaps menus");
        // Empty space: below the last lane when the canvas has room, else the
        // gap row between the two lanes (both are "empty" to the hit test).
        const h = canvas().getBoundingClientRect().height;
        const below = render.totalLanesHeight(dev.session.project) + 6;
        const lv = laneOf(dev, v1);
        const la = laneOf(dev, a1);
        const emptyY = below < h - 2 ? below : (lv.y + lv.h + la.y) / 2;
        const where = below < h - 2 ? "below the lanes" : "between the lanes";
        const emptyX = xAt(dev, 2);

        rightClick(emptyX, emptyY);
        let items = await menuButtons(`right-click ${where}`);
        assert(items.length === 1 && items[0]!.textContent === "Close gaps", `the empty-space menu holds ${items.map((b) => `"${b.textContent}"`).join(", ")} (want only "Close gaps")`);
        assert(!items[0]!.disabled, "Close gaps is disabled with gaps on the timeline");
        clickPainted(items[0]!);
        assert(near(startsOf(dev, ["cg-a", "cg-b", "cg-s"]), [0, 2, 3]), `starts after the menu: ${startsOf(dev, ["cg-a", "cg-b", "cg-s"]).join(", ")} (want 0, 2, 3)`);
        await expectPaint(dev, v1, 0.5, 8, "clip", "after the menu");
        await expectPaint(dev, v1, 4.5, 8, "empty", "after the menu");

        rightClick(emptyX, emptyY);
        items = await menuButtons("the second right-click");
        assert(items[0]!.disabled, "Close gaps is still enabled with no gap left");
        assert(items[0]!.title === "No gaps to close", `the disabled item's tooltip is "${items[0]!.title}"`);

        // A lane's empty stretch (V1 ends at 4 now): Close gaps comes first.
        rightClick(xAt(dev, 7), lv.y + lv.h / 2);
        items = await menuButtons("right-click on a lane");
        assert(items[0]!.textContent === "Close gaps", `the lane menu starts with "${items[0]!.textContent}"`);
        assert(items.some((b) => (b.textContent ?? "").startsWith("Delete layer")), "the lane menu lost Delete layer");

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await until(() => !rendered($(".ctx-menu")), 1_000, () => "Escape to close the menu");
        return `menu ${where} closes every gap, then reads disabled; the lane menu leads with it; Escape closes — ${ms(t0)}`;
      } finally {
        closeMenu();
      }
    });
  } finally {
    await backHome();
    for (const p of paths) await ipc.deleteProject(p).catch(() => {});
  }
}
