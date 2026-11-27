// E2E blocks for 0.9.6: video-text-export. DEV-only: imported lazily by
// autotest-v096.ts.
//
// A video text with a styled part is exported as a picture the WebView draws
// (editor/export/text-rasters.ts), handed to the backend and fed to ffmpeg as
// a still read at the export's rate. This block exports one such text beside a
// plain one and reads the frames back in colour: the styled part is red where
// the stage shows it, the plain text keeps drawtext, and the clip's keyframed
// scale and opacity still apply to the picture.

import { invoke } from "@tauri-apps/api/core";
import { ipc, mediaUrl } from "../core/ipc";
import { navigate } from "../core/nav";
import { createProject, uid } from "../core/project";
import { currentSession } from "../core/session";
import type { Clip, Generator, MediaRef, ProjectFile, Track } from "../core/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { DevHook } from "./autotest";
import type { Wave1Ctx } from "./autotest-wave1";
import type { ExportSpec, TextRasterRef } from "../editor/export/export-ipc";

type TextGen = Extract<Generator, { type: "text" }>;

const W = 640;
const H = 360;

const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });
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

/** A promise with a deadline whose message says what it was waiting for. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer = 0;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const baseName = (p: string): string => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);
const dirName = (p: string): string => p.slice(0, Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const f2 = (n: number): string => n.toFixed(2);

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

/* ---------------- pixels, in colour ---------------- */

interface Rgba {
  w: number;
  h: number;
  d: Uint8ClampedArray;
}

interface Box {
  n: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** the highest luma among the counted pixels */
  peak: number;
}

const emptyBox = (): Box => ({ n: 0, left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity, peak: 0 });
const boxW = (b: Box): number => (b.n > 0 ? b.right - b.left + 1 : 0);
const boxStr = (b: Box): string => (b.n > 0 ? `${b.n} px in x ${b.left}..${b.right} y ${b.top}..${b.bottom} (peak luma ${Math.round(b.peak)})` : "none");

/** The ink classes of one band of rows [y0, y1): red-dominant pixels (the
 *  styled part), white-ish ones (the base style) and any ink at all. The
 *  ground is black, so the thresholds sit well clear of it and of the faded
 *  ink at the clip's lowest opacity. */
function inkOf(f: Rgba, y0: number, y1: number): { red: Box; white: Box; any: Box } {
  const red = emptyBox();
  const white = emptyBox();
  const any = emptyBox();
  const add = (b: Box, x: number, y: number, l: number): void => {
    b.n++;
    if (x < b.left) b.left = x;
    if (x > b.right) b.right = x;
    if (y < b.top) b.top = y;
    if (y > b.bottom) b.bottom = y;
    if (l > b.peak) b.peak = l;
  };
  for (let y = Math.max(0, y0); y < Math.min(f.h, y1); y++) {
    for (let x = 0; x < f.w; x++) {
      const i = (y * f.w + x) * 4;
      const r = f.d[i]!;
      const g = f.d[i + 1]!;
      const b = f.d[i + 2]!;
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const hi = Math.max(r, g, b);
      const lo = Math.min(r, g, b);
      if (hi > 60) add(any, x, y, l);
      if (r > 70 && r > 2.2 * g && r > 2.2 * b) add(red, x, y, l);
      else if (lo > 70 && hi - lo < 45) add(white, x, y, l);
    }
  }
  return { red, white, any };
}

/** Frames of a video file at `times` (s), in RGBA, decoded by the webview the
 *  way the preview decodes (crossOrigin anonymous over the asset protocol). */
