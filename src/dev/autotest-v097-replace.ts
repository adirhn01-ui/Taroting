// E2E blocks for 0.9.7: "Replace the original". DEV-only: imported lazily by
// autotest-v097.ts.
//   export-replace-original — a short video made in the run's scratch root
//     (an ordinary export of a fixture: no command copies a file there) is
//     opened as a temporary project the way the viewer does it; a trim makes
//     the result clearly shorter; the real dialog offers the choice (a real
//     box, hit-tested), Replace is picked and run. Then: the file at the
//     original's path probes at the NEW length, no `.part` is left, the app is
//     on the viewer showing that path, and the temporary project file is gone.
// Under the harness the backend removes the original outright instead of
// sending it to the Recycle Bin, so nothing reaches the owner's bin. Every
// file the block writes is under the scratch root and is removed at the end;
// the run ends on Home.

import { invoke } from "@tauri-apps/api/core";
import { errorDetail, ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { isTempProjectPath, openMediaAsProject } from "../core/open-media";
import { createProject, importMediaAsClip, trimClip } from "../core/project";
import { currentSession, type ProjectSession } from "../core/session";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the video editor publishes on window while mounted (editor.ts, DEV). */
interface EditorDev {
  session: ProjectSession;
}
/** What the viewer publishes on window while mounted (viewer.ts, DEV). */
interface ViewerDev {
  path(): string;
}
const editorDev = (): EditorDev | undefined => (window as unknown as { __tarotingDev?: EditorDev }).__tarotingDev;
const viewerDev = (): ViewerDev | undefined => (window as unknown as { __tarotingViewerDev?: ViewerDev }).__tarotingViewerDev;

/** Delete a non-project file a block wrote: harness-only, scratch root only. */
const removeTestFile = (path: string): Promise<void> => invoke<void>("debug_remove_test_file", { path });

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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
const text = (sel: string): string => ($(sel)?.textContent ?? "").trim();
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const norm = (p: string): string => p.replace(/\//g, "\\").toLowerCase();
const baseName = (p: string): string => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);

function onScreen(): string {
  const scr = $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
  const dlg = $(".modal-backdrop") ? `dialog "${text(".modal-backdrop .modal__header")}"` : "no dialog";
  return `${scr}, ${dlg}`;
}

/** Laid out AND painted at its own centre: what a pointer there would press. */
function pressable(el: HTMLElement | null): string | null {
  if (!el || !el.isConnected || el.getClientRects().length === 0) return "not laid out";
  if (getComputedStyle(el).visibility === "hidden") return "hidden";
  const r = el.getBoundingClientRect();
  if (r.width < 4 || r.height < 4) return `only ${r.width}x${r.height} px`;
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return hit === el || (hit !== null && el.contains(hit)) ? null : `covered by ${hit ? hit.tagName.toLowerCase() + "." + hit.className : "nothing"}`;
}

/** One export job, start to finish (the dialog's own wire calls). */
async function exportOnce(spec: import("../editor/export/export-ipc").ExportSpec, capMs: number): Promise<void> {
  const { startExport } = await import("../editor/export/export-ipc");
  const { onJobEvents } = await import("../core/ipc");
  let wanted: number | null = null;
  const seen = new Map<number, string | null>();
  let settle: (failure: string | null) => void = () => {};
  const done = new Promise<string | null>((r) => (settle = r));
  const note = (id: number, failure: string | null): void => {
    if (wanted === null) seen.set(id, failure);
    else if (id === wanted) settle(failure);
  };
  const un = await onJobEvents({
    onDone: (e) => note(e.id, null),
    onFailed: (e) => note(e.id, `${e.message} | ${e.logTail.slice(-3).join(" / ")}`),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    wanted = await startExport(spec);
    const failure = seen.has(wanted)
      ? seen.get(wanted)!
      : await Promise.race([
          done,
          new Promise<string>((r) => {
            timer = setTimeout(() => r(`timed out after ${capMs} ms`), capMs);
          }),
        ]);
    if (failure !== null) throw new Error(`making the source video failed: ${failure}`);
  } finally {
    clearTimeout(timer);
    un();
  }
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;

  await test("export-replace-original", async () => {
    const t0 = performance.now();
    let source = "";
    let tempPath = "";
    try {
      const tmp = (await ipc.tempProjectsDir()).replace(/[\\/]+$/, "");
      const dir = tmp.slice(0, Math.max(tmp.lastIndexOf("\\"), tmp.lastIndexOf("/")));
      assert(/taroting-autotest/i.test(dir), `the scratch folder ${dir} is not inside the autotest root — refusing to write there`);
      source = `${dir}\\Replace me.mp4`;
      await removeTestFile(source).catch(() => {});

      // The source: 3 s of a fixture with sound, small, made by an ordinary
      // export (so the original is a file of the run's own, never a fixture).
      const fixture = await ipc.probeMedia(`${fixturesDir}\\counter_audio_h264.mp4`).catch((e: unknown) => {
        throw new Error(`probing the fixture failed: ${errorDetail(e).message}`);
      });
      const made = importMediaAsClip(createProject("Replace source"), fixture);
      const three = trimClip(made.project, made.clipId, "out", 3);
      await exportOnce(
        {
          media: three.media,
          timeline: three.timeline,
          preset: {
            format: "mp4",
            vcodec: "h264",
            resolution: { w: 320, h: 180 },
            fps: "original",
            videoBitrate: "auto",
            audioBitrate: "auto",
            useHardware: false,
          },
          outPath: source,
        },
        15_000,
      );
      const before = await ipc.probeMedia(source);
      assert(Math.abs(before.duration - 3) < 0.4, `the source is ${before.duration.toFixed(2)} s long, not about 3 s`);

      // Opened the way the viewer opens a video as a project.
      const prev = editorDev();
      tempPath = await openMediaAsProject(source);
      navigate({ view: "editor", projectPath: tempPath, temp: true, returnTo: source });
      const dev = await until(
        () => {
          const d = editorDev();
          return d && d !== prev && $(".editor") && $("#ed-export") ? d : null;
        },
        10_000,
        () => `the video editor on the temporary project (${onScreen()})`,
      );
      const session = dev.session;
      assert(session.temp.get() && (await isTempProjectPath(session.path)), `the project is not temporary: ${session.path}`);
      const clip = session.project.timeline.tracks.flatMap((t) => t.clips)[0];
      if (clip === undefined) throw new Error("the temporary project has no clip");
      // Trimmed to 1.2 s: far from the source's 3 s, so a replace that kept the
      // old file (or a probe of the wrong one) cannot pass.
      session.replace(trimClip(session.project, clip.id, "out", 1.2));

      $<HTMLButtonElement>("#ed-export")!.click();
      const pick = await until(
        () => $<HTMLButtonElement>('.export-modal #ex-save [data-save="replace"]'),
        3_000,
        () => `the "Replace the original" choice in the export dialog (${onScreen()})`,
      );
      const blocked = pressable(pick);
      assert(blocked === null, `"Replace the original" cannot be pressed: ${blocked}`);
      assert(text('.export-modal [data-save="new"]') === "Save as a new video", "the other option is not \"Save as a new video\"");
      pick.click();
      assert(text(".export-modal #ex-run") === "Replace original", `the button reads "${text(".export-modal #ex-run")}"`);
      assert(text(".export-modal #ex-outpath") === source, `the destination is "${text(".export-modal #ex-outpath")}", not the original`);
      assert(text(".export-modal #ex-replace-note") === "The original goes to the Recycle Bin.", "the Recycle Bin line is missing");
      $<HTMLButtonElement>(".export-modal #ex-run")!.click();
      const end = await until(
        () =>
          $(".export-modal #ex-replaced")
            ? "replaced"
            : $(".export-modal #ex-not-replaced")
              ? "not replaced"
              : $(".export-modal .export-result__icon--bad")
                ? "error"
                : $(".export-modal #ex-warn-slot .export-warn")
                  ? "warning"
                  : null,
        12_000,
        () => `the replace to finish (${onScreen()})`,
      );
      assert(
        end === "replaced",
        `the replace ended "${end}": ${text(".export-modal .export-result").slice(0, 200)}`,
      );
      assert(
        text(".export-modal #ex-replaced") === `Replaced ${baseName(source)}. The original is in the Recycle Bin.`,
        `the finished view says "${text(".export-modal #ex-replaced")}"`,
      );

      const show = $<HTMLButtonElement>(".export-modal #ex-show")!;
      const showBlocked = pressable(show);
      assert(showBlocked === null, `"Show video" cannot be pressed: ${showBlocked}`);
      show.click();
      await until(
        () => $("#vw") && !$(".editor") && viewerDev() && norm(viewerDev()!.path()) === norm(source),
        5_000,
        () => `the viewer on ${baseName(source)} (${onScreen()}; viewer on ${viewerDev()?.path() ?? "nothing"})`,
      );
      assert(!$(".modal-backdrop"), `leaving asked "${text(".modal-backdrop .modal__header")}"`);
      assert(currentSession.get() === null, "a session is still current on the viewer");

      const after = await ipc.probeMedia(source);
      assert(
        Math.abs(after.duration - 1.2) < 0.3 && Math.abs(after.duration - before.duration) > 1,
        `the file at the original's path is ${after.duration.toFixed(2)} s long (the source was ${before.duration.toFixed(2)} s, the cut 1.2 s)`,
      );
      assert(!(await ipc.pathExists(`${source}.part`)), "the replace left a .part file");
      const gone = performance.now();
      while (await ipc.pathExists(tempPath)) {
        if (performance.now() - gone > 2_000) throw new Error(`the temporary project is still on disk: ${tempPath}`);
        await sleep(30);
      }
      return `a 3 s video opened as a temporary project, cut to 1.2 s, replaced through the dialog: the file probes at ${after.duration.toFixed(2)} s, no .part, the viewer shows it, the temporary project is gone — ${ms(t0)}`;
    } finally {
      try {
        for (const b of Array.from(document.querySelectorAll<HTMLElement>(".modal-backdrop"))) {
          const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close-btn]');
          if (out) out.click();
          else b.remove();
        }
        const s = currentSession.get();
        if (s && s.temp.get()) await discardTempSession(s);
        navigate({ view: "home" });
        await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => `Home (${onScreen()})`);
      } catch (e) {
        console.error("replace autotest: cleanup did not finish", e);
      }
      if (tempPath) await ipc.deleteProject(tempPath).catch(() => {});
      if (source) {
        const stem = source.slice(0, -".mp4".length);
        for (const p of [source, `${source}.part`, `${stem} (new).mp4`]) await removeTestFile(p).catch(() => {});
      }
    }
  });
}
