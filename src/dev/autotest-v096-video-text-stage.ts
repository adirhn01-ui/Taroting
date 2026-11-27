// E2E blocks for 0.9.6: a video text with styled parts drawn
// on the stage (scheduler.ts styleGen → fillTextBox) and in the crop ghost
// (overlay.ts buildGhostMedia → fillTextBox). DEV-only: imported lazily by
// autotest-v096.ts, never part of a release bundle.
//
// Nothing under src/editor is imported statically except types: the layout
// and the measurers come through dynamic imports, the same module instances
// the stage draws with.
//
// What is checked is what the WebView renders: computed colours and sizes of
// the spans, their client rects against the shared layout (the export paints
// the same layout into its picture), the paint order under the manipulation
// overlay (elementsFromPoint), and the plain text still being one text node.
// Each block writes its own temporary project, ends on Home and deletes it.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { createProject, uid } from "../core/project";
import { currentSession } from "../core/session";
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
const f2 = (n: number): string => n.toFixed(2);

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

const PROJ_W = 1280;
const PROJ_H = 720;
const RED = "rgb(255, 51, 0)";
const WHITE = "rgb(255, 255, 255)";

/** "Hello world" in Segoe UI 96 px white; "world" red, 140 px, bold. */
const STYLED: TextGen = {
  type: "text",
  text: "Hello world",
  fontFamily: "Segoe UI",
  sizePx: 96,
  color: "#ffffff",
  bold: false,
  italic: false,
  runs: [{ s: 6, e: 11, c: "#ff3300", size: 140, bold: true }],
};
const PLAIN: TextGen = {
  type: "text",
  text: "Plain",
  fontFamily: "Segoe UI",
  sizePx: 48,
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

/** A clip whose user scale cancels the fit, so the text shows at its own
 *  size (k = 1): the box is media w×h × the stage scale. */
const clipOf = (m: MediaRef, y: number): Clip => {
  const fit = Math.min(PROJ_W / m.width!, PROJ_H / m.height!);
  return {
    id: uid(),
    mediaId: m.id,
    timelineStart: 0,
    srcIn: 0,
    srcOut: 3,
    speed: 1,
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1 / fit, x: 0, y, opacity: 1 },
    audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
  };
};