async function rgbaFrames(path: string, times: number[]): Promise<Rgba[]> {
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "auto";
  v.crossOrigin = "anonymous";
  const once = (ev: string, limit: number, what: string): Promise<void> =>
    within(
      new Promise<void>((resolve, reject) => {
        const ok = (): void => {
          v.removeEventListener("error", bad);
          resolve();
        };
        const bad = (): void => {
          v.removeEventListener(ev, ok);
          reject(new Error(`${what}: the webview refused ${baseName(path)} (MediaError ${v.error?.code ?? "?"} ${v.error?.message ?? ""})`));
        };
        v.addEventListener(ev, ok, { once: true });
        v.addEventListener("error", bad, { once: true });
      }),
      limit,
      what,
    );
  try {
    const loaded = once("loadeddata", 5_000, `${baseName(path)} to load in a <video>`);
    v.src = mediaUrl(path);
    await loaded;
    const w = v.videoWidth;
    const h = v.videoHeight;
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    const out: Rgba[] = [];
    for (const t of times) {
      const seeked = once("seeked", 3_000, `${baseName(path)} to seek to ${t} s`);
      v.currentTime = t;
      await seeked;
      g.drawImage(v, 0, 0, w, h);
      out.push({ w, h, d: g.getImageData(0, 0, w, h).data });
    }
    c.width = 0;
    return out;
  } finally {
    v.removeAttribute("src");
    v.load();
  }
}

/* ---------------- export ---------------- */

/** Start an export and wait for ITS outcome (a copy of autotest.ts's private
 *  runExportJob that also hands over the styled texts' pictures). */
async function runExportJob(
  spec: ExportSpec,
  refs: TextRasterRef[],
  capMs: number,
): Promise<{ ok: true; path: string } | { ok: false; detail: string }> {
  const { startExport } = await import("../editor/export/export-ipc");
  const { onJobEvents } = await import("../core/ipc");
  type Outcome = { ok: true; path: string } | { ok: false; detail: string };
  const seen = new Map<number, Outcome>();
  let wanted: number | null = null;
  let settle: (o: Outcome) => void = () => {};
  const outcome = new Promise<Outcome>((r) => (settle = r));
  const note = (id: number, o: Outcome): void => {
    if (wanted === null) seen.set(id, o);
    else if (id === wanted) settle(o);
  };
  const un = await onJobEvents({
    onDone: (e) => note(e.id, { ok: true, path: String(e.output.path ?? spec.outPath) }),
    onFailed: (e) => note(e.id, { ok: false, detail: `${e.message} | ${e.logTail.slice(-3).join(" / ")}` }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const id = await startExport(spec, refs);
    wanted = id;
    const early = seen.get(id);
    if (early) return early;
    return await Promise.race([
      outcome,
      new Promise<Outcome>((r) => {
        timer = setTimeout(() => r({ ok: false, detail: `export timed out after ${capMs / 1000}s` }), capMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    un();
  }
}

/* ---------------- the project ---------------- */

const STYLED_RED = "#ff2200";
/** Keyframes in source seconds over the clip's one second. A text fits the
 *  canvas at scale 1 (like any media), so these scales keep it well inside. */
const SCALE_KF = [
  { t: 0, v: 0.3 },
  { t: 1, v: 0.45 },
];
const OPACITY_KF = [
  { t: 0, v: 1 },
  { t: 1, v: 0.4 },
];
const at = (kf: { t: number; v: number }[], t: number): number => kf[0]!.v + (kf[1]!.v - kf[0]!.v) * t;

const gen = (text: string, runs?: TextGen["runs"]): TextGen => ({
  type: "text",
  text,
  fontFamily: "Georgia",
  sizePx: 64,
  color: "#ffffff",
  bold: false,
  italic: false,
  ...(runs ? { runs } : {}),
});

const textMedia = (g: TextGen, box: { width: number; height: number }): MediaRef => ({
  id: uid(),
  path: "Text",
  size: 0,
  mtimeMs: 0,
  kind: "image",
  duration: 0,
  hasAudio: false,
  width: box.width,
  height: box.height,
  generator: g,
});

const clipOf = (m: MediaRef, over: { x?: number; y?: number; scale?: number; keyframes?: Clip["keyframes"] }): Clip => ({
  id: uid(),
  mediaId: m.id,
  timelineStart: 0,
  srcIn: 0,
  srcOut: 1,
  speed: 1,
  transform: { rotate: 0, flipH: false, flipV: false, scale: over.scale ?? 1, x: over.x ?? 0, y: over.y ?? 0, opacity: 1 },
  audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
  ...(over.keyframes ? { keyframes: over.keyframes } : {}),
});

const videoTrack = (clips: Clip[]): Track => ({ id: uid(), kind: "video", name: "Video", muted: false, clips });

/* ================================================================== */

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  /** Close dialogs, discard a temp session, park on Home, delete `paths`
   *  (projects). Never throws. */
  const backHome = async (paths: readonly string[] = []): Promise<void> => {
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
      console.error("video text export autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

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

  await test("video-text-styled-export", async () => {
    const t0 = performance.now();
    const paths: string[] = [];
    const outs: string[] = [];
    let refs: TextRasterRef[] = [];
    try {
      const { measureTextWhenReady } = await import("../editor/media/generators");
      const { prepareTextRasters } = await import("../editor/export/text-rasters");

      // "Cd" red, "Ab" white, on the top track; "Plain" below it, unstyled.
      const measured = await measureTextWhenReady(gen("Ab Cd", [{ s: 3, e: 5, c: STYLED_RED }]));
      const styled = textMedia(measured.gen, measured);
      const plainM = await measureTextWhenReady(gen("Plain"));
      const plain = textMedia(plainM.gen, plainM);
      const keyframes = { scale: SCALE_KF.map((k) => ({ ...k })), opacity: OPACITY_KF.map((k) => ({ ...k })) };
      const styledClip = clipOf(styled, { x: 60, y: -40, scale: SCALE_KF[0]!.v, keyframes });
      const plainClip = clipOf(plain, { y: 110, scale: 0.25 });
      const base = createProject("Autotest styled text export");
      const project: ProjectFile = {
        ...base,
        media: [styled, plain],
        timeline: { ...base.timeline, width: W, height: H, tracks: [videoTrack([styledClip]), videoTrack([plainClip])] },
      };

      // The stage at 0.8 s: where the styled text's box sits, in export pixels.
      const dev = await mountVideo(project, "Autotest styled text export", paths);
      dev.engine.seek(0.8);
      dev.engine.refresh();
      const layer = await until(
        () => $$(".preview__canvas .stage-layer__gen").find((el) => rendered(el) && el.querySelector("span") !== null) ?? null,
        3_000,
        () => `the styled text drawn as spans on the stage (gen layers: ${$$(".preview__canvas .stage-layer__gen").map((el) => `"${(el.textContent ?? "").slice(0, 12)}" ${el.children.length} children`).join("; ") || "none"})`,
      );
      await frames(2);
      const cv = $(".preview__canvas")!.getBoundingClientRect();
      const lr = layer.getBoundingClientRect();
      const k = W / cv.width;
      const stageBox = { left: (lr.left - cv.left) * k, right: (lr.right - cv.left) * k, top: (lr.top - cv.top) * k, bottom: (lr.bottom - cv.top) * k };
      assert(stageBox.left >= 0 && stageBox.right <= W && stageBox.top >= 0 && stageBox.bottom <= H, `the styled text's stage box runs off the canvas: ${JSON.stringify(stageBox)}`);

      // The pictures: exactly one, for the styled media.
      const tp = performance.now();
      refs = (await within(prepareTextRasters(project.media, project.timeline, () => false), 5_000, "the styled text's picture")) ?? [];
      const prepMs = ms(tp);
      assert(refs.length === 1 && refs[0]!.mediaId === styled.id, `prepareTextRasters answered ${JSON.stringify(refs)}, not one picture for the styled text ${styled.id}`);
      assert(/^[0-9a-f]{16}$/.test(refs[0]!.key), `the picture's key ${refs[0]!.key} is not 16 lowercase hex digits`);

      // The export, software, to the autotest root (no Save As dialog).
      const dir = dirName((await ipc.tempProjectsDir()).replace(/[\\/]+$/, ""));
      assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write test output there`);
      const out = `${dir}\\autotest-styled-text-${Date.now().toString(36)}.mp4`;
      outs.push(out);
      const spec: ExportSpec = {
        media: project.media,
        timeline: project.timeline,
        preset: { format: "mp4", vcodec: "h264", resolution: { w: W, h: H }, fps: 30, videoBitrate: "auto", audioBitrate: "auto", useHardware: false },
        outPath: out,
      };
      const te = performance.now();
      const result = await runExportJob(spec, refs, 20_000);
      assert(result.ok, `the export with a styled text failed: ${result.ok ? "" : result.detail}`);
      const exportMs = ms(te);

      const [a, b] = await rgbaFrames(out, [0.2, 0.8]);
      assert(a!.w === W && a!.h === H, `the export is ${a!.w}x${a!.h}, not ${W}x${H}`);
      // The styled text is centred 40 px above the middle, the plain one
      // 110 px below it: the bands are split between them.
      const SPLIT = 236;
      const sa = inkOf(a!, 0, SPLIT);
      const sb = inkOf(b!, 0, SPLIT);
      const pa = inkOf(a!, SPLIT, H);
      const pb = inkOf(b!, SPLIT, H);

      for (const [when, s] of [["0.2 s", sa], ["0.8 s", sb]] as const) {
        assert(s.red.n > 40, `at ${when} the styled text shows no red part: red ${boxStr(s.red)}, white ${boxStr(s.white)}`);
        assert(s.white.n > 40, `at ${when} the styled text shows no white part: white ${boxStr(s.white)}, red ${boxStr(s.red)}`);
        assert(s.red.left >= s.white.right, `at ${when} the red part (x ${s.red.left}..${s.red.right}) is not right of the white "Ab" (x ${s.white.left}..${s.white.right})`);
      }
      for (const [when, p] of [["0.2 s", pa], ["0.8 s", pb]] as const) {
        assert(p.white.n > 40, `at ${when} the plain text shows too little white ink: ${boxStr(p.white)}`);
        assert(p.red.n <= 3, `at ${when} the plain text has red in it: ${boxStr(p.red)}`);
      }

      // Keyframed scale: the styled ink is wider at 0.8 s by the scale ratio.
      const wantW = at(SCALE_KF, 0.8) / at(SCALE_KF, 0.2);
      const gotW = boxW(sb.any) / boxW(sa.any);
      assert(Math.abs(gotW / wantW - 1) <= 0.15, `the styled ink is ${boxW(sa.any)} px wide at 0.2 s and ${boxW(sb.any)} px at 0.8 s (×${f2(gotW)}), not about ×${f2(wantW)}: the scale keyframes did not reach the picture`);
      // Keyframed opacity: the white part's brightest pixel fades by the opacity ratio.
      const wantL = at(OPACITY_KF, 0.8) / at(OPACITY_KF, 0.2);
      const gotL = sb.white.peak / sa.white.peak;
      assert(Math.abs(gotL / wantL - 1) <= 0.15, `the white part's peak luma is ${Math.round(sa.white.peak)} at 0.2 s and ${Math.round(sb.white.peak)} at 0.8 s (×${f2(gotL)}), not about ×${f2(wantL)}: the opacity keyframes did not reach the picture`);

      // Parity with the stage: the exported ink at 0.8 s lies inside the
      // stage's box, grown by 3 px.
      const g = 3;
      const ink = sb.any;
      assert(
        ink.left >= stageBox.left - g && ink.right <= stageBox.right + g && ink.top >= stageBox.top - g && ink.bottom <= stageBox.bottom + g,
        `the exported styled ink at 0.8 s (${boxStr(ink)}) is not inside the stage's box x ${f2(stageBox.left)}..${f2(stageBox.right)} y ${f2(stageBox.top)}..${f2(stageBox.bottom)} (±${g} px)`,
      );

      return `picture prepared in ${prepMs} (box ${styled.width}x${styled.height}); export ${exportMs}; 0.2 s red ${boxStr(sa.red)}, white ${boxStr(sa.white)}; 0.8 s red ${boxStr(sb.red)}, white ${boxStr(sb.white)}; width ×${f2(gotW)} (want ${f2(wantW)}), peak ×${f2(gotL)} (want ${f2(wantL)}); plain red ${pa.red.n}/${pb.red.n} px — ${ms(t0)}`;
    } finally {
      // The backend took the picture when the export started; a block that
      // failed before that leaves it waiting, and discarding a taken key is a
      // no-op.
      if (refs.length > 0) {
        const { discardTextRasters } = await import("../editor/export/export-ipc");
        await discardTextRasters(refs.map((r) => r.key)).catch(() => {});
      }
      await backHome(paths);
      for (const o of outs) await removeTestFile(o).catch(() => {});
    }
  });
}