const videoTrack = (clips: Clip[]): Track => ({ id: uid(), kind: "video", name: "Video", muted: false, clips });

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close dialogs, discard a temp session, park on Home, delete `paths`.
   *  Never throws. */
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
      console.error("video text stage autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  /** Save `project` as a temp .trt and open it in the video editor. */
  const mountVideo = async (project: ProjectFile, name: string, paths: string[]): Promise<DevHook> => {
    const path = await ipc.tempProjectPath(name);
    paths.push(path);
    await ipc.saveProject(path, project);
    const hook = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
    const prev = hook();
    navigate({ view: "editor", projectPath: path, temp: true });
    return until(
      () => {
        const d = hook();
        return d && d !== prev && $(".editor:not(.imged)") && $(".preview__canvas") ? d : null;
      },
      8_000,
      () => `the video editor on "${name}" — on screen: ${onScreen()}`,
    );
  };

  /** The styled text and a plain one on two tracks of a 1280×720 project,
   *  the stage seeked into both. */
  const openStyled = async (name: string, paths: string[]) => {
    const { measureText } = await import("../editor/media/generators");
    const { layoutStyledText } = await import("../editor/media/styled-text");
    const styledMedia = textMedia(STYLED, measureText(STYLED));
    const plainMedia = textMedia(PLAIN, measureText(PLAIN));
    const styledClip = clipOf(styledMedia, -150);
    const p = createProject(name);
    const project: ProjectFile = {
      ...p,
      media: [styledMedia, plainMedia],
      timeline: {
        ...p.timeline,
        width: PROJ_W,
        height: PROJ_H,
        tracks: [videoTrack([styledClip]), videoTrack([clipOf(plainMedia, 200)])],
      },
    };
    const dev = await mountVideo(project, name, paths);
    dev.engine.seek(0.5);
    dev.engine.refresh();
    const gens = (): HTMLElement[] => $$(".preview__canvas .stage-layer__gen").filter(rendered);
    const styledEl = await until(
      () => gens().find((el) => el.children.length === 1 && el.children[0]!.children.length === 2) ?? null,
      3_000,
      () => `the styled text's rows on the stage (gen layers: ${gens().map((el) => `${el.childNodes.length} nodes "${(el.textContent ?? "").slice(0, 16)}"`).join("; ") || "none"})`,
    );
    const plainEl = gens().find((el) => el !== styledEl && el.textContent === "Plain") ?? null;
    await frames(2);
    const canvas = $(".preview__canvas")!;
    const stageScale = canvas.getBoundingClientRect().width / PROJ_W;
    return { dev, styledEl, plainEl, styledMedia, styledClip, stageScale, layout: layoutStyledText(STYLED) };
  };

  await test("video-text-styled-stage", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    try {
      const { styledEl, plainEl, styledMedia, stageScale, layout } = await openStyled("Autotest styled text stage", paths);
      const row = styledEl.children[0] as HTMLElement;
      const [span1, span2] = Array.from(row.children) as HTMLElement[];
      assert(span1!.textContent === "Hello " && span2!.textContent === "world", `the row's spans read "${span1!.textContent}" / "${span2!.textContent}"`);

      // colours and sizes as the WebView computes them
      const c1 = getComputedStyle(span1!);
      const c2 = getComputedStyle(span2!);
      assert(c2.color === RED, `"world" is ${c2.color}, not ${RED}`);
      assert(c2.fontSize === "140px", `"world" is ${c2.fontSize}, not 140px`);
      assert(Number(c2.fontWeight) >= 700, `"world" has font-weight ${c2.fontWeight}, not bold`);
      assert(c1.color === WHITE && c1.fontSize === "96px", `"Hello " is ${c1.color} ${c1.fontSize}, not white 96px`);

      // nothing on the stage paints over "world": the first hit under the
      // manipulation overlay at its centre is the span (or its text)
      const r2 = span2!.getBoundingClientRect();
      const stack = document.elementsFromPoint(r2.left + r2.width / 2, r2.top + r2.height / 2);
      const under = stack.find((el) => !el.closest(".stage-overlay")) ?? null;
      assert(under === span2, `under the overlay at "world"'s centre the first element is ${describeEl(under)}, not the span`);

      // the box: media w×h at the stage scale (k = 1)
      const box = styledEl.getBoundingClientRect();
      const wantW = styledMedia.width! * stageScale;
      const wantH = styledMedia.height! * stageScale;
      assert(Math.abs(box.width - wantW) <= 1 && Math.abs(box.height - wantH) <= 1, `the gen box is ${f2(box.width)}×${f2(box.height)}, not ${f2(wantW)}×${f2(wantH)} (media ${styledMedia.width}×${styledMedia.height} at ${f2(stageScale)})`);

      // spans and row where the shared layout (the export's picture) puts them
      const lr = layout.rows[0]!;
      assert(layout.rows.length === 1 && lr.units.length === 2, `the layout has ${layout.rows.length} row(s), ${lr.units.length} unit(s); the fixture expects 1 and 2`);
      const rowTop = (row.getBoundingClientRect().top - box.top) / stageScale;
      assert(Math.abs(rowTop - lr.top) <= 0.75, `the row's top is ${f2(rowTop)} px into the box, the layout says ${f2(lr.top)}`);
      const lefts = [span1!, span2!].map((s) => (s.getBoundingClientRect().left - box.left) / stageScale);
      for (let i = 0; i < 2; i++) {
        assert(Math.abs(lefts[i]! - lr.units[i]!.x) <= 0.5, `span ${i + 1} starts at ${f2(lefts[i]!)} px, the layout says ${f2(lr.units[i]!.x)}`);
      }
      const rowH = row.getBoundingClientRect().height / stageScale;

      // the plain text is still exactly one text node
      assert(plainEl !== null, `no plain text layer reading "Plain" on the stage`);
      assert(
        plainEl!.childNodes.length === 1 && plainEl!.firstChild!.nodeType === Node.TEXT_NODE && plainEl!.firstChild!.textContent === "Plain",
        `the plain layer holds ${plainEl!.childNodes.length} node(s): ${Array.from(plainEl!.childNodes).map((n) => n.nodeName).join(", ")}`,
      );
      return `spans at ${lefts.map(f2).join(" / ")} px (layout ${lr.units.map((u) => f2(u.x)).join(" / ")}), row ${f2(rowH)} px (layout ${f2(lr.height)}), "world" ${c2.color} ${c2.fontSize} — ${ms(t0)}`;
    } finally {
      await backHome(paths);
    }
  });

  await test("video-text-styled-ghost", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    let overlay: HTMLElement | null = null;
    try {
      const { styledEl, styledMedia, layout } = await openStyled("Autotest styled text ghost", paths);
      overlay = $(".stage-overlay");
      assert(overlay !== null, "no .stage-overlay mounted");
      const live = (styledEl.children[0]!.children[1] as HTMLElement).getBoundingClientRect();
      overlay!.dispatchEvent(new MouseEvent("dblclick", { clientX: live.left + live.width / 2, clientY: live.top + live.height / 2, bubbles: true }));
      const ghost = await until(
        () => {
          const g = $(".stage-overlay__ghost-media");
          return g && rendered(g) && g.children.length === 1 ? g : null;
        },
        2_000,
        () => `the crop ghost's rows (ghost media: ${describeEl($(".stage-overlay__ghost-media"))})`,
      );
      await frames(2);
      const spans = Array.from(ghost.children[0]!.children) as HTMLElement[];
      assert(spans.length === 2 && spans[1]!.textContent === "world", `the ghost's row has ${spans.length} span(s): ${spans.map((s) => `"${s.textContent}"`).join(", ")}`);
      const c2 = getComputedStyle(spans[1]!);
      assert(c2.color === RED, `the ghost's "world" is ${c2.color}, not ${RED}`);
      assert(getComputedStyle(spans[0]!).color === WHITE, `the ghost's "Hello " is ${getComputedStyle(spans[0]!).color}, not white`);
      // the rows scale with the ghost: "world" keeps its share of the box
      const gr = ghost.getBoundingClientRect();
      const ratio = gr.width / styledMedia.width!;
      const want = layout.rows[0]!.units[1]!.w * ratio;
      const got = spans[1]!.getBoundingClientRect().width;
      assert(ratio > 0 && Math.abs(got - want) <= Math.max(1, want * 0.02), `the ghost's "world" is ${f2(got)} px wide, the ghost's scale (${f2(ratio)}) wants ${f2(want)}`);
      overlay!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await until(() => getComputedStyle($(".stage-overlay__window")!).display === "none", 1_000, () => "crop mode to end on Escape");
      overlay = null;
      return `ghost "world" ${c2.color}, ${f2(got)} px at ×${f2(ratio)} (want ${f2(want)}) — ${ms(t0)}`;
    } finally {
      // a red run may still be in crop mode
      overlay?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await backHome(paths);
    }
  });
}
