// Dev-only in-app E2E harness. Launched when the app starts with
// TAROTING_AUTOTEST=1: builds a project from the synthetic fixtures, opens
// the editor, and asserts real behavior (frame-accurate seeking, stepping,
// split/undo, playback advancement) against the actual video elements.
// Results are written to %TEMP%\taroting-autotest-report.json.

import { invoke } from "@tauri-apps/api/core";
import { appVersion, codecHints, ipc, onOpenPath, type PlaybackClass, type RepairNote } from "../core/ipc";
import { navigate } from "../core/nav";
import {
  addGeneratedMedia,
  addMarkerAt,
  createProject,
  importMediaAsClip,
  setKeyframe,
  setPositionKeyframes,
  splitClip,
} from "../core/project";
import type { ProjectSession } from "../core/session";
import { frameCenter } from "../core/time";
import type { MediaInfo, MediaRef } from "../core/types";
import { measureText, openGeneratorDialog } from "../editor/media/generators";
import type { AudioGraph } from "../editor/playback/audio-graph";
import type { MediaManager } from "../editor/media/media";
import type { PlaybackEngine } from "../editor/playback/engine";
import {
  holdJobDone,
  holdsFullRepair,
  isFullCopy,
  isHeaderFreeCopy,
  isQuickCopy,
  lastName,
  recordPlans,
  repairFamily,
  type JobDoneHold,
  type PlanCall,
} from "./repair-hold";

export interface DevHook {
  engine: PlaybackEngine;
  session: ProjectSession;
  media: MediaManager;
  audioGraph: AudioGraph;
  activeVideo(): HTMLVideoElement | null;
}

interface TestResult {
  name: string;
  pass: boolean;
  detail: string;
}

function assert(cond: boolean, detail: string): void {
  if (!cond) throw new Error(detail);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(get: () => T | null | undefined | false, timeoutMs: number, what: string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await sleep(100);
  }
}

/** mediaTime of the next presented frame on the active video element. */
function presentedMediaTime(el: HTMLVideoElement): Promise<number> {
  return new Promise((resolve) => {
    let done = false;
    const fallback = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(el.currentTime);
      }
    }, 400);
    el.requestVideoFrameCallback((_now, meta) => {
      if (!done) {
        done = true;
        clearTimeout(fallback);
        resolve(meta.mediaTime);
      }
    });
  });
}

/**
 * Start an export and wait for ITS outcome. The listener is attached BEFORE
 * the job starts — a fast failure (or success) can land before startExport's
 * answer — and events are buffered until the id is known, then filtered by
 * it, so another job's done/failed (a waveform, a proxy) is never mistaken
 * for this one. The listener is always released, whatever happens.
 */
async function runExportJob(
  spec: import("../editor/export/export-ipc").ExportSpec,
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
    onFailed: (e) =>
      note(e.id, { ok: false, detail: `${e.message} | ${e.logTail.slice(-3).join(" / ")}` }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const id = await startExport(spec);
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

export async function runAutotest(fixturesDir: string): Promise<void> {
  const results: TestResult[] = [];
  const startedAt = new Date().toISOString();
  const errors: string[] = [];
  window.addEventListener("error", (e) => {
    // benign: layout settled on the next frame; not a defect
    if (e.message.includes("ResizeObserver loop")) return;
    errors.push(`error: ${e.message} @ ${e.filename}:${e.lineno}`);
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason as { stack?: string } | undefined;
    errors.push(`unhandledrejection: ${r?.stack ?? String(e.reason)}`);
  });

  // Set once by the hard timeout (RUN_CAP_S) and never cleared. From then on the
  // report says done (the run is over as far as anyone polling it is
  // concerned) and failed, whatever a block still running writes afterwards:
  // a late `write(false)` used to flip `done` back to false, and a late result
  // overwrote the "overall" entry the timeout had just pushed.
  let timedOut = false;

  const write = async (done: boolean): Promise<void> => {
    const pass =
      !timedOut && done && results.length > 0 && results.every((r) => r.pass) && errors.length === 0;
    const report = {
      pass,
      done: done || timedOut,
      startedAt,
      updatedAt: new Date().toISOString(),
      results,
      errors,
    };
    try {
      await ipc.debugWriteReport(JSON.stringify(report, null, 2));
    } catch {
      console.error("autotest: could not write report", report);
    }
  };
  const finish = (): Promise<void> => write(true);

  // OS file-opens forwarded INTO this run. The autotest window holds the same
  // single-instance lock as an installed Taroting, so an "Open with Taroting"
  // (or another session's launch) made while a run is going is routed here and
  // replaces whatever screen a block is driving — the suspected cause of the
  // 2026-10-07 run that lost its editor mid-block, unprovable then because
  // nothing recorded it. Every such open now lands in `errors` with the block
  // it hit. The harness's own opens arrive as the same "open-path" event, so
  // each ipc.debugPushOpenPath call is stamped and matched to the next event
  // within OPEN_MATCH_MS (a push of a missing file emits nothing; its stamp
  // just expires). The listener never drains the queue: the app's own handler
  // still routes the path, exactly as it would for the owner.
  const OPEN_MATCH_MS = 3_000;
  let runningBlock = "setup";
  const harnessPushes: number[] = [];
  // The original is kept on the function itself: a run that never reached its
  // end (hung past the cap, or re-run on HMR) leaves its wrapper installed, and
  // wrapping that would stamp every push twice — a spare stamp that could
  // swallow a real forwarded open.
  type Push = typeof ipc.debugPushOpenPath & { real?: typeof ipc.debugPushOpenPath };
  const realPushOpenPath = (ipc.debugPushOpenPath as Push).real ?? ipc.debugPushOpenPath;
  ipc.debugPushOpenPath = Object.assign((path: string): Promise<void> => {
    harnessPushes.push(performance.now()); // before the call: the event can beat its reply
    return realPushOpenPath(path);
  }, { real: realPushOpenPath });
  const unlistenOpenPath = await onOpenPath(() => {
    const now = performance.now();
    while (harnessPushes.length > 0 && now - harnessPushes[0]! > OPEN_MATCH_MS) harnessPushes.shift();
    if (harnessPushes.length > 0) {
      harnessPushes.shift();
      return;
    }
    errors.push(
      `autotest: an OS file-open was forwarded into the autotest window during ${runningBlock} (a second launch or "Open with Taroting" while the run was going — results after it may not be this build's)`,
    );
    void write(false);
  }).catch(() => (): void => {});

  // The main video editor's mount guard. Set by runAutotest's body once the
  // editor is up (mainEditorPhase / mainEditor) and cleared before the first
  // block that navigates away on purpose. While it is on, test() checks before
  // and after every block that THIS run's editor is still the one on screen:
  // a lost mount is pinned on the block that lost it, then re-established (or,
  // failing that, every block after it is skipped with the reason) — one
  // failure stays one failure instead of a dozen "no .preview__canvas".
  let mainEditorPhase = false;
  let mainEditor: {
    up(): boolean;
    remount(): Promise<void>;
    stopOrphan(): void;
  } | null = null;
  // The block during which the editor was last seen mounted, for the reason.
  let lastMountedBlock = "the initial mount";
  // Set once a re-mount has failed: nothing can bring the editor back, so
  // every later main-editor block is skipped instead of failing one by one.
  let editorLostFor: string | null = null;
  const appShows = (): string => {
    const el = document.getElementById("app")?.firstElementChild as HTMLElement | null | undefined;
    return el ? `${el.tagName.toLowerCase()}.${el.className || "(no class)"}` : "an empty #app";
  };

  const test = async (name: string, fn: () => Promise<string> | string): Promise<void> => {
    // Past the cap nothing new starts: the report is already final, and a
    // block started now would only race the teardown of the one that hung.
    if (timedOut) {
      results.push({ name, pass: false, detail: "skipped: the run had already timed out" });
      return;
    }
    const guarded = mainEditorPhase && mainEditor !== null;
    if (guarded && editorLostFor !== null) {
      results.push({ name, pass: false, detail: `skipped: editor not mounted after ${editorLostFor}` });
      await write(false);
      return;
    }
    // This block's OWN slot. `results[results.length - 1]` landed on whatever
    // was pushed last — after the hard timeout, its "overall" entry.
    const idx = results.push({ name, pass: false, detail: "…running" }) - 1;
    runningBlock = name;
    await write(false);
    // Every block starts with no toasts on screen: one an earlier block raised
    // on purpose ("Still editing…", an export refusal) lives for seconds and
    // would sit over whatever this block hit-tests next.
    for (const t of Array.from(document.querySelectorAll(".toast"))) t.remove();
    if (guarded && !mainEditor!.up()) {
      // Lost between blocks (nothing of ours runs there, so: something outside
      // the harness). Re-mount before this block rather than fail it for it.
      const lost = `editor not mounted after ${lastMountedBlock} (#app shows ${appShows()})`;
      errors.push(`autotest: ${lost} — re-mounting before ${name}`);
      mainEditor!.stopOrphan();
      try {
        await mainEditor!.remount();
      } catch (e) {
        editorLostFor = lastMountedBlock;
        results[idx] = { name, pass: false, detail: `skipped: ${lost}; re-mount failed: ${String(e)}` };
        await write(false);
        return;
      }
    }
    try {
      const detail = await fn();
      results[idx] = { name, pass: true, detail };
    } catch (e) {
      // An assert() (a plain Error) says everything; an unexpected throw (a
      // TypeError from a null deref) says nothing about WHERE without its frames.
      const where =
        e instanceof Error && e.name !== "Error" && e.stack
          ? ` @ ${e.stack.split(/\r?\n/).slice(1, 4).map((l) => l.trim()).join(" < ")}`
          : "";
      results[idx] = { name, pass: false, detail: String(e) + where };
    }
    if (guarded) {
      if (mainEditor!.up()) {
        lastMountedBlock = name;
      } else if (!timedOut) {
        // No main-editor block navigates on purpose, so whatever this block
        // reports, it ends without the editor every later block drives. Say so
        // on THIS block (a pass becomes a fail: it leaked state), stop the
        // orphaned engine — a disposed engine that a later play() restarts
        // keeps an rAF loop running with no screen, the likely source of the
        // hundreds of frames image-pen-undo-redo's window-wide rAF count saw
        // in the cascaded 2026-10-07 run — and bring
        // the editor back for the next block.
        const prior = results[idx]!;
        const lost = `left the editor unmounted (#app shows ${appShows()})`;
        results[idx] = { name, pass: false, detail: prior.pass ? `${lost}; the block itself reported: ${prior.detail}` : `${prior.detail} — and ${lost}` };
        await write(false);
        mainEditor!.stopOrphan();
        try {
          await mainEditor!.remount();
        } catch (e) {
          editorLostFor = name;
          errors.push(`autotest: re-mounting the editor after ${name} failed: ${String(e)}`);
        }
      }
    }
    runningBlock = `the gap after ${name}`;
    await write(false);
  };

  // The whole run's cap. It was 120 s while the suite took about 95 s; with
  // the 0.9.7 sets a run on a busy machine came within seconds of it, and a
  // cap that a healthy run can reach reports a hang that is not one.
  const RUN_CAP_S = 180;
  const hardTimeout = setTimeout(() => {
    timedOut = true;
    const running = results.filter((r) => r.detail === "…running").map((r) => r.name);
    results.push({
      name: "overall",
      pass: false,
      detail: `timed out after ${RUN_CAP_S}s${running.length ? ` (still running: ${running.join(", ")})` : ""}`,
    });
    void finish();
  }, RUN_CAP_S * 1000);

  try {
    await write(false); // mark the run as started
    /* ---- build a project from fixtures ---- */
    const projectPath = await ipc.newProjectPath("Autotest");
    let project = createProject("Autotest");
    const counter = await ipc.probeMedia(`${fixturesDir}\\counter_h264.mp4`);
    project = importMediaAsClip(project, counter).project;
    const tone = await ipc.probeMedia(`${fixturesDir}\\tone.mp3`);
    project = importMediaAsClip(project, tone).project;
    await ipc.saveProject(projectPath, project);

    /* ---- mount the editor + wait for media readiness ---- */
    // `let`, not const: every block below closes over these BINDINGS, so when
    // the guard in test() has to re-mount the editor, rebinding them here hands
    // the fresh engine/session to every later block at once.
    let dev!: DevHook;
    let engine!: DevHook["engine"];
    let session!: DevHook["session"];
    let media!: DevHook["media"];
    const hookNow = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
    const mountMainEditor = async (hookMs: number, mediaMs: number): Promise<void> => {
      // A fresh hook is mountEditor's completion signal; the previous one stays
      // on window after its editor is gone, so presence alone proves nothing.
      const prev = hookNow();
      navigate({ view: "editor", projectPath });
      dev = await waitFor(() => { const h = hookNow(); return h && h !== prev ? h : null; }, hookMs, "editor dev hook");
      ({ engine, session, media } = dev);
      await waitFor(
        () => {
          const st = media.status.get();
          const states = Object.values(st);
          return states.length >= 2 && states.every((s) => s.state === "ready");
        },
        mediaMs,
        "all media ready",
      );
    };
    await mountMainEditor(15_000, 30_000);
    mainEditor = {
      // THIS run's editor, not just an editor: the hook identity catches a
      // different one (a temp project from a forwarded open) mounted over it.
      up: () =>
        hookNow() === dev &&
        document.querySelector(".editor:not(.imged)") !== null &&
        document.querySelector(".preview__canvas") !== null,
      // Tighter than the first mount: the media are warm in the cache by now,
      // and the whole run shares one time budget.
      remount: async () => {
        await mountMainEditor(10_000, 15_000);
        // The first mount's graph was running by the blocks after it (the
        // embedded-audio block starts it); a fresh one is not. Pull it now, as
        // that block does: under autotest master reaches no speakers, and an
        // unpulled graph stalls the clocks the playback blocks measure.
        await dev.audioGraph.devEnsureRunning();
        dev.audioGraph.devMasterAnalyser();
        assert(mainEditor!.up(), `re-mounted, but the editor is still not on screen (#app shows ${appShows()})`);
      },
      stopOrphan: () => {
        try { engine.pause(); } catch { /* already torn down */ }
      },
    };
    // Every block from here to settings-version-visible drives THIS editor. A
    // block that loses it (a navigation, an OS file-open forwarded into the
    // autotest window by the single-instance plugin, #app cleared) used to
    // leave every later block poking a disposed engine and absent DOM: one
    // failure became a dozen. test() now checks the mount around each of them.
    mainEditorPhase = true;

    const fps = engine.fps();
    const frameAt = (mediaTime: number): number =>
      Math.floor((mediaTime * fps.num) / fps.den + 1e-9);

    await test("project-duration", () => {
      const d = engine.duration();
      assert(Math.abs(d - 60) < 0.6, `expected ≈60s, got ${d}`);
      return `${d.toFixed(3)}s`;
    });

    await test("seek-frame-accuracy", async () => {
      engine.seek(frameCenter(100, fps));
      await sleep(150);
      const el = dev.activeVideo();
      assert(el !== null, "no active video element");
      const mt = await presentedMediaTime(el!);
      const frame = frameAt(mt);
      assert(frame === 100, `expected frame 100, presented ${frame} (mediaTime=${mt.toFixed(5)})`);
      return `frame 100 @ mediaTime ${mt.toFixed(5)}`;
    });

    await test("frame-stepping", async () => {
      engine.stepFrames(1);
      await sleep(120);
      let mt = await presentedMediaTime(dev.activeVideo()!);
      const f1 = frameAt(mt);
      assert(f1 === 101, `step +1: expected 101, got ${f1}`);
      engine.stepFrames(-2);
      await sleep(120);
      mt = await presentedMediaTime(dev.activeVideo()!);
      const f2 = frameAt(mt);
      assert(f2 === 99, `step -2: expected 99, got ${f2}`);
      return "100 → 101 → 99 exact";
    });

    await test("split-undo-redo", () => {
      const clips = (): number => session.project.timeline.tracks[0]!.clips.length;
      const first = session.project.timeline.tracks[0]!.clips[0]!;
      const before = clips();
      session.commit((p) => splitClip(p, first.id, 30).project);
      assert(clips() === before + 1, `split: ${clips()} clips, expected ${before + 1}`);
      session.undo();
      assert(clips() === before, `undo: ${clips()} clips, expected ${before}`);
      session.redo();
      assert(clips() === before + 1, `redo: ${clips()} clips`);
      session.undo(); // leave the timeline as it was
      engine.refresh();
      return "split → undo → redo consistent";
    });

    await test("playback-advances", async () => {
      engine.seek(5);
      await sleep(200);
      const t0 = engine.time;
      engine.play();
      await sleep(2000);
      const t1 = engine.time;
      engine.pause();
      assert(!engine.playing, "engine should be paused");
      const advanced = t1 - t0;
      assert(advanced > 1.4 && advanced < 2.8, `advanced ${advanced.toFixed(3)}s in 2s wall`);
      return `advanced ${advanced.toFixed(3)}s in 2.0s wall clock`;
    });

    await test("pause-always-wins", async () => {
      // Exercises the real transport wiring: the #tr-play button click handler
      // AND the window "playPause" shortcut (Space) both call engine.toggle().
      // The button reflects engine state via the tick listener (pause/play icon).
      const playBtn = document.querySelector<HTMLButtonElement>("#tr-play");
      assert(playBtn !== null, "no #tr-play transport button");
      const showsPause = (): boolean => playBtn!.innerHTML.includes("M7 4h3v16"); // pause glyph
      const showsPlay = (): boolean => playBtn!.innerHTML.includes("m6 4 14 8"); // play glyph
      // window-level Space, the shortcut path (bubbles to ShortcutManager).
      const pressSpace = (): void => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
        );
      };

      engine.seek(5);
      await sleep(120);
      if (engine.playing) engine.pause();
      assert(!engine.playing && showsPlay(), "precondition: paused + play glyph");

      // 1) Space toggles play; button flips to the pause glyph immediately.
      pressSpace();
      await sleep(60);
      assert(engine.playing, "Space did not start playback");
      assert(showsPause(), "button did not flip to pause glyph after play");

      // 2) The core symptom: after clicking the play button to pause, the button
      // holds focus. A focused <button> makes Space a native activation (click)
      // AS WELL AS the window shortcut — two toggles for one press → the pause
      // is undone. Clicking must blur the button so the next Space is a single
      // toggle. Reproduce exactly: click to pause, then press Space once.
      playBtn!.focus();
      playBtn!.click(); // pause via the transport button
      await sleep(60);
      assert(!engine.playing, "transport-button click did not pause");
      assert(showsPlay(), "button did not flip to play glyph after pause");
      assert(document.activeElement !== playBtn, "play button must blur after click");

      // now a single Space must produce exactly ONE toggle (→ playing), not two.
      const wasPlaying = engine.playing;
      pressSpace();
      await sleep(60);
      assert(engine.playing !== wasPlaying, "single Space did not produce exactly one toggle");
      assert(engine.playing, "expected exactly one toggle → playing");
      assert(showsPause(), "button glyph out of sync with engine after Space");

      // 3) Rapid Space toggling ends deterministically and pause always wins:
      // an even number of presses returns to the start state; the button matches.
      const startPlaying = engine.playing;
      for (let i = 0; i < 6; i++) { pressSpace(); await sleep(20); }
      assert(engine.playing === startPlaying, "6 rapid Space presses not idempotent");
      // explicit pause must stop, and the button must show the play glyph.
      engine.pause();
      await sleep(30);
      assert(!engine.playing, "final pause did not stop playback");
      assert(showsPlay(), "button glyph shows pause after engine paused");
      // and no video element is left playing behind a paused engine.
      const stuck = dev.activeVideo();
      assert(stuck === null || stuck.paused, "a video element kept playing after pause");

      // 4) The reported symptom: spamming physical mouse clicks on the play
      // button sometimes leaves playback RUNNING even though the last click was
      // a pause. Root cause modeled faithfully: the browser synthesizes a
      // `click` from the mouse-DOWN target; while playing, the tick listener
      // used to rewrite the button's innerHTML ~60×/s, destroying the <svg> the
      // press landed on before mouse-up, so the click was dropped. We reproduce
      // by driving native down/up/click sequences through the DOM (NOT the
      // synthetic .click() helper, which cannot miss) and letting real RAF ticks
      // run between down and up. A robust build swaps the glyph only on an actual
      // flip and marks the icon pointer-events:none, so the button is always the
      // event target and no click is ever eaten.
      const scheduler2 = (dev as unknown as { scheduler: import("../editor/playback/scheduler").Scheduler }).scheduler;
      const allVideosPaused = (): boolean => scheduler2.videoElements().every((v) => v.paused);
      // Dispatch one native activation the way a stationary mouse does: press on
      // whatever node is currently under the button (svg/path or the button
      // itself), let the frame advance, then release + click routed through the
      // DOWN target with bubbling — exactly how the platform pairs a click.
      const nativeActivate = async (settleMs: number): Promise<void> => {
        const downTarget: Element = playBtn!.querySelector("svg *") ?? playBtn!.querySelector("svg") ?? playBtn!;
        const opts = { bubbles: true, cancelable: true, view: window } as MouseEventInit;
        downTarget.dispatchEvent(new PointerEvent("pointerdown", opts));
        downTarget.dispatchEvent(new MouseEvent("mousedown", opts));
        await sleep(settleMs); // a real RAF tick (or several) lands here mid-press
        const upTarget: Element = downTarget.isConnected ? downTarget : playBtn!;
        upTarget.dispatchEvent(new PointerEvent("pointerup", opts));
        upTarget.dispatchEvent(new MouseEvent("mouseup", opts));
        // The platform fires `click` from the mouse-DOWN target. If that node was
        // detached mid-press it is no longer in the tree, so a bubbling click
        // never reaches the button handler — reproducing the eaten click.
        downTarget.dispatchEvent(new MouseEvent("click", opts));
      };

      // Storm: several rounds of alternating activations at varied 60–140ms
      // spacing, always ending on an ODD count so the final intent is PAUSE.
      // Start each round from a known playing state and assert the button icon
      // stays consistent with the engine mid-storm (icon-vs-engine coherence).
      const spacings = [60, 75, 90, 110, 140, 70, 100, 130, 65, 120, 85, 115];
      let storms = 0;
      for (let round = 0; round < 12; round++) {
        // begin the round PLAYING so an odd click count ends on pause
        if (!engine.playing) { engine.play(); await sleep(40); }
        assert(engine.playing && showsPause(), `round ${round}: expected playing+pause-glyph at start`);
        const clicks = 2 * (round % 3) + 1; // 1,3,5,1,3,5,... always odd → ends paused
        for (let c = 0; c < clicks; c++) {
          const gap = spacings[(round * 5 + c) % spacings.length]!;
          await nativeActivate(gap);
          storms++;
          // mid-storm coherence: the glyph must match the engine after settle.
          await sleep(20);
          const coherent = engine.playing ? showsPause() : showsPlay();
          assert(coherent, `round ${round} click ${c}: icon out of sync (playing=${engine.playing})`);
        }
        // odd clicks from a playing start ⇒ the engine MUST now be paused.
        await sleep(300); // settle: let any in-flight play() promise resolve
        assert(!engine.playing, `round ${round}: ${clicks} clicks ending on pause left engine PLAYING`);
        assert(showsPlay(), `round ${round}: engine paused but button shows pause glyph`);
        assert(allVideosPaused(), `round ${round}: a <video> kept playing after the pause click`);
      }

      // 5) The mirror image of "pause always wins": PLAY must always survive a
      // benign re-activation. Seeking during playback re-runs scheduler.activate,
      // which re-arms the SAME active clip and issues a fresh el.play() while an
      // earlier play() promise is still pending. Under the old generation-token
      // guard the earlier promise resolved, saw a bumped token, and paused the
      // master mid-playback — freezing the playhead while the transport still
      // read "playing". Seek repeatedly DURING playback, then assert the engine
      // is still playing, the active <video> is NOT paused, and time advances.
      engine.seek(4);
      await sleep(60);
      if (!engine.playing) { engine.play(); await sleep(40); }
      assert(engine.playing, "precondition: playing before seek storm");
      // several seeks within the SAME clip at ~50ms spacing (each re-activates)
      for (let i = 0; i < 6; i++) {
        engine.seek(4 + i * 0.15); // stays inside the base counter clip
        await sleep(50);
      }
      await sleep(400); // settle: let every in-flight play() promise resolve
      assert(engine.playing, "seek-during-play stopped the transport (engine.playing false)");
      const liveVid = dev.activeVideo();
      assert(liveVid !== null, "no active video after seek storm");
      assert(!liveVid!.paused, "active <video> was paused by a stale play() guard mid-playback");
      const seekT0 = engine.time;
      await sleep(500);
      const seekT1 = engine.time;
      assert(
        seekT1 > seekT0 + 0.2,
        `playhead frozen after seek storm: advanced only ${(seekT1 - seekT0).toFixed(3)}s in 0.5s`,
      );
      engine.pause();
      await sleep(30);
      assert(!engine.playing && allVideosPaused(), "cleanup pause after seek storm did not settle");

      return `button-click blurs; single Space = one toggle; ${storms} storm-clicks, pause always wins; seek-during-play keeps playing (+${(seekT1 - seekT0).toFixed(2)}s)`;
    });

    await test("theater-mode", async () => {
      // Fullscreen playback ("theater") mode. requestFullscreen() rejects without
      // a user gesture in this harness, so the in-window theater must engage on
      // its own; every assertion below works purely off the in-window layer.
      const preview = document.querySelector<HTMLElement>(".editor__preview");
      assert(preview !== null, "no .editor__preview container");
      const fsBtn = document.querySelector<HTMLButtonElement>("#tr-fullscreen");
      assert(fsBtn !== null, "no #tr-fullscreen transport button");
      const transport = document.querySelector<HTMLElement>(".transport");
      assert(transport !== null, "no .transport bar");

      // clean, paused precondition well inside the timeline
      if (engine.playing) engine.pause();
      engine.seek(20);
      await sleep(80);

      // Establish a real selection BEFORE entering so we can prove it survives
      // the round-trip: click the clip under the playhead via the overlay (its
      // pointerdown hit-tests + selects), then confirm the selection box paints.
      const stageOverlay = document.querySelector<HTMLElement>(".stage-overlay")!;
      const selbox = stageOverlay.querySelector<HTMLElement>(".stage-overlay__selbox")!;
      const stageCanvas = stageOverlay.parentElement as HTMLElement; // .preview__canvas
      /** How long the re-entered theater took to auto-hide (section 7), reported
       *  in the detail line so a regression toward "never" is visible. */
      let hidMs = 0;

      // Teardown runs in a finally so a mid-test assertion failure can NEVER leak
      // theater state (fixed inset-0, overlay display:none, a live selection) into
      // the tests that follow (e.g. crop-mode-cycle needs the overlay interactive).
      try {
      {
        const cbox = stageCanvas.getBoundingClientRect();
        const ccx = cbox.left + cbox.width / 2;
        const ccy = cbox.top + cbox.height / 2;
        stageOverlay.dispatchEvent(new PointerEvent("pointerdown", { button: 0, clientX: ccx, clientY: ccy, bubbles: true }));
        stageOverlay.dispatchEvent(new PointerEvent("pointerup", { button: 0, clientX: ccx, clientY: ccy, bubbles: true }));
        await sleep(60);
      }
      assert(getComputedStyle(selbox).display !== "none", "precondition: selection box should be visible before theater");

      // 1) enter via the REAL button click; container gets .theater + bar visible
      fsBtn!.click();
      await sleep(60);
      assert(preview!.classList.contains("theater"), "container missing .theater class after enter");
      const bar = preview!.querySelector<HTMLElement>(".theater-bar");
      assert(bar !== null, "no .theater-bar mounted");
      assert(getComputedStyle(bar!).display !== "none", "theater bar not visible when active");

      // 1a) OVERLAY GONE: the whole manipulation overlay is display:none while
      // active (view-only), so no selection box / handles / guides paint over the
      // video. (Merely pointer-events:none would still leave the chrome painted.)
      // The selbox keeps its own inline display:block (its render state is frozen,
      // not cleared — proving selection survives), so we assert it is not RENDERED:
      // a node inside a display:none subtree has no layout box (offsetParent null,
      // zero client rects). That is the correct "not visible" semantic.
      assert(getComputedStyle(stageOverlay).display === "none", "stage-overlay must be display:none in theater (view-only)");
      assert(
        selbox.offsetParent === null && selbox.getClientRects().length === 0,
        "selection box must not be rendered in theater (overlay is display:none)",
      );

      // 1b) SHARP: the stage/canvas has no rounded corners in theater (plain
      // player, clean letterbox), regardless of the windowed --radius-s.
      assert(
        getComputedStyle(stageCanvas).borderRadius === "0px",
        `canvas border-radius must be 0px in theater, got ${getComputedStyle(stageCanvas).borderRadius}`,
      );

      // 1c) PAINT/HIT ORDER: the control bar (and its play button) must be the
      // topmost thing at their own center — elementFromPoint there returns the bar
      // / button or a descendant, NEVER a video / canvas / overlay behind it. This
      // is the exact failure the user saw (bar painted under the z-indexed video).
      const withinBar = (el: Element | null): boolean => !!el && (el === bar || bar!.contains(el));
      {
        const bb = bar!.getBoundingClientRect();
        const hitBar = document.elementFromPoint(bb.left + bb.width / 2, bb.top + bb.height / 2);
        assert(
          withinBar(hitBar),
          `bar center is occluded: elementFromPoint=${(hitBar as HTMLElement | null)?.className ?? "null"} (bar not on top)`,
        );
        const playBtn = bar!.querySelector<HTMLButtonElement>('[data-act="playpause"]')!;
        const pb = playBtn.getBoundingClientRect();
        const hitPlay = document.elementFromPoint(pb.left + pb.width / 2, pb.top + pb.height / 2);
        assert(
          withinBar(hitPlay),
          `play button is occluded: elementFromPoint=${(hitPlay as HTMLElement | null)?.className ?? "null"}`,
        );
      }

      // 1d) REFIT: after the container jumped to fixed inset-0, the stage refit so
      // the canvas letterboxes the new box — its rendered size matches an aspect
      // fit of the project dims into the container (within a couple px). Proves the
      // fit() path ran on the transition (no stale windowed size / transient tiny).
      {
        await sleep(80); // let the refit rAFs run
        const cont = preview!.getBoundingClientRect();
        const cvs = stageCanvas.getBoundingClientRect();
        const dims = session.project.timeline;
        const k = Math.min(cont.width / dims.width, cont.height / dims.height);
        const expW = dims.width * k;
        const expH = dims.height * k;
        assert(
          Math.abs(cvs.width - expW) < 3 && Math.abs(cvs.height - expH) < 3,
          `canvas did not refit to the fullscreen box: got ${cvs.width.toFixed(1)}x${cvs.height.toFixed(1)}, expected ~${expW.toFixed(1)}x${expH.toFixed(1)}`,
        );
      }

      // 2) ±5s buttons move engine.time by ~±5 (respect clamping)
      const back5 = bar!.querySelector<HTMLButtonElement>('[data-act="back5"]')!;
      const fwd5 = bar!.querySelector<HTMLButtonElement>('[data-act="fwd5"]')!;
      engine.seek(20);
      await sleep(60);
      const tb0 = engine.time;
      back5.click();
      await sleep(60);
      assert(Math.abs(engine.time - (tb0 - 5)) < 0.3, `back5: ${engine.time.toFixed(2)} vs ${(tb0 - 5).toFixed(2)}`);
      const tf0 = engine.time;
      fwd5.click();
      await sleep(60);
      assert(Math.abs(engine.time - (tf0 + 5)) < 0.3, `fwd5: ${engine.time.toFixed(2)} vs ${(tf0 + 5).toFixed(2)}`);
      // clamp at 0: seek near start, back5 must not go negative
      engine.seek(2);
      await sleep(40);
      back5.click();
      await sleep(60);
      assert(engine.time >= -1e-6 && engine.time < 1e-3, `back5 clamp at 0: got ${engine.time.toFixed(3)}`);

      // 3) the seek bar reflects position after a seek (fill width + aria)
      const seek = bar!.querySelector<HTMLElement>('[data-el="seek"]')!;
      const fill = bar!.querySelector<HTMLElement>('[data-el="fill"]')!;
      const dur = engine.duration();
      engine.seek(dur / 2);
      await sleep(80); // let a tick paint the bar
      const aria = Number(seek.getAttribute("aria-valuenow"));
      assert(Math.abs(aria - 50) < 2, `seek aria-valuenow ${aria} not ~50 at mid`);
      const fillPct = parseFloat(fill.style.width);
      assert(Math.abs(fillPct - 50) < 2, `seek fill width ${fillPct}% not ~50 at mid`);

      // 4) auto-hide: while PLAYING, no pointer movement for > the hide delay hides
      // the chrome; a pointermove reveals it instantly. (Never hides while paused.)
      //
      // There is deliberately NO pointermove after play() here. One used to sit
      // on this line "to arm the idle countdown", and that is exactly what made
      // the assertion hollow: reveal() arms the timer by itself, so the block
      // stayed green with the tick's play↔pause flip detector deleted outright.
      // Starting playback is now the ONLY thing that can arm the timer below.
      engine.seek(5);
      engine.play();
      await sleep(60);
      assert(!preview!.classList.contains("theater--hidden"), "chrome should be visible when playback starts");
      await sleep(2700); // > AUTO_HIDE_MS (2500) with NO movement while playing
      assert(preview!.classList.contains("theater--hidden"), "chrome did not auto-hide after idle while playing");
      preview!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 }));
      await sleep(50);
      assert(!preview!.classList.contains("theater--hidden"), "pointermove did not reveal the chrome");
      engine.pause();
      await sleep(40);

      // 5) frame-step arrows behave as ±5s INSIDE theater (intercepted before the
      // global frame-step shortcut). Dispatch on document so the capture handler
      // sees it, exactly as a real key press would.
      engine.seek(20);
      await sleep(50);
      const ta0 = engine.time;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      await sleep(60);
      assert(Math.abs(engine.time - (ta0 + 5)) < 0.3, `ArrowRight in theater: ${engine.time.toFixed(2)} vs ${(ta0 + 5).toFixed(2)} (expected +5s, not a frame)`);
      const ta1 = engine.time;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await sleep(60);
      assert(Math.abs(engine.time - (ta1 - 5)) < 0.3, `ArrowLeft in theater: ${engine.time.toFixed(2)} vs ${(ta1 - 5).toFixed(2)} (expected -5s)`);

      // 6) Escape exits: .theater removed, the editor transport is visible again
      engine.seek(20);
      await sleep(40);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await sleep(60);
      assert(!preview!.classList.contains("theater"), ".theater class not removed after Escape");
      assert(getComputedStyle(transport!).display !== "none", "transport not visible after exiting theater");

      // OVERLAY RESTORED: exiting theater returns the manipulation overlay exactly
      // as it was — it paints again (display not none) AND the prior selection is
      // intact (its box is visible again, never cleared by entering/leaving). The
      // canvas radius returns to the windowed rounded look, too.
      assert(getComputedStyle(stageOverlay).display !== "none", "stage-overlay must paint again after exiting theater");
      assert(
        getComputedStyle(selbox).display !== "none" && selbox.offsetParent !== null,
        "prior selection lost after exiting theater (selbox not rendered)",
      );
      assert(getComputedStyle(stageCanvas).borderRadius !== "0px", "canvas should regain its windowed radius after exit");

      // frame-step semantics restore on exit: an ArrowRight now steps ONE frame
      // (via the global shortcut), a sub-second move — NOT ±5s.
      const fps2 = engine.fps();
      const frameSec = fps2.den / fps2.num;
      engine.seek(20);
      await sleep(40);
      const te0 = engine.time;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      await sleep(60);
      const stepped = engine.time - te0;
      assert(
        stepped > 0 && stepped < 4 * frameSec + 1e-3,
        `after exit ArrowRight stepped ${stepped.toFixed(4)}s, expected ~1 frame (${frameSec.toFixed(4)}s), not ±5s`,
      );

      // 7) RE-ENTER AFTER EXITING WHILE PLAYING. The tick early-returns while
      // theater is closed, so its `wasPlaying` cache keeps whatever the LAST
      // open session saw. Exit mid-playback, pause outside, come back: the next
      // Space is a genuine play↔pause flip only if enter() re-seeded that cache
      // from the engine. Without that one line the flip never fires, the hide
      // countdown is never armed, and the bar sits on screen for the rest of the
      // session. Nothing here moves a pointer, so reveal() cannot arm it either
      // — the detector is the only path to a hidden bar.
      assert(!preview!.classList.contains("theater"), "re-enter: precondition — must be out of theater");
      fsBtn!.click();
      await sleep(60);
      assert(preview!.classList.contains("theater"), "re-enter: first enter failed");
      engine.seek(6);
      engine.play();
      await sleep(140);
      assert(engine.playing, "re-enter: playback did not start inside theater");
      // leave WHILE PLAYING — this is what strands the cached flag at `true`
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await sleep(60);
      assert(!preview!.classList.contains("theater"), "re-enter: Escape did not exit while playing");
      engine.pause();
      await sleep(60);
      assert(!engine.playing, "re-enter: engine did not pause outside theater");

      // NOTHING may be awaited between re-entering and the Space. The engine
      // emits a tick on seeks and refits too, not just on the transport, and ANY
      // tick that lands while theater is open and the engine is still paused
      // repairs the stale cache for free — `playing false !== wasPlaying true`
      // is itself a flip. An earlier draft of this block slept 60ms here and
      // PASSED with the fix reverted for exactly that reason. The bug is about
      // the FIRST tick after re-entering being the one that starts playback,
      // which is precisely what a user pressing Space on the new view produces,
      // so everything from the click to the dispatch stays synchronous.
      fsBtn!.click();
      assert(preview!.classList.contains("theater"), "re-enter: second enter failed");
      assert(!preview!.classList.contains("theater--hidden"), "re-enter: chrome must be visible on enter");
      // Space through the app's own path: the theater's document-capture handler
      // sees it first (and reveals, which CANNOT arm the countdown while the
      // engine is still paused), then it bubbles to the window shortcut, which
      // toggles playback — and engine.play() emits its tick synchronously, so
      // the flip detector is the only thing that can have armed the countdown.
      const hideT0 = performance.now();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      await sleep(120);
      assert(engine.playing, "re-enter: Space did not start playback in theater");
      await waitFor(
        () => preview!.classList.contains("theater--hidden"),
        5000, // comfortably past AUTO_HIDE_MS (2500)
        "the bar to auto-hide after re-entering theater (enter() must re-seed wasPlaying)",
      );
      hidMs = performance.now() - hideT0;
      assert(hidMs > 2000, `bar hid after only ${hidMs.toFixed(0)}ms — it was not the idle countdown`);
      // the same detector in the other direction: pausing reveals immediately
      engine.pause();
      await sleep(140);
      assert(!preview!.classList.contains("theater--hidden"), "pausing did not reveal the chrome");

      } finally {
        // clean up: fully out of theater, drop the selection (Escape on the
        // focused overlay), paused, back near the start — leave no state for later
        // tests. Runs even if an assertion above threw, so a theater failure never
        // cascades into the crop / overlay tests that follow.
        if (preview!.classList.contains("theater")) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          await sleep(40);
        }
        stageOverlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await sleep(30);
        engine.pause();
        engine.seek(0);
        await sleep(40);
      }
      return `enter→.theater+bar; overlay display:none+selbox gone+radius 0; bar/play hit-topmost; canvas refit to fullscreen box; ±5s+clamp; seek 50%; auto-hide armed by the tick's flip alone (no pointermove)↔pointermove reveals; arrows ±5s→frame-step after exit; Escape restores transport+overlay+selection; exit-while-playing→pause→re-enter→Space auto-hid after ${hidMs.toFixed(0)}ms, pause revealed`;
    });

    await test("delete-layer", async () => {
      const { addVideoTrack, removeTrack, findTrack, findClip, makeClip, insertClip, videoTracks, checkInvariants } =
        await import("../core/project");
      const counter = session.project.media[0]!; // the counter fixture (video)
      const vcount = (): number => videoTracks(session.project).length;
      const before = vcount();

      // 1) empty layer: add → +1, delete instantly → restored
      let emptyId = "";
      session.commit((p) => { const r = addVideoTrack(p); emptyId = r.trackId; return r.project; });
      engine.refresh();
      assert(vcount() === before + 1, `add empty layer → ${before + 1} video tracks, got ${vcount()}`);
      session.commit((p) => removeTrack(p, emptyId));
      engine.refresh();
      assert(vcount() === before, `delete empty layer → ${before} video tracks, got ${vcount()}`);
      assert(findTrack(session.project, emptyId) === undefined, "empty layer should be gone");

      // 2) sole-video guard: removeTrack refuses the last video track (with or
      //    without force) — the project reference is unchanged.
      if (before === 1) {
        const only = videoTracks(session.project)[0]!.id;
        const guarded = removeTrack(session.project, only, { force: true });
        assert(guarded === session.project, "last video track must be refused even with force");
      }

      // 3) force path: add a layer, put a clip on it, force-remove → clips gone +
      //    invariants clean; undo x1 restores the track AND its clip exactly.
      let forceId = "";
      session.commit((p) => { const r = addVideoTrack(p); forceId = r.trackId; return r.project; });
      let clipId = "";
      session.commit((p) => {
        const clip = makeClip(counter, 0);
        clip.srcOut = clip.srcIn + 3; // 3s footprint
        clipId = clip.id;
        return insertClip(p, forceId, clip);
      });
      engine.refresh();
      assert(findTrack(session.project, forceId)!.clips.length === 1, "clip should sit on the new layer");
      const beforeForce = session.project;

      session.commit((p) => removeTrack(p, forceId, { force: true }));
      engine.refresh();
      assert(findTrack(session.project, forceId) === undefined, "force-removed layer should be gone");
      assert(findClip(session.project, clipId) === undefined, "the layer's clip should be gone too");
      assert(vcount() === before, `after force-remove → ${before} video tracks, got ${vcount()}`);
      const errs = checkInvariants(session.project);
      assert(errs.length === 0, `invariants must stay clean: ${errs.join("; ")}`);

      // undo x1 restores the track AND its clip exactly
      session.undo();
      engine.refresh();
      const restored = findTrack(session.project, forceId);
      assert(restored !== undefined, "undo should restore the force-removed layer");
      assert(restored!.clips.length === 1 && restored!.clips[0]!.id === clipId, "undo should restore the clip exactly");
      assert(
        JSON.stringify(session.project) === JSON.stringify(beforeForce),
        "undo should restore the project state exactly",
      );

      // clean up: undo back to the pristine 'before' state (drop the force layer)
      session.undo(); // removes the clip-insert commit
      session.undo(); // removes the addVideoTrack commit
      engine.refresh();
      assert(vcount() === before, `cleanup → ${before} video tracks, got ${vcount()}`);
      return `empty layer add/delete (+1→${before}); force-remove drops 1 clip + clean invariants; undo x1 restored track+clip`;
    });

    await test("embedded-audio", async () => {
      // The user-reported v0.7.0 bug: a plain H.264+AAC video (Decision::Direct)
      // played with NO audio, or audio that "cuts at parts". counter_h264.mp4 is
      // deliberately video-only, so this path had ZERO coverage. counter_audio_
      // h264.mp4 is the same burnt-in counter WITH a muxed 440Hz AAC tone.
      const graph = dev.audioGraph;
      const scheduler = (dev as unknown as { scheduler: import("../editor/playback/scheduler").Scheduler }).scheduler;
      const { splitClip, findClip } = await import("../core/project");
      const { clipEnd, frameCenter } = await import("../core/time");

      const info = await ipc.probeMedia(`${fixturesDir}\\counter_audio_h264.mp4`);
      assert(info.hasAudio, "fixture counter_audio_h264.mp4 must carry an audio stream");

      // importMediaAsClip appends onto the top video track AFTER the 60s video-
      // only counter, so this clip owns [60, 80] alone — tone.mp3 ends at 30s and
      // the counter carries no audio, so ALL master-bus energy in [60,80] is this
      // clip's embedded audio (clean attribution for the RMS probes).
      let clipId = "";
      session.commit((p) => {
        const r = importMediaAsClip(p, info);
        clipId = r.clipId;
        return r.project;
      });
      engine.refresh();
      // A raw session.commit doesn't run the editor's import side effects, so
      // kick media preparation explicitly (Direct plan → ready), as the
      // generated-media test does.
      media.ensureAll(session.project);
      const mediaId = session.project.media[session.project.media.length - 1]!.id;
      const clipStart = findClip(session.project, clipId)!.clip.timelineStart;
      assert(clipStart > 59, `audio clip should append after the 60s counter, got start ${clipStart}`);
      await waitFor(
        () => { const s = media.status.get()[mediaId]; return s && s.state === "ready" ? s : null; },
        15_000,
        "counter_audio media ready",
      );

      // Split 5s in so a CONTINUOUS play crosses a real cut boundary (the A/B
      // double-buffer swap) — the exact path the "cuts at parts" symptom rides.
      const cut = clipStart + 5;
      session.commit((p) => splitClip(p, clipId, cut).project);
      engine.refresh();

      // Headless harnesses may lack the user activation the autoplay policy wants;
      // if the AudioContext won't run, the master-bus RMS can't be measured, so we
      // fall back to the element's live gain-envelope value (which is the direct
      // routing signal for this bug and is deterministic either way).
      const analyserRunning = await graph.devEnsureRunning();

      // Wait (briefly) for an active ready video over the playhead. A fresh
      // seek / ruler scrub leaves the element re-buffering for a few frames
      // (readyState < 2 → it drops out of activeVideoInfos), so poll instead of
      // asserting on the first frame. This does NOT mask the mute bug: the
      // reproduction mutes via a STALE envelope while the element stays ready
      // (gain locked at 0), so `assertAudible`'s gain check still catches it.
      const waitActiveEl = async (): Promise<HTMLVideoElement> => {
        let el: HTMLVideoElement | null = null;
        const deadline = performance.now() + 3000;
        while (performance.now() < deadline) {
          el = scheduler.activeVideoInfos()[0]?.el ?? null;
          if (el) break;
          await sleep(30);
        }
        assert(el !== null, "no active video element over the audio clip");
        return el!;
      };
      // Read peak master RMS + the active element's routing over a short window.
      const measure = async (ms: number): Promise<{ rms: number; gain: number; wired: boolean }> => {
        const el = await waitActiveEl();
        let rms = 0;
        const end = performance.now() + ms;
        while (performance.now() < end) {
          rms = Math.max(rms, graph.devMasterRms());
          await sleep(30);
        }
        return { rms, gain: graph.devVideoGainValue(el), wired: graph.devVideoWired(el) };
      };
      const assertAudible = (m: { rms: number; gain: number; wired: boolean }, where: string): void => {
        assert(m.wired, `${where}: active <video> is NOT routed through the audio graph`);
        assert(m.gain > 0.5, `${where}: gain envelope pinned at ${m.gain.toFixed(3)} (want ~1) — audio gated OFF`);
        if (analyserRunning) {
          assert(m.rms > 0.02, `${where}: master-bus RMS ${m.rms.toFixed(4)} ≈ 0 — no real audio at the speakers`);
        }
      };

      try {
        // 1) INSIDE part1 from a fresh play (the discontinuity path). Positive
        //    control: audible with AND without the fix — proves the rig works.
        engine.seek(clipStart + 2);
        await sleep(200);
        engine.play();
        assertAudible(await measure(400), "start-of-clip");

        // 2) THE REGRESSION: play continuously across the cut into part2 via the
        //    A/B swap (no seek → no discontinuity). The old build never re-armed
        //    the newly-active slot's envelope, so its gain stayed pinned at 0 even
        //    though its fresh MediaElementSource had already stolen the element's
        //    audio off the default output → silence after the cut.
        engine.seek(cut - 0.8);
        await sleep(150);
        if (!engine.playing) engine.play();
        await sleep(2000);
        assert(engine.time > cut + 0.6, `did not cross the cut (t=${engine.time.toFixed(2)}, cut=${cut.toFixed(2)})`);
        assertAudible(await measure(400), "after-cut-boundary");

        // 3) after a SEEK deep into part2 (discontinuity path again) — still audible.
        engine.seek(cut + 6);
        await sleep(250);
        if (!engine.playing) engine.play();
        assertAudible(await measure(400), "after-seek");

        // ---- MANUAL SEEK / RULER SCRUB (the v0.7.1 user report: "I skip to
        // certain frames manually / drag the red playhead and it cuts the audio
        // and it doesn't come back / just goes mute"). These drive engine.seek
        // the way the ruler does — to frame centers of arbitrary frames — with
        // sub-0.3s jumps that are NOT discontinuities, so the old build's
        // discontinuity heuristic and drop-out/re-enter dance both miss the
        // re-arm and a stale (time-absolute) envelope mutes audio that must
        // stay full. part2 spans [cut, p2end]; model scrubs inside it.
        const fps = session.project.timeline.fps;
        const frameSec = fps.den / fps.num;
        const part2 = ((): import("../core/types").Clip => {
          for (const tr of session.project.timeline.tracks) {
            for (const c of tr.clips) if (Math.abs(c.timelineStart - cut) < 1e-3) return c;
          }
          throw new Error("part2 clip (starting at the cut) not found");
        })();
        const p2end = clipEnd(part2);
        // seek to the frame center of the frame containing `time` — exactly how
        // the timeline ruler resolves a pointer position to a seek target.
        const scrubTo = (time: number): void =>
          engine.seek(frameCenter(Math.round(time / frameSec), fps));

        // (a) small FORWARD manual seek (<0.3s, no discontinuity): audio must
        //     recover to full within a few hundred ms.
        engine.seek(cut + 4);
        await sleep(200);
        if (!engine.playing) engine.play();
        await measure(120);
        scrubTo(engine.time + 0.2);
        assertAudible(await measure(400), "after-small-forward-seek");

        // (b) backward-then-forward manual seek, both sub-0.3s.
        scrubTo(engine.time - 0.24);
        await sleep(120);
        scrubTo(engine.time + 0.18);
        assertAudible(await measure(400), "after-backward-then-forward-seek");

        // (c) BOUNDARY-CROSSING scrub: land just inside part2, then scrub back
        //     across the cut into part1 (<0.3s jump) — the active clip id
        //     changes, so a fresh envelope must arm on the newly-active clip.
        engine.seek(cut + 0.15);
        await sleep(150);
        if (!engine.playing) engine.play();
        scrubTo(cut - 0.12); // lands in part1; playback then carries back over the cut
        await sleep(200);
        assertAudible(await measure(400), "after-cut-crossing-scrub");

        // (d) RAPID SCRUB STORM, net-BACKWARD — the precise reproduction of the
        //     user's "drag the playhead and it goes mute / doesn't come back".
        //     Start ~0.6s before the clip end so the envelope scheduled at play()
        //     bakes its "zero at clip end" only ~0.6s out in ctx time. Then
        //     ruler-drag backward as a rapid SYNCHRONOUS burst (no awaits between
        //     hops — a real pointermove drag fires many seeks within one input
        //     turn), so NO rAF tick lands mid-burst: the element never drops out
        //     of activeVideoInfos, so the old build's drop-out/re-enter re-arm
        //     never fires. Small (<frame-ish) hops stay inside the just-played,
        //     still-decoded buffer so the seek doesn't force a readyState dip.
        //     Each hop is <0.3s (no discontinuity) and the clip id never changes,
        //     so on the OLD build the play()-scheduled envelope is NEVER re-armed;
        //     once ctx time passes its baked-in zero the gain is locked at 0 with
        //     seconds of real audio still to play → sticky mute. The fix re-arms
        //     the instant the element's real position diverges from that stale
        //     envelope, so audio stays full.
        engine.seek(p2end - 3);
        await sleep(200);
        if (!engine.playing) engine.play();
        await measure(200); // play() scheduled the envelope from t≈p2end-3
        // Play THROUGH [p2end-3, p2end-0.6] so that region is decoded+buffered;
        // a later backward scrub into it then completes without the element
        // dropping out of activeVideoInfos for more than a blip.
        await waitFor(() => (engine.time > p2end - 0.7 ? true : null), 6000, "play through the buffer region");
        // Ruler-drag backward through the just-played (buffered) region as a
        // rapid SYNCHRONOUS burst: small <0.3s hops, no awaits between them (a
        // real pointermove drag fires many seeks in one input turn). No rAF tick
        // lands mid-burst and each hop stays in decoded data, so the element does
        // NOT drop out — the OLD build's drop-out/re-enter re-arm never fires,
        // and with no discontinuity and an unchanged clip id its envelope is
        // never re-armed. Its baked-in "zero" (scheduled for a position AHEAD of
        // where we now are) then fires early and the gain LOCKS at 0 with ~2s of
        // real audio still to play → the user's "it cuts the audio". The fix
        // re-arms the instant the element's real position diverges from that
        // stale envelope, so the gain never cuts.
        let sp = engine.time;
        for (let i = 0; i < 22; i++) {
          sp -= 0.09; // small, sub-discontinuity, stays inside the buffered region
          scrubTo(sp); // synchronous — no await
        }
        await sleep(300);
        assert(engine.playing, "playback must continue through the scrub storm");
        assert(
          engine.time < p2end - 0.3,
          `backward scrub should have moved back, at ${engine.time.toFixed(2)} (p2end ${p2end.toFixed(2)})`,
        );
        // The "doesn't come back" guard: after the scrub the embedded audio must
        // be full AND STAY full over a sustained window — a stale-envelope mute
        // that never re-arms (the pre-fix failure mode) fails this. NOTE: the
        // *transient* cut this bug can produce is intermittent in a headless
        // WebView2 (a buffered backward seek may or may not dip readyState → the
        // drop-out/re-enter re-arm sometimes masks it), so gating on the cut
        // itself would be flaky; this asserts the deterministic steady state.
        assertAudible(await measure(400), "after-backward-scrub-storm");
        assertAudible(await measure(400), "after-backward-scrub-storm-sustained");

        // (e) manual seek while PAUSED, then play — audio must be full on resume.
        engine.pause();
        await sleep(120);
        engine.seek(cut + 8);
        await sleep(150);
        scrubTo(cut + 8.15); // tiny nudge while paused
        await sleep(120);
        engine.play();
        assertAudible(await measure(400), "after-seek-while-paused");

        // 4) PAUSED → the bus goes quiet (no element is producing samples).
        engine.pause();
        await sleep(200);
        assert(scheduler.videoElements().every((v) => v.paused), "a <video> kept playing after pause");
        let pausedRms = 0;
        for (let i = 0; i < 8; i++) { pausedRms = Math.max(pausedRms, graph.devMasterRms()); await sleep(30); }
        if (analyserRunning) assert(pausedRms < 0.01, `paused master-bus RMS ${pausedRms.toFixed(4)} not ≈ 0`);
      } finally {
        engine.pause();
        session.undo(); // undo split
        session.undo(); // undo import
        engine.seek(0);
        engine.refresh();
        await sleep(40);
      }

      return `embedded video audio routed+audible at start, across the A/B cut boundary, after a seek, and after every manual seek / ruler scrub (small fwd, back-then-fwd, cut-crossing, rapid backward storm, seek-while-paused); silent when paused ${analyserRunning ? "(master-bus RMS measured)" : "(ctx suspended — gain-envelope measured)"}`;
    });

    await test("playback-across-cut", async () => {
      // split at 8s, then play from 7.5 → should cross the cut and keep going
      const first = session.project.timeline.tracks[0]!.clips[0]!;
      session.commit((p) => splitClip(p, first.id, 8).project);
      engine.refresh();
      engine.seek(7.5);
      await sleep(200);
      engine.play();
      await sleep(1500);
      const t = engine.time;
      engine.pause();
      session.undo();
      engine.refresh();
      assert(t > 8.4, `expected to cross the 8s cut, reached ${t.toFixed(3)}`);
      return `crossed cut, reached ${t.toFixed(3)}s`;
    });

    await test("audio-drift", async () => {
      const graph = dev.audioGraph;
      graph.resetDriftStats();
      engine.seek(1);
      await sleep(200);
      engine.play();
      await sleep(3000);
      engine.pause();
      const drift = graph.maxObservedDriftSec();
      assert(drift < 0.12, `A/V drift ${drift.toFixed(4)}s exceeded 0.12s`);
      return `max A/V drift ${(drift * 1000).toFixed(1)}ms over 3s`;
    });

    // ---- v0.6 interaction QoL: markers, restore-audio, ctx-menu suppression ----

    await test("marker-add-seek-drag-delete", async () => {
      const { addMarkerAt, moveMarkerTo, removeMarker } = await import("../core/project");
      const markers = (): import("../core/types").Marker[] =>
        session.project.timeline.markers ?? [];
      const before = markers().length;

      // add at the playhead (transport "M" equivalent)
      engine.seek(4);
      await sleep(50);
      let id = "";
      session.commit((p) => {
        const r = addMarkerAt(p, engine.time);
        id = r.markerId;
        return r.project;
      });
      assert(markers().length === before + 1, `add: ${markers().length} markers`);
      const added = markers().find((m) => m.id === id)!;
      assert(Math.abs(added.t - 4) < 1e-6, `marker t=${added.t}, expected 4`);

      // seek-to-marker (what a pointerdown on the flag does)
      engine.seek(added.t);
      assert(Math.abs(engine.time - added.t) < 0.05, `seek-to-marker time=${engine.time}`);

      // drag (marker-move gesture, clamped >= 0)
      session.commit((p) => moveMarkerTo(p, id, 9));
      assert(Math.abs(markers().find((m) => m.id === id)!.t - 9) < 1e-6, "drag to 9s");

      // right-click → delete
      session.commit((p) => removeMarker(p, id));
      assert(!markers().some((m) => m.id === id), "marker not deleted");
      assert(markers().length === before, `after delete: ${markers().length}`);
      return "add → seek → drag(4→9) → delete round-trip exact";
    });

    await test("restore-audio-round-trip", async () => {
      const { detachAudio, updateClip, findClip, importMediaAsClip } = await import(
        "../core/project"
      );
      // the counter fixture is video-only; use direct_h264.mp4 (testsrc2+sine)
      // which actually has an audio stream to detach.
      const info = await ipc.probeMedia(`${fixturesDir}\\direct_h264.mp4`);
      assert(info.hasAudio, "fixture direct_h264.mp4 must have audio");
      let id = "";
      session.commit((p) => {
        const r = importMediaAsClip(p, info);
        id = r.clipId;
        return r.project;
      });

      // detach via the existing mutation
      session.commit((p) => detachAudio(p, id).project);
      const detached = findClip(session.project, id)!.clip;
      assert(detached.audio.detached === true, "clip should be detached");

      // restore via the button-equivalent mutation the inspector runs
      session.commit((p) =>
        updateClip(p, id, (c) => ({ ...c, audio: { ...c.audio, detached: false } })),
      );
      const restored = findClip(session.project, id)!.clip;
      assert(restored.audio.detached === false, "clip should be restored");

      // clean up: restore → detach → import
      session.undo();
      session.undo();
      session.undo();
      engine.refresh();
      return "detach → restore flips audio.detached true→false";
    });

    await test("contextmenu-suppressed", () => {
      // main.ts installs a window-level contextmenu handler that preventDefaults
      // on any non-editable target. Dispatch on document.body and assert it took.
      const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      const delivered = document.body.dispatchEvent(ev);
      assert(ev.defaultPrevented === true, "native context menu was not suppressed");
      assert(delivered === false, "contextmenu default should be prevented");

      // an editable field keeps the native menu (copy/paste)
      const inp = document.createElement("input");
      document.body.appendChild(inp);
      const ev2 = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      inp.dispatchEvent(ev2);
      const ok = ev2.defaultPrevented === false;
      inp.remove();
      assert(ok, "editable input should keep the native context menu");
      return "suppressed on body, preserved on <input>";
    });

    // ---- v0.6 Phase 3: multi-layer playback, frame stepping ----

    await test("multi-layer-composite", async () => {
      const { addVideoTrack, makeClip, insertClip } = await import("../core/project");
      const scheduler = (dev as unknown as { scheduler: import("../editor/playback/scheduler").Scheduler }).scheduler;
      const counter = session.project.media[0]!; // the counter fixture (imported first)
      const stageEl = document.querySelector<HTMLElement>(".preview__canvas");
      assert(stageEl !== null, "no .preview__canvas stage");

      let topId = "";
      let zTop = 0;
      let zBot = 0;
      let scrimZ = "";
      session.commit((p) => { const r = addVideoTrack(p); topId = r.trackId; return r.project; });
      session.commit((p) => {
        const clip = makeClip(counter, 1);
        clip.srcOut = clip.srcIn + 2; // 2s footprint → occupies [1,3]
        return insertClip(p, topId, clip);
      });
      engine.refresh();

      // Both commits are unconditional, so the two undos below are too — but they
      // now live in a finally. A throw between here and them (the scrim probe
      // added below can throw) would otherwise leak an extra video track and a
      // clip into every block that follows.
      try {
      engine.seek(2);
      await sleep(200);
      const infos = scheduler.activeVideoInfos();
      assert(infos.length === 2, `expected 2 active video layers at t=2, got ${infos.length}`);
      const setOf = (el: HTMLVideoElement): HTMLElement =>
        el.closest(".stage-layer-set") as HTMLElement;
      zTop = Number(setOf(infos[0]!.el).style.zIndex);
      zBot = Number(setOf(infos[1]!.el).style.zIndex);
      assert(zTop > zBot, `topmost layer must have higher z-index (${zTop} vs ${zBot})`);
      assert(infos[0]!.track.id === topId, "topmost active info must be the new top track");

      // STATUS SCRIM STACKS ABOVE THE MEDIA. ".preview__overlay" carries the
      // "Preview unavailable" / "Missing media" message and is appended to
      // .preview__canvas AFTER the layer sets — but DOM order loses to a
      // positive z-index, and every mounted set carries one (1..n here, plus the
      // manipulation .stage-overlay at 200). With TWO sets live this is the
      // exact configuration in which a lower track's picture used to cover the
      // message completely. Probe the PAINT order with elementFromPoint, not the
      // class list: `active` was always set correctly, the pixels were the bug.
      const scrim = stageEl!.querySelector<HTMLElement>(".preview__overlay");
      assert(scrim !== null, "no .preview__overlay status scrim in the stage");
      const scrimText = scrim!.textContent;
      try {
        // exactly what setOverlay() does — text, then the class that displays it
        scrim!.textContent = "Preview unavailable";
        scrim!.classList.add("active");
        await sleep(40);
        const sb = stageEl!.getBoundingClientRect();
        assert(sb.width > 8 && sb.height > 8, `stage canvas has no area to probe (${sb.width}x${sb.height})`);
        const hit = document.elementFromPoint(sb.left + sb.width / 2, sb.top + sb.height / 2);
        assert(hit !== null, "elementFromPoint at the stage centre returned null");
        const hitEl = hit as HTMLElement;
        assert(
          hitEl.closest(".stage-layer-set") === null,
          `a media layer set wins the hit-test over the status scrim (hit=${hitEl.className})`,
        );
        assert(
          hitEl === scrim || scrim!.contains(hitEl),
          `status scrim is painted UNDER the stage: elementFromPoint=${hitEl.className || hitEl.tagName}`,
        );
        scrimZ = getComputedStyle(scrim!).zIndex;
        assert(scrimZ === "250", `scrim z-index is "${scrimZ}", expected "250" (--z-stage-status)`);
      } finally {
        // setOverlay(stage, null) early-returns when the text is unchanged, so
        // the app would never clear a class we set behind its back.
        scrim!.classList.remove("active");
        scrim!.textContent = scrimText;
      }

      engine.seek(4);
      await sleep(150);
      assert(scheduler.activeVideoInfos().length === 1, "expected 1 active video layer at t=4");

      engine.seek(2.5);
      await sleep(150);
      const samples: number[] = [];
      engine.play();
      for (let i = 0; i < 12; i++) { await sleep(100); samples.push(engine.time); }
      engine.pause();
      let monotone = true;
      for (let i = 1; i < samples.length; i++) if (samples[i]! < samples[i - 1]! - 0.02) monotone = false;
      assert(monotone, `engine.time not monotone: ${samples.map((s) => s.toFixed(2)).join(",")}`);
      assert(engine.time > 3, `expected to cross the top-layer 3s boundary, reached ${engine.time.toFixed(3)}`);
      } finally {
        session.undo(); session.undo();
        engine.refresh();
      }
      return `2-layer composite ok; z ${zTop}>${zBot}; status scrim hit-topmost over both layer sets at z ${scrimZ}; crossed 3s, reached ${engine.time.toFixed(2)}s`;
    });

    await test("frame-step-rapid", async () => {
      const fps = engine.fps();
      const frameAt2 = (mt: number): number => Math.floor((mt * fps.num) / fps.den + 1e-9);
      engine.seek(frameCenter(100, fps));
      await sleep(150);
      for (let i = 0; i < 10; i++) engine.stepFrames(1); // no sleeps → must chain to 110
      await sleep(250);
      let mt = await presentedMediaTime(dev.activeVideo()!);
      assert(frameAt2(mt) === 110, `after 10x +1 expected frame 110, presented ${frameAt2(mt)}`);
      for (let i = 0; i < 10; i++) engine.stepFrames(-1);
      await sleep(250);
      mt = await presentedMediaTime(dev.activeVideo()!);
      assert(frameAt2(mt) === 100, `after 10x -1 expected frame 100, presented ${frameAt2(mt)}`);
      return "rapid stepping lands exactly: 100 → 110 → 100";
    });

    // (the old `canvas-refit` block lived here; it was a no-op — see the merged
    //  `project-canvas-refit` block below.)

    // ---- v0.6 Phase 4: bin-first import, add-layer, generated media ----

    await test("bin-first-import", async () => {
      const { addMedia, insertClip, makeClip, topVideoTrack, findClip } = await import("../core/project");
      const info = await ipc.probeMedia(`${fixturesDir}\\counter_h264.mp4`);
      const clipCount = (): number =>
        session.project.timeline.tracks.reduce((n, t) => n + t.clips.length, 0);
      const mediaCount = (): number => session.project.media.length;
      const clipsBefore = clipCount();
      const mediaBefore = mediaCount();
      session.commit((p) => addMedia(p, info).project);
      engine.refresh();
      assert(clipCount() === clipsBefore, `import must NOT create a clip (was ${clipsBefore}, now ${clipCount()})`);
      assert(mediaCount() === mediaBefore + 1, `media list should grow by 1 (was ${mediaBefore})`);
      const media2 = session.project.media[session.project.media.length - 1]!;

      engine.seek(3);
      await sleep(50);
      const at = engine.time;
      // the playhead position is occupied by the base clip, so insertClip
      // resolves to the nearest free spot — compute the expectation the same way
      const { resolvePosition } = await import("../core/project");
      const { clipDuration } = await import("../core/time");
      const probeClip = makeClip(media2, at);
      const expectedAt = resolvePosition(
        topVideoTrack(session.project).clips,
        clipDuration(probeClip),
        at,
      );
      let newId = "";
      session.commit((p) => {
        const clip = makeClip(media2, at);
        newId = clip.id;
        return insertClip(p, topVideoTrack(p).id, clip);
      });
      engine.refresh();
      assert(clipCount() === clipsBefore + 1, `double-click should insert exactly one clip`);
      const placed = findClip(session.project, newId)!.clip;
      assert(
        Math.abs(placed.timelineStart - expectedAt) < 1e-6,
        `clip should land at the resolved position (${placed.timelineStart} vs ${expectedAt})`,
      );

      session.undo();
      session.undo();
      engine.refresh();
      assert(clipCount() === clipsBefore && mediaCount() === mediaBefore, `undo x2 should restore (${clipCount()} clips, ${mediaCount()} media)`);
      return `import→bin only (0 clips, +1 media); dblclick→clip @ ${at.toFixed(2)}s; undo x2 restored`;
    });

    await test("add-layer-button", async () => {
      const { addVideoTrack, videoTracks } = await import("../core/project");
      const before = videoTracks(session.project).length;
      let topId = "";
      session.commit((p) => { const r = addVideoTrack(p); topId = r.trackId; return r.project; });
      engine.refresh();
      assert(videoTracks(session.project).length === before + 1, `video tracks should be ${before + 1}`);
      assert(session.project.timeline.tracks[0]!.id === topId, `new layer must be tracks[0] (topmost/z-order)`);
      session.undo();
      engine.refresh();
      assert(videoTracks(session.project).length === before, `undo should restore ${before} video tracks`);
      return `addVideoTrack → +1 layer as tracks[0]; undo restored ${before}`;
    });

    await test("generated-media-roundtrip", async () => {
      const { addGeneratedMedia, makeClip, insertClip, updateMedia, findMedia } =
        await import("../core/project");

      let solidId = "";
      session.commit((p) => {
        const r = addGeneratedMedia(p, { type: "solid", color: "#10b981" }, 640, 360, "Solid #10b981");
        solidId = r.media.id;
        return r.project;
      });
      const gm = findMedia(session.project, solidId);
      assert(!!gm && gm.generator?.type === "solid", "solid media not in project with generator");

      media.ensureAll(session.project);
      const st = await waitFor(
        () => {
          const s = media.status.get()[solidId];
          return s && s.state === "ready" ? s : null;
        },
        4000,
        "solid media ready",
      );
      assert(st.state === "ready" && st.url === "", `expected ready+empty url, got ${JSON.stringify(st)}`);

      engine.seek(0.2);
      let genClipId = "";
      session.commit((p) => {
        const m = findMedia(p, solidId)!;
        const clip = makeClip(m, engine.time);
        genClipId = clip.id;
        return insertClip(p, p.timeline.tracks[0]!.id, clip);
      });
      engine.refresh();
      const genClip = session.project.timeline.tracks[0]!.clips.find((c) => c.id === genClipId)!;
      engine.seek(genClip.timelineStart + 0.3);
      engine.refresh();
      await sleep(200);

      let shownGreen = false;
      for (const g of Array.from(document.querySelectorAll<HTMLElement>(".stage-layer__gen"))) {
        if (getComputedStyle(g).backgroundColor === "rgb(16, 185, 129)") shownGreen = true;
      }
      assert(shownGreen, "solid gen div not shown as rgb(16,185,129)");

      session.commit((p) => updateMedia(p, solidId, { generator: { type: "solid", color: "#000000" } }));
      engine.refresh();
      await sleep(200);
      let shownBlack = false;
      for (const g of Array.from(document.querySelectorAll<HTMLElement>(".stage-layer__gen"))) {
        if (getComputedStyle(g).backgroundColor === "rgb(0, 0, 0)") shownBlack = true;
      }
      assert(shownBlack, "solid gen div did not recolor to black");

      session.undo();
      session.undo();
      session.undo();
      engine.refresh();
      assert(!findMedia(session.project, solidId), "solid media should be gone after 3 undos");
      return "solid added → ready(empty url) → green → black → undo x3";
    });

    // ---- v0.6 Phase 3: keyframe UI evaluation + project canvas refit ----

    await test("keyframe-ui-eval", async () => {
      // REWRITTEN — the old fixture was degenerate on four axes at once:
      // SYMMETRIC keyframes (-50 / +50) sampled at their exact MIDPOINT
      // (expected 0), on a clip with timelineStart 0 / srcIn 0 / speed 1, then
      // baked with { x: evalX } = { x: 0 } — which is already
      // defaultTransform().x. An evalKfs that ignored `t` and averaged, or
      // inverted the lerp factor, or dropped srcIn / speed / timelineStart from
      // the source-time mapping, AND a bake that silently did nothing, all
      // still produced 0 and passed.
      //
      // The fixture below is asymmetric, sampled OFF the midpoint, on a clip
      // whose timelineStart, srcIn and speed are all non-default, and bakes a
      // NONZERO value. Hand arithmetic, straight from the definitions
      // (core/time.ts `sourceTime`, core/anim.ts `lerpSeg`/`evalKfs`):
      //
      //   clip    timelineStart 3, srcIn 1.5, srcOut 9.5, speed 2
      //           footprint = (srcOut - srcIn) / speed = 8 / 2 = 4 s → [3, 7]
      //   kfs     x: (t=2, v=-30), (t=6, v= 90)     (t is SOURCE seconds)
      //           y: (t=2, v= 20), (t=6, v=-60)
      //   probe   seek(4)  →  clipLocal = 4 - 3 = 1
      //           s = srcIn + clipLocal * speed = 1.5 + 1*2 = 3.5
      //           f = (s - 2) / (6 - 2) = 1.5 / 4 = 0.375
      //           x = -30 + (90 - (-30)) * 0.375 = -30 + 45 =  15
      //           y =  20 + (-60 -  20) * 0.375 =  20 - 30 = -10
      //
      //   Every degeneracy the old fixture hid now lands somewhere else:
      //     ignore t / average                        →  x =  30
      //     inverted lerp factor (f = 0.625)          →  x =  45
      //     srcIn dropped        (s = 2.0)            →  x = -30
      //     speed dropped        (s = 2.5)            →  x = -15
      //     timelineStart dropped (s = 9.5 ≥ last kf) →  x =  90
      //   The nearest wrong answer (30) is 15 away from the true 15, so the
      //   ±0.5 band below discriminates every one of them.
      type P = import("../core/types").ProjectFile;
      const {
        addVideoTrack, makeClip, insertClip, setPositionKeyframes, clearAnimation,
        findClip, findTrack, defaultTransform, checkInvariants,
      } = await import("../core/project");
      const { evalKfs } = await import("../core/anim");
      const { sourceTime, clipDuration } = await import("../core/time");
      const { computeTransform } = await import("../editor/preview/transforms");

      const counter = session.project.media[0]!; // the counter fixture (imported first)
      assert(counter.duration > 9.5, `fixture too short for srcOut 9.5 (${counter.duration}s)`);

      // Count only the history entries THIS block really created (commit is a
      // no-op when the mutator returns the same reference), so teardown can
      // never pop another block's undo step.
      let steps = 0;
      const step = (mutate: (p: P) => P): boolean => {
        const before = session.project;
        session.commit(mutate);
        const changed = session.project !== before;
        if (changed) steps++;
        return changed;
      };
      const drain = (): void => {
        while (steps > 0) {
          session.undo();
          steps--;
        }
        engine.refresh();
      };

      let trackId = "";
      let clipId = "";
      try {
        // A dedicated layer, so the fixture clip can own a non-zero
        // timelineStart without colliding with (or disturbing) the base clip.
        assert(
          step((p) => { const r = addVideoTrack(p); trackId = r.trackId; return r.project; }),
          "addVideoTrack must create a layer",
        );
        assert(
          step((p) => {
            const clip = makeClip(counter, 3); // timelineStart 3
            clip.srcIn = 1.5;
            clip.srcOut = 9.5;
            clip.speed = 2; // → 4 s on the timeline: [3, 7]
            clipId = clip.id;
            return insertClip(p, trackId, clip);
          }),
          "insertClip must place the fixture clip",
        );
        engine.refresh();

        const placed = findClip(session.project, clipId)!.clip;
        assert(
          placed.timelineStart === 3 && placed.srcIn === 1.5 && placed.speed === 2,
          `fixture clip must keep start/srcIn/speed, got ${placed.timelineStart}/${placed.srcIn}/${placed.speed}`,
        );
        assert(
          Math.abs(clipDuration(placed) - 4) < 1e-9,
          `fixture footprint ${clipDuration(placed)}s, expected 4s`,
        );

        assert(step((p) => setPositionKeyframes(p, clipId, 2, -30, 20)), "keyframe @ s=2 not written");
        assert(step((p) => setPositionKeyframes(p, clipId, 6, 90, -60)), "keyframe @ s=6 not written");
        const kfErrs = checkInvariants(session.project);
        assert(kfErrs.length === 0, `invariants with keyframes: ${kfErrs.join("; ")}`);

        engine.seek(4);
        await sleep(120);
        const clip = findClip(session.project, clipId)!.clip;
        const clipLocal = engine.time - clip.timelineStart;
        // The mapping is spelled out here rather than called, so a broken
        // sourceTime cannot define its own expectation.
        const sExpected = 1.5 + clipLocal * 2;
        const s = sourceTime(clip, clipLocal);
        assert(
          Math.abs(s - sExpected) < 1e-9,
          `sourceTime=${s}, expected srcIn + local*speed = ${sExpected}`,
        );
        assert(
          Math.abs(s - 3.5) < 0.05,
          `probe landed at source ${s.toFixed(4)}s, expected 3.5s (seek 4 → clipLocal 1)`,
        );

        const f = (s - 2) / (6 - 2);
        const expX = -30 + (90 - -30) * f;
        const expY = 20 + (-60 - 20) * f;
        const evalX = evalKfs(clip.keyframes!.x!, s);
        const evalY = evalKfs(clip.keyframes!.y!, s);
        assert(Math.abs(evalX - expX) < 1e-9, `evalKfs x=${evalX}, expected ${expX}`);
        assert(Math.abs(evalY - expY) < 1e-9, `evalKfs y=${evalY}, expected ${expY}`);
        assert(
          Math.abs(evalX - 15) < 0.5 && Math.abs(evalY + 10) < 0.5,
          `hand-computed check failed: evalX=${evalX.toFixed(3)} (want 15), evalY=${evalY.toFixed(3)} (want -10)`,
        );

        // Bake those NONZERO values. A bake that silently did nothing would
        // leave the DEFAULT transform (x=0, y=0) — indistinguishable from the
        // old block's expectation, which is why it could not fail.
        const dt = defaultTransform();
        assert(
          step((p) => clearAnimation(p, clipId, "position", { x: evalX, y: evalY })),
          "clearAnimation must clear + bake",
        );
        const baked = findClip(session.project, clipId)!.clip;
        assert(
          baked.keyframes?.x === undefined && baked.keyframes?.y === undefined,
          "position keyframes should be cleared",
        );
        assert(Math.abs(baked.transform!.x - evalX) < 1e-9, `baked x=${baked.transform!.x}, expected ${evalX}`);
        assert(Math.abs(baked.transform!.y - evalY) < 1e-9, `baked y=${baked.transform!.y}, expected ${evalY}`);
        assert(
          Math.abs(baked.transform!.x - dt.x) > 1 && Math.abs(baked.transform!.y - dt.y) > 1,
          `baked transform must differ from defaultTransform(): ${baked.transform!.x}/${baked.transform!.y} vs ${dt.x}/${dt.y}`,
        );

        // and that nonzero pose must survive the preview's pure transform math
        const mediaRef = session.project.media.find((m) => m.id === baked.mediaId)!;
        const ct = computeTransform(baked.transform, mediaRef, session.project.timeline);
        assert(
          Math.abs(ct.posX - evalX) < 1e-9 && Math.abs(ct.posY - evalY) < 1e-9,
          `computeTransform pos=${ct.posX}/${ct.posY}, expected ${evalX}/${evalY}`,
        );

        const undos = steps;
        drain();
        assert(findClip(session.project, clipId) === undefined, "undo should remove the fixture clip");
        assert(findTrack(session.project, trackId) === undefined, "undo should remove the fixture layer");
        return `s=${s.toFixed(3)} (srcIn 1.5 + local ${clipLocal.toFixed(3)} × speed 2) → x=${evalX.toFixed(3)} y=${evalY.toFixed(3)} (hand: 15 / -10); bake ≠ default; undo x${undos} clean`;
      } finally {
        drain();
      }
    });

    await test("project-canvas-refit", async () => {
      // MERGED (was `canvas-refit` + `project-canvas-panel`). Both old blocks
      // committed setProjectCanvas(1280, 720) onto a canvas that was ALREADY
      // 1280x720 — addMedia adopts counter_h264.mp4's dims (testsrc2 1280x720)
      // as the project canvas — and setProjectCanvas returns the SAME reference
      // when nothing changes, so session.commit no-op'd and pushed no history.
      // Every assertion (including "undo restored WxH", which compared 1280 to
      // 1280) was true BEFORE the call: both blocks passed with setProjectCanvas
      // deleted, and the whole store-subscription → stage.refit() path could
      // have been dead code. Worse, the unconditional session.undo() that
      // followed a no-op commit popped an EARLIER block's history entry.
      //
      // Merged into one block rather than kept as two because they exercise a
      // single seam (canvas change → refit → letterbox). One honest test that
      // walks TWO genuinely different canvases (1:1, then 32:9 — which flips
      // which axis the min() fit binds on) covers strictly more than the two
      // no-ops did. Judged by RENDERED geometry: the .preview__canvas box
      // against preview.ts fit() (scale = min(availW/W, availH/H), 24px pad
      // windowed) plus an elementFromPoint probe of a real letterbox bar.
      type P = import("../core/types").ProjectFile;
      const { setProjectCanvas, checkInvariants } = await import("../core/project");
      const tl = (): import("../core/types").Timeline => session.project.timeline;
      const canvas = document.querySelector<HTMLElement>(".preview__canvas");
      assert(canvas !== null, "no .preview__canvas mounted");
      const root = canvas!.parentElement as HTMLElement; // .preview — the letterbox container
      assert(
        root.closest(".editor__preview.theater") === null,
        "precondition: theater mode is still active (fit() would use pad 0)",
      );
      const PAD = 24; // windowed breathing pad, per preview.ts fit()

      const w0 = tl().width;
      const h0 = tl().height;
      const r0 = canvas!.getBoundingClientRect();
      const a0 = r0.width / r0.height;

      let steps = 0;
      const step = (mutate: (p: P) => P): boolean => {
        const before = session.project;
        session.commit(mutate);
        const changed = session.project !== before;
        if (changed) steps++;
        return changed;
      };
      const undoStep = (): void => {
        if (steps > 0) {
          session.undo();
          steps--;
        }
      };

      const avail = (): { w: number; h: number } => {
        const box = root.getBoundingClientRect();
        return { w: Math.max(80, box.width - PAD * 2), h: Math.max(60, box.height - PAD * 2) };
      };

      /** Wait for the store-subscription → stage.refit() path to land the
       *  letterbox for WxH, then assert the RENDERED box really is it. */
      const expectFit = async (W: number, H: number, label: string): Promise<DOMRect> => {
        const a = avail();
        const k = Math.min(a.w / W, a.h / H);
        const expW = Math.round(W * k);
        const expH = Math.round(H * k);
        const rect = await waitFor(
          () => {
            const r = canvas!.getBoundingClientRect();
            return Math.abs(r.width - expW) < 1.5 && Math.abs(r.height - expH) < 1.5 ? r : null;
          },
          3000,
          `${label}: .preview__canvas to refit to ${expW}x${expH}`,
        );
        // Letterbox invariant: fits inside the available box on BOTH axes and
        // touches at least one. A max()-fit (cover) or a single-axis fit fails.
        assert(
          rect.width <= a.w + 1.5 && rect.height <= a.h + 1.5,
          `${label}: canvas ${rect.width.toFixed(1)}x${rect.height.toFixed(1)} overflows avail ${a.w.toFixed(1)}x${a.h.toFixed(1)}`,
        );
        assert(
          rect.width >= a.w - 1.5 || rect.height >= a.h - 1.5,
          `${label}: canvas ${rect.width.toFixed(1)}x${rect.height.toFixed(1)} touches neither axis of avail ${a.w.toFixed(1)}x${a.h.toFixed(1)}`,
        );
        return rect;
      };

      /** Probe a REAL letterbox bar: a point midway between the canvas edge and
       *  the container edge must not hit the canvas (or anything inside it),
       *  while the canvas centre must. */
      const probeBar = (rect: DOMRect, label: string): string => {
        const box = root.getBoundingClientRect();
        const gapX = box.width - rect.width;
        const gapY = box.height - rect.height;
        const horiz = gapX >= gapY;
        const bar = (horiz ? gapX : gapY) / 2;
        // the thinnest possible bar is the 24px windowed pad, so this only trips
        // if the canvas is NOT letterboxed on either axis
        assert(
          bar >= 10,
          `${label}: no letterbox bar to probe (gapX=${gapX.toFixed(1)}, gapY=${gapY.toFixed(1)})`,
        );
        const px = horiz ? (box.left + rect.left) / 2 : rect.left + rect.width / 2;
        const py = horiz ? rect.top + rect.height / 2 : (box.top + rect.top) / 2;
        const hitBar = document.elementFromPoint(px, py);
        assert(
          hitBar !== null && !canvas!.contains(hitBar),
          `${label}: the ${horiz ? "side" : "top"} letterbox point is covered by the canvas (elementFromPoint=${(hitBar as HTMLElement | null)?.className ?? "null"})`,
        );
        const hitIn = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        assert(
          hitIn !== null && canvas!.contains(hitIn),
          `${label}: the canvas centre does not hit the canvas (elementFromPoint=${(hitIn as HTMLElement | null)?.className ?? "null"})`,
        );
        return `${horiz ? "side" : "top/bottom"} bars ${bar.toFixed(0)}px`;
      };

      try {
        // ---- A) square 1:1 — the canvas is NOT this, so the commit must bite
        assert(
          step((p) => setProjectCanvas(p, 1080, 1080)),
          `setProjectCanvas(1080,1080) was a no-op — canvas already 1080x1080? (start ${w0}x${h0})`,
        );
        assert(
          tl().width === 1080 && tl().height === 1080,
          `model ${tl().width}x${tl().height}, expected 1080x1080`,
        );
        let errs = checkInvariants(session.project);
        assert(errs.length === 0, `invariants after 1:1: ${errs.join("; ")}`);
        const rA = await expectFit(1080, 1080, "1:1");
        const aA = rA.width / rA.height;
        assert(Math.abs(aA - 1) < 0.02, `rendered aspect ${aA.toFixed(3)} is not 1:1`);
        assert(
          Math.abs(aA - a0) > 0.2,
          `rendered aspect did not actually change (${a0.toFixed(3)} → ${aA.toFixed(3)})`,
        );
        const barA = probeBar(rA, "1:1");
        const bindWA = rA.width >= avail().w - 1.5;

        // ---- B) ultrawide 32:9 — a genuinely different canvas; for any panel
        //         between 1:1 and 32:9 the OTHER fit axis binds.
        assert(step((p) => setProjectCanvas(p, 2560, 720)), "setProjectCanvas(2560,720) was a no-op");
        assert(
          tl().width === 2560 && tl().height === 720,
          `model ${tl().width}x${tl().height}, expected 2560x720`,
        );
        errs = checkInvariants(session.project);
        assert(errs.length === 0, `invariants after 32:9: ${errs.join("; ")}`);
        const rB = await expectFit(2560, 720, "32:9");
        const aB = rB.width / rB.height;
        assert(Math.abs(aB - 2560 / 720) < 0.05, `rendered aspect ${aB.toFixed(3)} is not 32:9`);
        const barB = probeBar(rB, "32:9");
        const bindWB = rB.width >= avail().w - 1.5;
        const panel = avail().w / avail().h;
        if (panel > 1.05 && panel < 3.5) {
          assert(
            bindWA !== bindWB,
            `the binding fit axis did not flip between 1:1 and 32:9 on a ${panel.toFixed(2)}:1 panel`,
          );
        }

        // ---- undo x2 restores BOTH the model and the rendered letterbox
        undoStep();
        undoStep();
        engine.refresh();
        assert(
          tl().width === w0 && tl().height === h0,
          `undo x2 restored ${tl().width}x${tl().height}, expected ${w0}x${h0}`,
        );
        const rZ = await waitFor(
          () => {
            const r = canvas!.getBoundingClientRect();
            return Math.abs(r.width - r0.width) < 1.5 && Math.abs(r.height - r0.height) < 1.5
              ? r
              : null;
          },
          3000,
          `.preview__canvas to refit back to ${r0.width.toFixed(0)}x${r0.height.toFixed(0)}`,
        );
        assert(
          Math.abs(rZ.width / rZ.height - a0) < 0.02,
          `restored aspect ${(rZ.width / rZ.height).toFixed(3)} vs ${a0.toFixed(3)}`,
        );
        return `${w0}x${h0} → 1080x1080 (${rA.width.toFixed(0)}x${rA.height.toFixed(0)}, ${barA}) → 2560x720 (${rB.width.toFixed(0)}x${rB.height.toFixed(0)}, ${barB}) → undo x2 back to ${rZ.width.toFixed(0)}x${rZ.height.toFixed(0)}`;
      } finally {
        while (steps > 0) undoStep();
        engine.refresh();
      }
    });

    await test("v06-file-roundtrip", async () => {
      // Build a full v0.6 project in memory (never touches the live session):
      // marker + paired position keyframes + opacity keyframe + both generator
      // kinds. Save through the real IPC path, reload, and assert nothing was
      // dropped and generated media is not reported "missing" (relink bait).
      const rtPath = await ipc.newProjectPath("Autotest RT");
      let rt = createProject("Autotest RT");
      const src = await ipc.probeMedia(`${fixturesDir}\\counter_h264.mp4`);
      rt = importMediaAsClip(rt, src).project;
      const rtClip = rt.timeline.tracks[0]!.clips[0]!.id;
      rt = addMarkerAt(rt, 2.5, 4).project;
      rt = setPositionKeyframes(rt, rtClip, 0, 0, 0);
      rt = setPositionKeyframes(rt, rtClip, 2, 150, -80);
      rt = setKeyframe(rt, rtClip, "opacity", 1, 0.3);
      rt = addGeneratedMedia(rt, { type: "solid", color: "#00ff00" }, 320, 240, "Solid #00ff00")
        .project;
      rt = addGeneratedMedia(
        rt,
        { type: "text", text: "RT", fontFamily: "Georgia", sizePx: 72, color: "#ffffff", bold: true, italic: false },
        200,
        80,
        "Text: RT",
      ).project;
      await ipc.saveProject(rtPath, rt);

      const loaded = await ipc.loadProject(rtPath);
      const lt = loaded.project.timeline;
      const mk = lt.markers ?? [];
      assert(
        mk.length === 1 && Math.abs(mk[0]!.t - 2.5) < 1e-9 && mk[0]!.color === 4,
        `markers lost: ${JSON.stringify(lt.markers)}`,
      );
      const kf = lt.tracks[0]!.clips[0]!.keyframes;
      const kfx = kf?.x ?? [];
      const kfy = kf?.y ?? [];
      assert(
        kfx.length === 2 && kfy.length === 2 && kf?.opacity?.length === 1,
        `keyframes lost: ${JSON.stringify(kf)}`,
      );
      assert(
        Math.abs(kfx[1]!.v - 150) < 1e-9 && Math.abs(kfy[1]!.v + 80) < 1e-9,
        `keyframe values wrong: ${JSON.stringify(kfx)} ${JSON.stringify(kfy)}`,
      );
      const gens = loaded.project.media.filter((m) => m.generator);
      assert(gens.length === 2, `generators lost: ${gens.length} of 2`);
      const txt = gens.find((m) => m.generator!.type === "text");
      assert(
        txt !== undefined && txt.generator!.type === "text" && txt.generator!.text === "RT",
        "text generator fields lost",
      );
      assert(
        !loaded.missing.some((id) => gens.some((g) => g.id === id)),
        `generator flagged missing: ${JSON.stringify(loaded.missing)}`,
      );
      return "marker+kf(x,y,opacity)+2 generators survive save→load; generators not 'missing'";
    });

    await test("modal-above-overlay", async () => {
      // Regression: the canvas-manipulation .stage-overlay (z var(--z-stage-overlay))
      // must NOT hit-test above a modal rendered over the preview. Open a real
      // .modal-backdrop and probe the OVERLAY's own center: the full-screen
      // backdrop (or the modal panel, depending on window geometry) must win
      // that hit-test regardless of where the panel happens to sit.
      const overlay = document.querySelector<HTMLElement>(".stage-overlay");
      assert(overlay !== null, "no .stage-overlay mounted");
      assert(
        document.querySelector(".modal-backdrop") === null,
        "a modal was already open before the test",
      );

      openGeneratorDialog("solid", { session, media });
      const backdrop = await waitFor(
        () => document.querySelector<HTMLElement>(".modal-backdrop"),
        2000,
        "solid dialog modal-backdrop",
      );
      try {
        const ob = overlay!.getBoundingClientRect();
        const px = ob.left + ob.width / 2;
        const py = ob.top + ob.height / 2;
        const hit = document.elementFromPoint(px, py);
        assert(hit !== null, "elementFromPoint returned null");
        assert(
          !overlay!.contains(hit) && hit !== overlay,
          `.stage-overlay intercepts the modal layer (hit=${(hit as HTMLElement).className})`,
        );
        assert(
          hit === backdrop || backdrop.contains(hit),
          `hit at overlay center is not the modal layer (hit=${(hit as HTMLElement).className})`,
        );

        // a real click on the Cancel button must close the dialog
        const cancel = Array.from(backdrop.querySelectorAll<HTMLButtonElement>("button")).find(
          (b) => b.textContent?.trim() === "Cancel",
        );
        assert(cancel !== undefined, "no Cancel button in the modal");
        cancel!.click();
        await waitFor(
          () => document.querySelector(".modal-backdrop") === null,
          2000,
          "modal to close after Cancel click",
        );
      } finally {
        // Never leak an open dialog into later tests: its document-capture
        // Escape handler would swallow keys meant for the canvas overlay.
        // [data-close] routes through the dialog's close() (removes listeners).
        document
          .querySelector<HTMLButtonElement>(".modal-backdrop [data-close]")
          ?.click();
      }
      // generated media stores its label in `path`; Cancel must add nothing
      assert(session.project.media.every((m) => m.path !== "Solid #000000"), "Cancel added media");
      return "modal layer wins the hit-test over the stage overlay; real Cancel click closes it";
    });

    await test("canvas-overlay-drag", async () => {
      const overlay = document.querySelector<HTMLElement>(".stage-overlay");
      assert(overlay !== null, "no .stage-overlay mounted");
      // put the playhead inside the base clip on tracks[0]
      engine.seek(3);
      await sleep(150);
      const clip0 = () => session.project.timeline.tracks[0]!.clips[0]!;
      const x0 = clip0().transform!.x;
      const canvas = overlay!.parentElement as HTMLElement; // .preview__canvas
      const box = canvas.getBoundingClientRect();
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      const projW = session.project.timeline.width;
      const clientDx = 80; // px on screen
      const projDx = (clientDx * projW) / box.width; // project-space px dragged
      // `buttons` as a real mouse reports it: 1 while the primary is held (down
      // and every move), 0 on the up. A drag dispatched with buttons 0 is a
      // move with nothing held — the overlay's lost-pointer rule
      // (primaryReleased) only stays out of the way because it also sees 0 at
      // the down, so it never armed. Honest buttons are what make this the
      // drag a user makes, and keep that rule's own path exercised.
      const ev = (type: string, x: number, y: number, buttons: number) =>
        overlay!.dispatchEvent(
          new PointerEvent(type, { clientX: x, clientY: y, pointerId: 1, button: 0, buttons, bubbles: true }),
        );
      ev("pointerdown", cx, cy, 1);
      ev("pointermove", cx + clientDx / 2, cy, 1);
      ev("pointermove", cx + clientDx, cy, 1);
      ev("pointerup", cx + clientDx, cy, 0);
      const x1 = clip0().transform!.x;
      assert(
        Math.abs(x1 - x0 - projDx) < 1.5,
        `x moved ${(x1 - x0).toFixed(2)}, expected ~${projDx.toFixed(2)}`,
      );
      // exactly one history entry: one undo restores the original x
      assert(session.history.canUndo, "expected a history entry from the drag");
      session.undo();
      const x2 = clip0().transform!.x;
      assert(Math.abs(x2 - x0) < 1e-6, `undo did not restore x: ${x2} vs ${x0}`);
      engine.refresh();
      return `drag ${projDx.toFixed(1)}px = 1 history entry, undo restores`;
    });

    // A canvas drag still in flight when theater opens (F, or the button) is
    // dropped and REVERTED on the way in (theater.enter → overlay.cancelGesture):
    // the canvas becomes view-only, and a drag that survived the switch kept
    // editing the project from under it, invisibly, until its pointerup
    // committed the result. In-window theater (requestFullscreen needs a real
    // user gesture this harness cannot give). Estimated ~0.4 s.
    await test("theater-cancels-canvas-drag", async () => {
      const overlay = document.querySelector<HTMLElement>(".stage-overlay");
      const preview = document.querySelector<HTMLElement>(".editor__preview");
      const fsBtn = document.querySelector<HTMLButtonElement>("#tr-fullscreen");
      assert(overlay !== null && preview !== null && fsBtn !== null, "no .stage-overlay / .editor__preview / #tr-fullscreen");
      if (engine.playing) engine.pause();
      engine.seek(3);
      await sleep(150);
      const clip0 = () => session.project.timeline.tracks[0]!.clips[0]!;
      const x0 = clip0().transform!.x;
      // History is private; its depth is the one number that says whether a
      // commit happened, whatever earlier blocks left on the stack.
      const depth = (): number => (session.history as unknown as { undoStack: unknown[] }).undoStack.length;
      const depth0 = depth();
      const box = (overlay!.parentElement as HTMLElement).getBoundingClientRect();
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      const ev = (type: string, x: number, buttons: number): void => {
        overlay!.dispatchEvent(
          new PointerEvent(type, { clientX: x, clientY: cy, pointerId: 7, button: 0, buttons, bubbles: true }),
        );
      };
      const inTheater = (): boolean => preview!.classList.contains("theater");
      let xLive = x0;
      try {
        ev("pointerdown", cx, 1);
        ev("pointermove", cx + 40, 1);
        ev("pointermove", cx + 80, 1);
        xLive = clip0().transform!.x;
        // Precondition: without a live edit there is nothing to revert, and the
        // check below would pass for a theater that cancels nothing.
        assert(Math.abs(xLive - x0) > 1, `precondition: the drag did not move the clip live (x ${x0} → ${xLive})`);
        fsBtn!.click();
        await sleep(60);
        assert(inTheater(), "#tr-fullscreen did not open the in-window theater");
        const xIn = clip0().transform!.x;
        assert(
          Math.abs(xIn - x0) < 1e-6,
          `entering theater kept the live drag: x is ${xIn.toFixed(2)}, ${x0.toFixed(2)} before the drag (${xLive.toFixed(2)} mid-drag)`,
        );
        assert(depth() === depth0, `entering theater committed the drag (${depth() - depth0} new history entr${depth() - depth0 === 1 ? "y" : "ies"})`);
        // Out again; the same pointer goes on moving and finally comes up on
        // the overlay. The drag is dead: neither may edit or commit anything.
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await sleep(40);
        assert(!inTheater(), "Escape did not leave the theater");
        ev("pointermove", cx + 120, 1);
        ev("pointerup", cx + 120, 0);
        const xEnd = clip0().transform!.x;
        assert(Math.abs(xEnd - x0) < 1e-6, `the cancelled drag resumed after theater: x ${xEnd.toFixed(2)}, expected ${x0.toFixed(2)}`);
        assert(depth() === depth0, `the cancelled drag's pointerup committed (${depth() - depth0} new entr${depth() - depth0 === 1 ? "y" : "ies"})`);
        return `drag live (x ${x0.toFixed(1)} → ${xLive.toFixed(1)}) → theater: reverted to ${x0.toFixed(1)}, no history entry; after exit a move + pointerup changed nothing`;
      } finally {
        if (inTheater()) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          await sleep(40);
        }
        // A red run may have left a commit or a live edit: undo exactly what
        // this block added, then drop the drag and the selection.
        while (depth() > depth0) session.undo();
        overlay!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        engine.refresh();
      }
    });

    await test("crop-mode-cycle", async () => {
      const overlay = document.querySelector<HTMLElement>(".stage-overlay")!;
      engine.seek(3);
      await sleep(120);
      engine.play();
      await sleep(200);
      const canvas = overlay.parentElement as HTMLElement;
      const box = canvas.getBoundingClientRect();
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      overlay.dispatchEvent(new MouseEvent("dblclick", { clientX: cx, clientY: cy, bubbles: true }));
      await sleep(50);
      assert(
        document.querySelector(".crop-ghost.stage-overlay__ghost") !== null &&
          getComputedStyle(document.querySelector(".stage-overlay__ghost")!).display !== "none",
        "crop ghost not shown",
      );
      assert(!engine.playing, "entering crop mode should pause playback");
      // crop mode is modal: a Space keydown on the focused overlay must be
      // swallowed (stopPropagation) so the global play shortcut can't resume
      // playback behind the frozen crop chrome. Simulate that global handler on
      // the window bubble phase and assert it never fires.
      let globalSawSpace = false;
      const spy = (ev: KeyboardEvent): void => { if (ev.key === " ") globalSawSpace = true; };
      window.addEventListener("keydown", spy);
      overlay.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      window.removeEventListener("keydown", spy);
      await sleep(30);
      assert(!globalSawSpace, "Space leaked to window during crop mode (not swallowed)");
      assert(!engine.playing, "Space during crop mode must not resume playback");
      // Escape exits — chrome gone
      overlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await sleep(50);
      assert(
        getComputedStyle(document.querySelector(".stage-overlay__window")!).display === "none",
        "crop window still visible after Escape",
      );
      return "dblclick → ghost + paused; Escape → chrome gone";
    });

    await test("timeline-canvas-painted", () => {
      const canvas = document.querySelector<HTMLCanvasElement>(".timeline-canvas");
      assert(canvas !== null, "timeline canvas missing");
      const ctx = canvas!.getContext("2d")!;
      const { data } = ctx.getImageData(0, 0, canvas!.width, Math.min(canvas!.height, 300));
      const first = [data[0], data[1], data[2]];
      let diff = 0;
      for (let i = 0; i < data.length; i += 16) {
        if (
          Math.abs(data[i]! - first[0]!) > 12 ||
          Math.abs(data[i + 1]! - first[1]!) > 12 ||
          Math.abs(data[i + 2]! - first[2]!) > 12
        ) {
          diff++;
        }
      }
      assert(diff > 500, `canvas looks blank (diff=${diff})`);
      return `canvas has content (diff=${diff})`;
    });

    await test("timeline-panel-resize", async () => {
      // The timeline panel's height is the user's: dragged from the 6px divider
      // straddling its top border, clamped, and persisted ONCE on release.
      //
      // Everything below is measured off the RENDERED box, the canvas's own
      // backing store and the settings store — never off the inline style the
      // drag wrote. The failures this guards against are all "declared but never
      // landed": a height flex quietly caps, a canvas that keeps its old DPR
      // store behind a resized host, a persist that rides a promise nobody
      // awaited, and an abandoned drag that reverts the pixels but still writes.
      const { TIMELINE_HEIGHT_MAX, TIMELINE_HEIGHT_MIN } = await import("../core/types");
      const { PREVIEW_MIN_H } = await import("../editor/timeline/panel-size");
      const { settingsStore, updateSettings } = await import("../core/session");

      const panel = document.querySelector<HTMLElement>(".timeline-panel");
      assert(panel !== null, "no .timeline-panel");
      const handle = document.querySelector<HTMLElement>("#ed-tl-resize");
      assert(handle !== null, "no #ed-tl-resize divider");
      const main = document.querySelector<HTMLElement>(".editor__main");
      assert(main !== null, "no .editor__main");
      const host = document.querySelector<HTMLElement>("#ed-timeline");
      assert(host !== null, "no #ed-timeline lane host");
      const cvs = host!.querySelector<HTMLCanvasElement>(".timeline-canvas");
      assert(cvs !== null, "no .timeline-canvas");

      const styleBefore = panel!.style.height;
      const storedBefore = settingsStore.get().timelineHeight;

      // The rule, restated from the two exported CONSTANTS rather than from
      // panel-size.ts's own maxPanelHeight — otherwise this would assert the
      // implementation against itself. Read from the LIVE .editor__main box so
      // the block is honest on any window size.
      const mainH = main!.getBoundingClientRect().height;
      const maxH = Math.max(TIMELINE_HEIGHT_MIN, Math.min(TIMELINE_HEIGHT_MAX, mainH - PREVIEW_MIN_H));
      const maxExpect = Math.round(maxH);
      // The panel's bottom edge is the drag's anchor and is pinned to the bottom
      // of .editor__main, so it does not move while the panel grows.
      const bottom0 = panel!.getBoundingClientRect().bottom;

      // Two targets that coincide with NOTHING in this system: not the 280px
      // default/stylesheet height, not either bound, not the window-derived cap.
      const TARGET = 431;
      const MID_DRAG = 517;
      assert(
        TARGET > TIMELINE_HEIGHT_MIN && TARGET < maxExpect && MID_DRAG > TIMELINE_HEIGHT_MIN && MID_DRAG < maxExpect,
        `fixture heights ${TARGET}/${MID_DRAG} are not strictly inside (${TIMELINE_HEIGHT_MIN}, ${maxExpect}) — a clamp would hide a broken drag`,
      );

      const renderedH = (): number => panel!.getBoundingClientRect().height;
      const centreX = (): number => {
        const b = panel!.getBoundingClientRect();
        return b.left + b.width / 2;
      };
      // Pointer capture throws for a synthetic pointer, so the app catches it
      // and relies on move/up/cancel being registered ON THE HANDLE for the life
      // of the gesture. Dispatch every one of them there, exactly as it expects.
      const pev = (type: string, clientY: number): void => {
        handle!.dispatchEvent(
          new PointerEvent(type, {
            button: 0, pointerId: 7, clientX: centreX(), clientY, bubbles: true, cancelable: true,
          }),
        );
      };
      const dragTo = async (h: number, end: "up" | "escape"): Promise<void> => {
        pev("pointerdown", panel!.getBoundingClientRect().top);
        pev("pointermove", bottom0 - h);
        await sleep(80); // the apply is coalesced into a rAF
        if (end === "up") pev("pointerup", bottom0 - h);
        else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await sleep(80);
      };
      const storeExpect = (): number =>
        Math.round(Math.max(50, host!.getBoundingClientRect().height) * (window.devicePixelRatio || 1));
      const ctx2 = cvs!.getContext("2d")!;
      const paintedDiff = (): number => {
        const { data } = ctx2.getImageData(0, 0, cvs!.width, Math.min(cvs!.height, 300));
        const first = [data[0], data[1], data[2]];
        let d = 0;
        for (let i = 0; i < data.length; i += 16) {
          if (
            Math.abs(data[i]! - first[0]!) > 12 ||
            Math.abs(data[i + 1]! - first[1]!) > 12 ||
            Math.abs(data[i + 2]! - first[2]!) > 12
          ) {
            d++;
          }
        }
        return d;
      };

      try {
        // (a) REACHABLE. The divider is a 6px band centred on a border the stage
        // above and the transport below both touch, and it carries no z-index —
        // being positioned is the whole of its claim to the pixels. Ask the
        // renderer who is actually on top there, not whether it is displayed.
        {
          const b = panel!.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + b.width / 2, b.top);
          assert(hit !== null, "elementFromPoint at the panel's top edge returned null");
          assert(
            hit === handle,
            `divider is not the topmost element at the panel's top edge: elementFromPoint=${(hit as HTMLElement).id || (hit as HTMLElement).className}`,
          );
        }

        // (b) THE DRAG LANDS — in the box, in the backing store, and in pixels.
        await dragTo(TARGET, "up");
        const h1 = renderedH();
        assert(Math.abs(h1 - TARGET) < 1.5, `panel rendered ${h1.toFixed(2)}px after dragging to ${TARGET}`);
        await waitFor(
          () => cvs!.height === storeExpect(),
          3000,
          `the canvas backing store to follow the host (have ${cvs!.height}, want ${storeExpect()})`,
        );
        const diffAfter = await waitFor(
          () => { const d = paintedDiff(); return d > 500 ? d : null; },
          3000,
          "the timeline canvas to repaint into its new backing store",
        );

        // (c) PERSISTED, ONCE, ON RELEASE — and to the height that is on screen.
        await waitFor(
          () => settingsStore.get().timelineHeight === TARGET,
          3000,
          `timelineHeight to persist as ${TARGET} (have ${settingsStore.get().timelineHeight})`,
        );
        assert(
          Math.abs(settingsStore.get().timelineHeight - h1) < 1.5,
          `stored ${settingsStore.get().timelineHeight} disagrees with the rendered ${h1.toFixed(2)}`,
        );

        // (d) BOTH CLAMPS, against the live window.
        await dragTo(70, "up"); // far past the floor
        const hMin = renderedH();
        assert(
          Math.abs(hMin - TIMELINE_HEIGHT_MIN) < 1.5,
          `dragging past the floor rendered ${hMin.toFixed(2)}, expected exactly ${TIMELINE_HEIGHT_MIN}`,
        );
        await dragTo(maxExpect + 300, "up"); // far past the ceiling
        const hMax = renderedH();
        assert(
          Math.abs(hMax - maxExpect) < 1.5,
          `dragging past the ceiling rendered ${hMax.toFixed(2)}, expected exactly ${maxExpect} = min(${TIMELINE_HEIGHT_MAX}, ${mainH.toFixed(1)} − ${PREVIEW_MIN_H})`,
        );
        await waitFor(
          () => settingsStore.get().timelineHeight === maxExpect,
          3000,
          `the clamped ceiling to persist as ${maxExpect}`,
        );

        // (e) ESCAPE MID-DRAG reverts the pixels and writes nothing.
        const beforeEsc = renderedH();
        const storedEsc = settingsStore.get().timelineHeight;
        pev("pointerdown", panel!.getBoundingClientRect().top);
        pev("pointermove", bottom0 - MID_DRAG);
        await sleep(80);
        const midH = renderedH();
        assert(
          Math.abs(midH - MID_DRAG) < 1.5,
          `mid-drag height ${midH.toFixed(2)} did not track the pointer to ${MID_DRAG}`,
        );
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        await sleep(120);
        assert(
          Math.abs(renderedH() - beforeEsc) < 1.5,
          `Escape left the panel at ${renderedH().toFixed(2)}, expected the pre-drag ${beforeEsc.toFixed(2)}`,
        );
        // Long enough that a write issued on the abandoned drag would have landed.
        await sleep(250);
        assert(
          settingsStore.get().timelineHeight === storedEsc,
          `Escape persisted ${settingsStore.get().timelineHeight}; settings must still read ${storedEsc}`,
        );

        return `divider hit-topmost; drag→${h1.toFixed(0)}px rendered, canvas store ${cvs!.height}px @dpr ${window.devicePixelRatio}, repainted (diff=${diffAfter}), stored ${TARGET}; clamps ${TIMELINE_HEIGHT_MIN}/${maxExpect}; Escape at ${MID_DRAG}→${beforeEsc.toFixed(0)}px, settings untouched`;
      } finally {
        // Put the panel and the run's settings back exactly as they were —
        // the inline declaration verbatim, not the height it happened to render.
        panel!.style.height = styleBefore;
        try {
          await updateSettings({ timelineHeight: storedBefore });
        } catch {
          // A failed disk write must not mask a real failure above.
        }
      }
    });

    await test("bin-drop-autoscroll", async () => {
      // Dragging a bin row onto the timeline is a POINTER drag (pointerdown on
      // the row, then window-level move/up), not HTML5 dnd — and it used to
      // resolve its drop lane without ever scrolling, so a lane below the fold
      // was a lane a bin item could not reach, while an identical-looking drag
      // of a clip already on the timeline reached it fine.
      //
      // The fix drives createLaneAutoScroll from that gesture. What makes this
      // block a real test of it: the pointer PARKS. After the move that enters
      // the edge zone, nothing else is dispatched — the rAF loop and real frames
      // are the only thing that can carry the lanes up to it.
      const { addVideoTrack, findTrack } = await import("../core/project");
      const { RULER_H, laneLayout, laneScroll, maxLaneScroll, totalLanesHeight } =
        await import("../editor/timeline/render");
      const tl = (dev as unknown as {
        timeline: import("../editor/timeline/timeline").TimelineController;
      }).timeline;

      const host = document.querySelector<HTMLElement>("#ed-timeline");
      assert(host !== null, "no #ed-timeline lane host");
      const mediaList = document.querySelector<HTMLElement>("#media-list");
      assert(mediaList !== null, "no #media-list bin");

      const tracks0 = session.project.timeline.tracks;
      const lastTrack0 = tracks0[tracks0.length - 1]!;
      const targetId = lastTrack0.id;
      // A drop is refused on a lane of the wrong kind, so pick a bin item that
      // belongs on whatever the LAST lane is (addVideoTrack PREPENDS, so the
      // layers added below push this lane further down, never past it).
      const wantAudio = lastTrack0.kind === "audio";
      const dragMedia = session.project.media.find((mm) => (mm.kind === "audio") === wantAudio);
      assert(dragMedia !== undefined, `no ${wantAudio ? "audio" : "visual"} media in the bin for the last lane`);

      const added: string[] = [];
      let dropped = false;
      let scrolledTo = 0;
      let landedOn: string | null = null;
      let detail = "";
      try {
        tl.scrollLanesTo(0);
        const viewH = tl.view.height;
        // Enough layers that the last lane starts BELOW the viewport entirely:
        // one lane plus its gap is 64px at most, so 110px of overflow guarantees
        // it — "partly clipped" would not prove the drag can reach it.
        for (let i = 0; i < 24 && maxLaneScroll(session.project, viewH) < 110; i++) {
          session.commit((p) => {
            const r = addVideoTrack(p);
            added.push(r.trackId);
            return r.project;
          });
        }
        engine.refresh();
        tl.requestRender();
        await sleep(60);

        const maxScroll = maxLaneScroll(session.project, viewH);
        assert(maxScroll > 0, `lane stack does not overflow (total ${totalLanesHeight(session.project)} in ${viewH}) — nothing to auto-scroll`);
        assert(laneScroll() === 0, `precondition: lane scroll must start at 0, got ${laneScroll()}`);
        const lanes0 = laneLayout(session.project);
        const last0 = lanes0[lanes0.length - 1]!;
        assert(last0.track.id === targetId, "the last lane is not the track we targeted");
        // Copied out as a number, not held as a reference: laneLayout hands back
        // a CACHED array whose rects are refilled in place on every scroll, so
        // `last0.y` is a moving value, not a snapshot.
        const startY = last0.y;
        assert(
          startY >= viewH,
          `precondition: the target lane is already reachable at scroll 0 (y=${startY}, viewport ${viewH.toFixed(1)}) — the drag would pass without scrolling`,
        );

        // ---- the gesture ----
        // Queried HERE, not before the commits: the editor subscribes the bin to
        // the project store and rebuilds it with innerHTML, so every layer added
        // above detached whatever row we had looked up. A detached row still
        // answers closest(".media-row"), so the pointerdown would simply never
        // reach the delegated listener and the drag would silently not happen.
        const row = mediaList!.querySelector<HTMLElement>(`.media-row[data-id="${dragMedia!.id}"]`);
        assert(row !== null, `no bin row for media ${dragMedia!.id}`);
        assert(row!.isConnected, "the bin row is detached — pointerdown would not reach the bin's delegate");
        const rb = row!.getBoundingClientRect();
        const downX = rb.left + rb.width / 2;
        const downY = rb.top + rb.height / 2;
        row!.dispatchEvent(
          new PointerEvent("pointerdown", {
            button: 0, pointerId: 11, clientX: downX, clientY: downY, bubbles: true, cancelable: true,
          }),
        );
        const hb = host!.getBoundingClientRect();
        const parkX = hb.left + Math.min(220, hb.width / 2);
        // 8px above the host's bottom edge: 18px deep into the 26px auto-scroll
        // zone, and — once the stack is fully scrolled — inside the last lane's
        // band rather than the trailing 4px LANE_GAP below it.
        const parkY = hb.bottom - 8;
        const wmove = (x: number, y: number): void => {
          window.dispatchEvent(
            new PointerEvent("pointermove", { pointerId: 11, clientX: x, clientY: y, bubbles: true }),
          );
        };
        wmove(downX + 30, downY + 30); // cross the 4px drag threshold
        wmove(parkX, parkY); // enter the edge zone — and PARK. Nothing after this.

        // The guide must settle on the LAST lane, UNCLAMPED: setDropPreview
        // clips its tint to [RULER_H, viewport], so demanding top === lane.y and
        // height === lane.h is demanding the lane be wholly on screen — which it
        // can only be if the parked pointer really did drag the stack to it.
        let seen = "the guide never appeared at all";
        try {
          await waitFor(
            () => {
              const g = host!.querySelector<HTMLElement>(".tl-drop-guide");
              if (!g || g.style.display !== "block") {
                seen = g ? "guide hidden (wrong lane kind, or between lanes)" : "no guide element";
                return null;
              }
              const lanes = laneLayout(session.project);
              const last = lanes[lanes.length - 1]!;
              const el = g.firstElementChild as HTMLElement;
              const top = parseFloat(el.style.top);
              const h = parseFloat(el.style.height);
              seen = `guide top=${top} h=${h}; last lane y=${last.y} h=${last.h}`;
              return Math.abs(top - last.y) < 0.6 && Math.abs(h - last.h) < 0.6 ? el : null;
            },
            8000,
            "the drop guide to settle, unclipped, on the last lane",
          );
        } catch (e) {
          throw new Error(
            `${String(e)} — last seen: ${seen}; laneScroll=${laneScroll()} of max ${maxScroll}; ghost=${document.querySelector(".media-drag-ghost") !== null}`,
          );
        }

        scrolledTo = laneScroll();
        assert(scrolledTo > 0, "the lanes never scrolled — a parked pointer did not drive the loop");
        const lanes1 = laneLayout(session.project);
        const last1 = lanes1[lanes1.length - 1]!;
        assert(
          last1.y >= RULER_H - 0.5 && last1.y + last1.h <= viewH + 0.5,
          `the target lane is still not wholly in view (y=${last1.y}, h=${last1.h}, viewport ${viewH.toFixed(1)})`,
        );

        // ---- the drop ----
        const idsBefore = new Set<string>();
        for (const t of session.project.timeline.tracks) for (const c of t.clips) idsBefore.add(c.id);
        window.dispatchEvent(
          new PointerEvent("pointerup", { pointerId: 11, clientX: parkX, clientY: parkY, bubbles: true }),
        );
        await sleep(80);
        let newClipId = "";
        for (const t of session.project.timeline.tracks) {
          for (const c of t.clips) {
            if (!idsBefore.has(c.id)) {
              newClipId = c.id;
              landedOn = t.id;
            }
          }
        }
        // Set BEFORE asserting: a clip that landed on the wrong lane still has
        // to be undone, or the failure leaks into every block after this one.
        if (newClipId !== "") dropped = true;
        assert(newClipId !== "", "the drop committed no clip at all");
        assert(
          landedOn === targetId,
          `clip landed on track ${landedOn}, expected the last (auto-scrolled-to) track ${targetId}`,
        );
        assert(
          findTrack(session.project, targetId)!.clips.some((c) => c.id === newClipId),
          "the new clip is not on the target track",
        );

        detail = `${added.length} layers → ${totalLanesHeight(session.project)}px of lanes in a ${viewH.toFixed(0)}px viewport; last lane started at y=${startY} (offscreen), parked pointer auto-scrolled ${scrolledTo.toFixed(0)}/${maxScroll.toFixed(0)}px to y=${last1.y}; drop landed on the last track`;
      } finally {
        // The drag owns window listeners and a rAF loop; Escape is its cancel
        // path. Only reached when the block threw before pointerup.
        if (document.querySelector(".media-drag-ghost")) {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
          );
          await sleep(60);
        }
        // Undo exactly what THIS block committed, and only if it committed it.
        // An unconditional undo pops another block's history entry — that is not
        // hypothetical here, it is how a deleted marker once came back.
        if (dropped) session.undo();
        for (let i = 0; i < added.length; i++) session.undo();
        // the drop selected the new clip; drop that selection with the overlay's
        // own Escape so nothing downstream holds a dead clip id
        document.querySelector(".stage-overlay")?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );
        tl.scrollLanesTo(0);
        engine.refresh();
        tl.requestRender();
      }
      // Asserted AFTER the finally, never inside it: a throw from teardown would
      // replace whichever real failure sent us there.
      assert(
        session.project.timeline.tracks.length === tracks0.length,
        `teardown left ${session.project.timeline.tracks.length} tracks, started with ${tracks0.length}`,
      );
      return detail;
    });

    // Full-stack export: spec → Rust builder → ffmpeg → probe the output.
    await test("export-e2e", async () => {
      const project = session.project;
      const outPath = `${fixturesDir}\\..\\autotest-export.mp4`;
      const spec = {
        media: project.media,
        timeline: project.timeline,
        preset: {
          format: "mp4" as const,
          vcodec: "h264" as const,
          resolution: { w: 640, h: 360 },
          fps: 30,
          videoBitrate: "auto" as const,
          audioBitrate: "auto" as const,
          useHardware: false,
        },
        outPath,
      };
      const result = await runExportJob(spec, 60_000);
      if (!result.ok) throw new Error(result.detail);
      const info = await ipc.probeMedia(result.path);
      assert(info.vcodec === "h264", `vcodec=${info.vcodec}`);
      assert(info.width === 640 && info.height === 360, `${info.width}x${info.height}`);
      assert(Math.abs(info.duration - engine.duration()) < 0.6, `duration=${info.duration}`);
      assert(info.hasAudio, "expected audio stream");
      return `exported ${info.width}x${info.height} h264, ${info.duration.toFixed(2)}s, audio ok`;
    });

    // Full-stack v0.6 export: 2 stacked video layers + a windowed top clip with
    // x/opacity keyframes + a text generator → Rust builder → ffmpeg → probe.
    // Exercises overlay stacking, kf_expr (position + alphamerge), drawtext
    // textfile lifecycle, tail-pad.
    await test("export-v06-layers-keyframes-text", async () => {
      const p = session.project;
      const baseTrack = p.timeline.tracks.find((t) => t.kind === "video")!;
      const baseClip = baseTrack.clips[0];
      assert(!!baseClip, "need at least one base clip");
      // Dimensions come from the REAL measureText path, not a hand-written
      // literal. This fixture used to declare 640x360 — identical to the export
      // resolution below — which is exactly why it never caught GitHub issue #1:
      // the generator's alpha mask and its stream only have to agree when those
      // two numbers coincide, so matching them made a shipped crash invisible.
      // A measured text box will never equal the canvas, which is the point.
      const textGen = {
        type: "text" as const, text: "TAROTING 100%", fontFamily: "Arial" as const,
        sizePx: 96, color: "#ffffff", bold: true, italic: false,
      };
      const textBox = measureText(textGen);
      assert(
        textBox.width !== 640 || textBox.height !== 360,
        `fixture must not coincide with the export resolution (got ${textBox.width}x${textBox.height})`,
      );
      const textMedia = {
        id: "atx_text", path: "Text", size: 0, mtimeMs: 0, kind: "image" as const,
        duration: 0, hasAudio: false, width: textBox.width, height: textBox.height,
        generator: textGen,
      };
      const topClip = {
        id: "atx_top", mediaId: "atx_text", timelineStart: 0,
        srcIn: 0, srcOut: Math.min(2, baseClip!.srcOut - baseClip!.srcIn), speed: 1,
        transform: { rotate: 0 as const, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 },
        audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
        keyframes: {
          x: [{ t: 0, v: -100 }, { t: 2, v: 100 }],
          opacity: [{ t: 0, v: 0.2 }, { t: 2, v: 1 }],
        },
      };
      const topTrack = { id: "atx_vtop", kind: "video" as const, name: "V2", muted: false, clips: [topClip] };
      // tracks[0] is TOPMOST → unshift the overlay track above the existing prefix.
      const timeline = { ...p.timeline, tracks: [topTrack, ...p.timeline.tracks] };
      const outPath = `${fixturesDir}\\..\\autotest-export-v06.mp4`;
      const spec = {
        media: [...p.media, textMedia], timeline,
        preset: { format: "mp4" as const, vcodec: "h264" as const, resolution: { w: 640, h: 360 },
          fps: 30, videoBitrate: "auto" as const, audioBitrate: "auto" as const, useHardware: false },
        outPath,
      };
      const result = await runExportJob(spec, 60_000);
      if (!result.ok) throw new Error(result.detail);
      const info = await ipc.probeMedia(result.path);
      assert(info.vcodec === "h264", `vcodec=${info.vcodec}`);
      assert(info.width === 640 && info.height === 360, `${info.width}x${info.height}`);
      return `v0.6 layered+keyframed+text export ok: ${info.width}x${info.height} ${info.duration.toFixed(2)}s`;
    });

    // "error-report" (the v0.7.3 copy-out regression) lives in autotest-viewer.ts
    // now: it drives the REAL export dialog to a real ffmpeg failure, which
    // needs a scratch editor of its own rather than this run's main project.

    // LAST block on purpose: it navigates away from the editor, so nothing after
    // it could inherit a different route. Asserts the version is really PAINTED,
    // not just present in the DOM — an empty or zero-box label would be useless.
    //
    // The version lives ONLY in Settings > About now (the home badge is gone),
    // so the expected string has to come from somewhere other than the page:
    // `appVersion()` is the same source Settings renders from, which turns this
    // from "shows a version" into "shows the RIGHT version" — a label stuck on a
    // stale or hardcoded string would still pass a bare semver match.
    mainEditorPhase = false; // from here every block owns its own route
    await test("settings-version-visible", async () => {
      try {
        const expected = await appVersion();
        // "dev" (outside Tauri) or "unknown" (getVersion threw) mean the version
        // plumbing itself is broken — the label would then agree with a wrong
        // value, so check the source before comparing against it.
        assert(
          /^\d+\.\d+\.\d+/.test(expected),
          `appVersion() did not return a real version: "${expected}"`,
        );

        navigate({ view: "settings" });
        const about = await waitFor(
          () => {
            const el = Array.from(document.querySelectorAll<HTMLElement>(".settings__version"))
              .find((n) => n.textContent && n.textContent.includes(expected));
            return el ?? null;
          },
          10_000,
          "settings About version",
        );
        const shown = about.textContent!.trim();
        assert(
          /^Taroting \d+\.\d+\.\d+/.test(shown),
          `About version looks wrong: "${shown}"`,
        );
        assert(
          about.offsetParent !== null && about.getClientRects().length > 0,
          "About version is in the DOM but not rendered",
        );
        assert(
          getComputedStyle(about).userSelect === "text",
          "About version must be selectable so it can be quoted in a bug report",
        );
        return `"${shown}" matches appVersion() ${expected} in Settings > About`;
      } finally {
        // Leave the app on a neutral route even if an assertion threw, so a
        // failure here cannot park the harness inside Settings.
        navigate({ view: "home" });
      }
    });

    /* ---------------- shared colour measurement ----------------
     *
     * Every theme block below measures with THESE, not with a private copy. A
     * second, slightly different `parse` or `bgUnder` is how two blocks end up
     * disagreeing about the same pixel and one of them quietly stops testing
     * anything — and `bgUnder` in particular is the difference between a real
     * number and a meaningless one, so there is exactly one of it.
     */

    const root = document.documentElement;
    const tok = (name: string): string => getComputedStyle(root).getPropertyValue(name).trim();

    interface Rgba {
      rgb: number[];
      a: number;
    }
    /** A computed custom property comes back as rgb(...) or #rrggbb depending
     *  on how it was written, and a computed color/background-color as
     *  rgb()/rgba() — so everything is compared as parsed channels. */
    const parse = (s: string): Rgba => {
      const t = s.trim();
      if (t.startsWith("#")) {
        const b = t.slice(1);
        const h = b.length === 3 ? b.split("").map((c) => c + c).join("") : b;
        return { rgb: [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)), a: 1 };
      }
      const n = t.match(/-?[\d.]+/g);
      if (!n || n.length < 3) return { rgb: [0, 0, 0], a: 0 };
      return { rgb: n.slice(0, 3).map(Number), a: n.length > 3 ? Number(n[3]) : 1 };
    };
    const chan = (s: string): number[] => parse(s).rgb;
    /** The real WCAG 2.1 relative luminance, gamma-corrected — NOT a channel
     *  average. An earlier version of this block averaged channels, which
     *  measures nothing: it calls #0000ff and #808080 equally bright. */
    const lum = (c: number[]): number => {
      const f = (v: number): number => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const ratio = (a: number[], b: number[]): number => {
      const la = lum(a);
      const lb = lum(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    /** Same colour, allowing one channel step for a hex/rgb round trip. Any
     *  contrast clamp moves a colour very much further than that. */
    const same = (got: string, want: string): boolean => {
      const g = chan(got);
      const w = chan(want);
      return g.length === 3 && w.every((c, i) => Math.abs(c - g[i]!) <= 1);
    };
    /** The largest single-channel gap between two colours, in 0..255 steps.
     *  Contrast ratio is the right instrument for ink-on-surface and the wrong
     *  one for "are these two FILLS different": a 15% accent tint over its own
     *  track can be plainly visible and still measure 1.05:1, because the two
     *  differ mostly in hue. This is what "you can see that one is selected"
     *  actually reduces to for a flat fill. */
    const maxDelta = (a: number[], b: number[]): number =>
      Math.max(...a.map((v, i) => Math.abs(v - (b[i] ?? 0))));
    /** What a run of text is REALLY drawn on: walk up the tree compositing
     *  every translucent layer onto the first opaque one. Reading
     *  background-color off the text element alone returns rgba(0,0,0,0) on
     *  nearly every element in this app and would score a meaningless ratio. */
    const bgUnder = (el: HTMLElement): number[] => {
      const layers: Rgba[] = [];
      for (let n: HTMLElement | null = el; n; n = n.parentElement) {
        const p = parse(getComputedStyle(n).backgroundColor);
        if (p.a <= 0) continue;
        layers.push(p);
        if (p.a >= 0.999) break;
      }
      // Nothing opaque all the way to the root: the canvas underneath is white.
      let out =
        layers.length > 0 && layers[layers.length - 1]!.a >= 0.999
          ? layers.pop()!.rgb
          : [255, 255, 255];
      for (let i = layers.length - 1; i >= 0; i--) {
        const l = layers[i]!;
        out = out.map((v, k) => l.rgb[k]! * l.a + v * (1 - l.a));
      }
      return out;
    };

    // Custom theme: assert the tokens the whole app reads ACTUALLY change, not
    // that a setting was stored. A custom theme that persists but never repaints
    // would pass any state-level check while being completely broken.
    //
    // THE CONTRACT THIS PINS — colours are no longer clamped to contrast floors:
    //   1. background / accent / text land VERBATIM, however unreadable. The
    //      user's pick is the user's pick.
    //   2. --on-accent IS the background colour, so the ink on every accent
    //      surface is the user's base colour — the home brand mark above all.
    //   3. The surface ramp is still DERIVED (--bg-panel != --bg-app): "no
    //      clamping" must not have quietly become "no derivation".
    //   4. Settings > Appearance is the escape hatch, so someone who paints the
    //      app invisible can still get back and fix it. It and the colour picker
    //      it opens are the surfaces allowed to disobey the colours — but only
    //      when the colours have actually stopped working.
    //   5. That disobedience is CONDITIONAL (v0.7.5), and narrowly so.
    //      data-rescue-appearance is stamped only when --text-1 — the row
    //      labels, the unselected theme options and the picker's "Reset to
    //      default", i.e. the controls that get you back out — drops under
    //      CARD_RESCUE_RATIO against a surface the card paints it on. Quiet
    //      tiers do not count: a theme whose HINTS are unreadable keeps the
    //      user's colours, which is a cost the owner accepted to stop the card
    //      being rescued on ordinary themes. Both directions are painted and
    //      measured below, because a rescue that fires for everything and a
    //      rescue that fires for nothing pass exactly the same one-directional
    //      test.
    // 1 and 4 are deliberately opposites, and that tension IS the feature — so
    // both halves are asserted here, against the same live document.
    await test("custom-theme-applies", async () => {
      const { NAV_RESCUE_RATIO, settingsStore, updateSettings } = await import("../core/session");
      const before = settingsStore.get();
      assert(
        tok("--accent") !== "" && tok("--bg-app") !== "",
        "theme tokens must resolve before we start",
      );

      /* ---------------- fixtures ---------------- */

      // Nothing like either stock palette, so "it changed" cannot be satisfied
      // by a default leaking through — and TEXT is picked almost on top of the
      // BACKGROUND, which is the exact two-click route to an unreadable app that
      // the old code clamped away. Keeping it verbatim is now the contract.
      const BG = "#241a3d";
      const ACCENT = "#ff5fa2";
      const TEXT = "#3a2f55";
      // Fixture self-check. If someone ever "tidies" TEXT into a readable colour
      // the clamp regression below silently stops testing anything at all.
      const pickRatio = ratio(chan(TEXT), chan(BG));
      assert(
        pickRatio < 2,
        `fixture no longer triggers the old clamp: text is ${pickRatio.toFixed(2)}:1 on the background`,
      );
      // Background == accent == text: the app renders as one flat rectangle.
      // This is the state the Settings escape hatch exists for.
      const PATHO = "#3d1f6e";
      /** Body text on the one card that has to stay usable. WCAG 2.1 AA — below
       *  that, "you can still get back and fix it" is not a true statement. */
      const ESCAPE_FLOOR = 4.5;
      /** An UGLY but genuinely visible text on BG: 2.78:1, a WCAG failure for a
       *  UI component and still perfectly findable. The nav rescue must leave it
       *  completely alone. */
      const UGLY_TEXT = "#6a5f85";
      /** A theme that must keep the user's colours on the APPEARANCE CARD too,
       *  with room to spare: row labels 4.70:1, row hints 2.00:1 — low contrast,
       *  a WCAG failure, and entirely operable.
       *
       *  Kept alongside UGLY_TEXT rather than merged with it because the two
       *  bracket the rule from different distances. This one is comfortable
       *  (3.42:1 at its weakest gated pair); UGLY_TEXT is the uncomfortable one
       *  (2.09:1, hints gone at 1.37:1) that the card is nonetheless required to
       *  leave alone. A rule that only ever saw the comfortable case would not
       *  be pinned anywhere near where it actually sits. */
      const CALM_BG = "#3b3b46";
      const CALM_ACCENT = "#8a8ad0";
      const CALM_TEXT = "#b0b0c0";
      /** What a FIRED rescue has to deliver. The trigger is much lower (see
       *  NAV_RESCUE_RATIO — "you cannot see it at all"), but once it fires the
       *  gear is drawn from the fixed safe palette and has to be a properly
       *  visible control: WCAG 2.1 SC 1.4.11's UI-component floor. */
      const RESCUED_GEAR_FLOOR = 3;

      /** Open the colour picker on one of the three colour buttons and hand the
       *  popover to `check`.
       *
       *  It is opened by clicking the real button, so the dynamic import, the
       *  anchor wiring and the CSS gate are all exercised the way a user gets
       *  them — the picker is half of the recovery gesture ("Reset to default"
       *  lives in it) and is gated on the same attribute as the card, so a card
       *  that rescues while the popover does not is still a dead end.
       *
       *  Always closed again, through the real Done button, because the popover
       *  installs document-level capture listeners that only its own dismiss path
       *  removes. The bare remove() at the end is a last resort so a broken close
       *  cannot leak a popover into the next block. */
      const withPicker = async (
        role: string,
        check: (cp: HTMLElement) => void,
      ): Promise<void> => {
        const btn = await waitFor(
          () => document.querySelector<HTMLElement>(`#settings-color-${role}`),
          5_000,
          `the ${role} colour button`,
        );
        btn.click();
        try {
          const cp = await waitFor(
            () => document.querySelector<HTMLElement>(".cp"),
            5_000,
            "the colour picker popover",
          );
          // NOT offsetParent, unlike every other element in this block: .cp is
          // position:fixed, for which offsetParent is null even when the popover
          // is perfectly visible. Its own box and what hit-tests at its centre
          // are the honest questions here.
          const box = cp.getBoundingClientRect();
          assert(
            cp.getClientRects().length > 0 && box.width > 0 && box.height > 0,
            "the colour picker is in the DOM but has no box",
          );
          const hit = document.elementFromPoint(
            Math.round(box.left + box.width / 2),
            Math.round(box.top + box.height / 2),
          );
          assert(
            hit !== null && (hit === cp || cp.contains(hit)),
            "the colour picker is rendered but something else hit-tests at its centre",
          );
          check(cp);
        } finally {
          document.querySelector<HTMLElement>(".cp__done")?.click();
          for (let i = 0; i < 20 && document.querySelector(".cp"); i++) await sleep(50);
          document.querySelector(".cp")?.remove();
        }
      };

      /** The Appearance card and the two runs of text whose tiers decide whether
       *  it gets rescued: a row label (--text-1) and a row hint (--text-3, the
       *  faintest tier and the one the trigger is calibrated on). Re-queried on
       *  every use rather than captured once — each updateSettings notifies the
       *  settings store, which rebuilds these nodes underneath. Selected through
       *  `.settings__card--appearance`, the same class the CSS gate keys on. */
      const appearanceCard = async (): Promise<{ label: HTMLElement; hint: HTMLElement }> => {
        const themeOpt = await waitFor(
          () => document.querySelector<HTMLElement>('[data-theme-opt="custom"]'),
          10_000,
          "the theme control",
        );
        const box = themeOpt.closest<HTMLElement>(".settings__card--appearance");
        assert(box !== null, "the theme control must live inside the Appearance card");
        const label = box!.querySelector<HTMLElement>(".settings__row-label");
        const hint = box!.querySelector<HTMLElement>(".settings__hint");
        assert(
          label !== null && hint !== null,
          "the Appearance card must carry a row label and a row hint",
        );
        assert(
          label!.offsetParent !== null && label!.getClientRects().length > 0,
          "the Appearance card's row label is not rendered",
        );
        assert(
          hint!.offsetParent !== null && hint!.getClientRects().length > 0,
          "the Appearance card's row hint is not rendered",
        );
        return { label: label!, hint: hint! };
      };

      try {
        navigate({ view: "settings" });
        const seg = await waitFor(
          () => document.querySelector<HTMLElement>('[data-theme-opt="custom"]'),
          10_000,
          "Custom theme option",
        );
        seg.click();

        // Choosing Custom must expand the card — that is the owner-visible half.
        const area = await waitFor(
          () => document.querySelector<HTMLElement>(".settings__custom"),
          5_000,
          "expanded custom area",
        );
        assert(
          area.offsetParent !== null && area.getClientRects().length > 0,
          "custom area is in the DOM but not rendered",
        );
        assert(
          !!document.querySelector("#settings-color-background") &&
            !!document.querySelector("#settings-color-accent") &&
            !!document.querySelector("#settings-color-text"),
          "custom area must offer background, accent and text",
        );

        /* ---- 1. every pick lands verbatim ---- */

        await updateSettings({
          theme: "custom",
          customTheme: { background: BG, accent: ACCENT, text: TEXT },
        });
        await waitFor(
          () => (same(tok("--accent"), ACCENT) ? true : null),
          5_000,
          "--accent to repaint",
        );
        const accent = tok("--accent");
        const bg = tok("--bg-app");
        const text1 = tok("--text-1");
        assert(same(bg, BG), `--bg-app is not the chosen background: got ${bg}, want ${BG}`);
        assert(
          same(accent, ACCENT),
          `--accent is not the chosen accent: got ${accent}, want ${ACCENT}`,
        );
        // THE regression test for the behaviour change. This pick is ~1.3:1 on
        // its own background and the old code walked it out to 4.5:1. If any
        // form of clamping comes back, this is the assertion that says so.
        assert(
          same(text1, TEXT),
          `--text-1 was rewritten — clamping is back: got ${text1}, want ${TEXT}`,
        );

        /* ---- 2. --on-accent IS the background colour ---- */

        const onAccent = tok("--on-accent");
        assert(onAccent !== "", "--on-accent must always be set");
        assert(
          same(onAccent, BG),
          `--on-accent must be the background colour ${BG} (the brand-mark rule), got ${onAccent}`,
        );

        /* ---- 3. the surface ramp still derives ---- */

        const panel = tok("--bg-panel");
        assert(
          panel !== "" && !same(panel, bg),
          `--bg-panel must still be derived off --bg-app ${bg}, got ${panel}`,
        );

        /* ---- the brand mark, in really painted pixels ---- */

        // The owner asked for this one by name: the "T" is the base colour, its
        // tile is the accent. Assert the RENDERED element and not just the
        // tokens behind it — home.css could stop reading them tomorrow.
        navigate({ view: "home" });
        const mark = await waitFor(
          () => document.querySelector<HTMLElement>(".home__brand-mark"),
          10_000,
          "home brand mark",
        );
        assert(
          mark.offsetParent !== null && mark.getClientRects().length > 0,
          "brand mark is in the DOM but not rendered",
        );
        const markCs = getComputedStyle(mark);
        assert(
          same(markCs.backgroundColor, ACCENT),
          `brand mark tile is ${markCs.backgroundColor}, want the accent ${ACCENT}`,
        );
        assert(
          same(markCs.color, BG),
          `the brand "T" is ${markCs.color}, want the background colour ${BG}`,
        );

        /* ---- 4. the escape hatch ---- */

        await updateSettings({
          theme: "custom",
          customTheme: { background: PATHO, accent: PATHO, text: PATHO },
        });
        // This also proves the theme repaints while ALREADY on custom, which is
        // the harder case — which is why nothing above compares against the
        // pre-test baseline (a previous run's leftovers could equal it).
        await waitFor(
          () => (same(tok("--bg-app"), PATHO) ? true : null),
          5_000,
          "pathological theme to paint",
        );
        assert(
          same(tok("--accent"), PATHO) && same(tok("--text-1"), PATHO),
          `the pathological pick was rewritten: accent ${tok("--accent")}, text ${tok("--text-1")}`,
        );

        navigate({ view: "settings" });
        const opt = await waitFor(
          () => document.querySelector<HTMLElement>('[data-theme-opt="custom"]'),
          10_000,
          "theme control under the pathological theme",
        );
        const card = opt.closest<HTMLElement>(".settings__card, .card");
        assert(card !== null, "the theme control must live inside a Settings card");
        assert(
          card!.offsetParent !== null && card!.getClientRects().length > 0,
          "the Appearance card is in the DOM but not rendered",
        );
        assert(
          opt.offsetParent !== null && opt.getClientRects().length > 0,
          "the theme control is not rendered — there would be no way back",
        );
        const row = await waitFor(
          () => document.querySelector<HTMLElement>("#settings-color-background"),
          5_000,
          "background colour row",
        );
        assert(
          row.offsetParent !== null && row.getClientRects().length > 0,
          "the background colour row is not rendered — the bad colour cannot be changed",
        );

        // The escape hatch is CONDITIONAL since v0.7.5, so the flag is asserted
        // before anything it produces. Under PATHO every tier of this card is
        // collapsed (the weakest measures 1.03:1), so if this attribute is not
        // stamped the card below is being read in the user's own colours and the
        // ratio that follows would be measuring an accident.
        assert(
          root.dataset.rescueAppearance === "1",
          `every tier of the Appearance card is gone under ${PATHO} but data-rescue-appearance was not stamped — there is no way back`,
        );

        // Measured, not assumed. The row label re-resolves `color: var(--text-1)`
        // at its own position in the tree, so a card-scoped override shows up
        // here while the root token stays the user's (unreadable) pick — which
        // is why this reads the label and not the card's inherited colour.
        const label = card!.querySelector<HTMLElement>(".settings__row-label");
        assert(label !== null, "the Appearance card must have a readable row label");
        const labelRatio = ratio(chan(getComputedStyle(label!).color), bgUnder(label!));
        assert(
          labelRatio >= ESCAPE_FLOOR,
          `Appearance card text is only ${labelRatio.toFixed(2)}:1 on its own background — the escape hatch does not work`,
        );
        // …and it really is the fixed palette doing that, not a lucky pick: the
        // ink must be the published --safe-text-1 and not the user's --text-1.
        assert(
          same(getComputedStyle(label!).color, tok("--safe-text-1")) &&
            !same(getComputedStyle(label!).color, PATHO),
          `the rescued label is drawn in ${getComputedStyle(label!).color}, not the escape-hatch ink ${tok("--safe-text-1")}`,
        );
        const optRatio = ratio(chan(getComputedStyle(opt).color), bgUnder(opt));
        const rowRatio = ratio(chan(getComputedStyle(row).color), bgUnder(row));

        // The SELECTED theme option, asserted rather than reported — this is the
        // number that settles what the trigger's segment term should measure.
        //
        // It has TWO legitimate painted states, and which one this reads depends
        // on where the pointer happens to be sitting, which the harness does not
        // control (it clicks by dispatching events, it never moves the mouse).
        // At rest the option sits on the segmented control's BARE track:
        // `.settings__segmented .btn { background: transparent }` is two classes
        // to `.btn--on`'s one, so no --accent-dim fill lands. Under the pointer
        // it does land, because `.settings__segmented .btn--on:hover` ties
        // `.settings__segmented .btn:hover` at (0,3,0) and wins on source order.
        // The two differ by about a ratio point.
        //
        // So both predictions are computed and the measurement has to match ONE
        // of them. Matching neither means the ink or the surface is something
        // this model does not know about — and needsAppearanceRescue takes the
        // minimum of exactly these two, so a surface it does not know about is a
        // trigger measuring the wrong thing. Derived from the live tokens rather
        // than hardcoded, so a palette retune moves prediction and measurement
        // together.
        const dim = parse(tok("--safe-accent-dim"));
        const track = chan(tok("--safe-input"));
        const hoveredFill = track.map((v2, i) => dim.rgb[i]! * dim.a + v2 * (1 - dim.a));
        const segAtRest = ratio(chan(tok("--safe-accent-strong")), track);
        const segHovered = ratio(chan(tok("--safe-accent-strong")), hoveredFill);
        const segState =
          Math.abs(optRatio - segAtRest) < 0.05
            ? "at rest"
            : Math.abs(optRatio - segHovered) < 0.05
              ? "hovered"
              : "neither";
        assert(
          segState !== "neither",
          `the selected theme option measures ${optRatio.toFixed(2)}:1, which is neither its resting track (${segAtRest.toFixed(2)}:1) nor its hovered fill (${segHovered.toFixed(2)}:1) — the segmented control's cascade changed, and the rescue trigger measures the wrong surface now`,
        );
        // Whichever state it is in, it has to be a control the user can read:
        // the whole point of the segment tier is "which theme is active".
        assert(
          optRatio >= ESCAPE_FLOOR,
          `the selected theme option is only ${optRatio.toFixed(2)}:1 — the user cannot see which theme is active`,
        );

        // The second half of the same gesture. A readable card that opens an
        // unreadable "Reset to default" is the same dead end, and the popover is
        // a separate selector under the same flag — so it is opened for real and
        // measured, rather than assumed to follow.
        let resetRatio = 0;
        await withPicker("background", (cp) => {
          const cpBg = getComputedStyle(cp).backgroundColor;
          assert(
            same(cpBg, tok("--safe-raised")),
            `the picker popover is painted ${cpBg}, not the escape-hatch surface ${tok("--safe-raised")}`,
          );
          assert(
            !same(cpBg, tok("--bg-raised")),
            `the picker popover is still on the user's own surface ${tok("--bg-raised")} under ${PATHO}`,
          );
          const reset = cp.querySelector<HTMLElement>(".cp__reset");
          assert(reset !== null, 'the picker must offer "Reset to default"');
          assert(
            reset!.getClientRects().length > 0,
            '"Reset to default" is in the DOM but not rendered',
          );
          resetRatio = ratio(chan(getComputedStyle(reset!).color), bgUnder(reset!));
          assert(
            resetRatio >= ESCAPE_FLOOR,
            `"Reset to default" is only ${resetRatio.toFixed(2)}:1 on the popover — the last way back is unreadable`,
          );
        });

        /* ---- 5. the way IN to that card ---- */

        // A readable Appearance card is worth nothing if the control that
        // reaches it is invisible, and on home that control is one ghost icon
        // button whose only ink is a 1.33 px --text-1 stroke on --bg-app. Under
        // PATHO (still active) that stroke is the background, so the rescue has
        // to have fired. Asserted on the PAINTED result: what actually hit-tests
        // at the button's centre, and the ratio of the ink really being drawn
        // against the surface really behind it — a `display` check would have
        // passed here even when the theme erased the thing.
        navigate({ view: "home" });
        const gear = await waitFor(
          () => document.querySelector<HTMLElement>("#home-settings"),
          10_000,
          "home Settings gear under the pathological theme",
        );
        assert(
          root.dataset.rescueNav === "1",
          `the gear is invisible under ${PATHO} but data-rescue-nav was not stamped`,
        );
        assert(
          gear.offsetParent !== null && gear.getClientRects().length > 0,
          "the Settings gear is in the DOM but not rendered — there is no way into Settings",
        );
        /** Whatever the compositor says is on top at the middle of the button.
         *  The icon <svg> is a legitimate answer (only the transport and theater
         *  bars make their glyphs pointer-transparent); anything OUTSIDE the
         *  button is not — that would be a click landing somewhere else. */
        const hitsGear = (): boolean => {
          const r = gear.getBoundingClientRect();
          const hit = document.elementFromPoint(
            Math.round(r.left + r.width / 2),
            Math.round(r.top + r.height / 2),
          );
          return hit !== null && (hit === gear || gear.contains(hit));
        };
        assert(hitsGear(), "the Settings gear is rendered but not hit-testable at its own centre");
        const gearRatio = ratio(chan(getComputedStyle(gear).color), bgUnder(gear));
        assert(
          gearRatio >= RESCUED_GEAR_FLOOR,
          `the rescued gear is only ${gearRatio.toFixed(2)}:1 on what is behind it — it is not a visible control`,
        );

        // …and the other direction, which is the harder promise: an ugly,
        // WCAG-failing, but VISIBLE theme must be left exactly as picked. If
        // this ever fires the feature has become contrast clamping.
        await updateSettings({
          theme: "custom",
          customTheme: { background: BG, accent: ACCENT, text: UGLY_TEXT },
        });
        await waitFor(
          () => (same(tok("--text-1"), UGLY_TEXT) ? true : null),
          5_000,
          "the ugly-but-visible theme to paint",
        );
        const uglyRatio = ratio(chan(UGLY_TEXT), chan(BG));
        assert(
          uglyRatio > NAV_RESCUE_RATIO && uglyRatio < RESCUED_GEAR_FLOOR,
          `fixture no longer tests anything: ${uglyRatio.toFixed(2)}:1 is not "ugly but visible"`,
        );
        assert(
          root.dataset.rescueNav === undefined,
          `the gear is visible at ${uglyRatio.toFixed(2)}:1 and was restyled anyway — that is clamping`,
        );
        assert(
          same(getComputedStyle(gear).color, UGLY_TEXT),
          `the gear is drawn in ${getComputedStyle(gear).color}, not the user's own text colour ${UGLY_TEXT}`,
        );
        assert(hitsGear(), "the Settings gear stopped hit-testing under a normal custom theme");

        /* ---- 6. the card keeps the user's colours unless it is truly gone ---- */

        // THE ACCEPTED TRADE, in painted pixels. #6a5f85 used to be the case
        // that PROVED the card rescue was its own decision: 2.78:1 on --bg-app
        // so the gear was left alone, 1.37:1 on the card's hint tier so the card
        // was rescued. The owner reversed that. The card is now gated on
        // --text-1 only — the row labels, the unselected theme options and the
        // picker's "Reset to default", i.e. exactly the controls that get you
        // back out — so a theme whose HINTS have gone keeps the user's colours.
        //
        // The cost is asserted rather than glossed: the label here is genuinely
        // below the body-text bar, and the hint below it is worse. What has to
        // hold is that the route out still clears the trigger.
        assert(
          root.dataset.rescueAppearance === undefined,
          `the card was rescued at ${UGLY_TEXT}, whose labels read at 2.62:1 — the gate has been widened back past --text-1 and the over-fire is back`,
        );
        navigate({ view: "settings" });
        const uglyCard = await appearanceCard();
        assert(
          same(getComputedStyle(uglyCard.label).color, UGLY_TEXT),
          `the card's label is ${getComputedStyle(uglyCard.label).color}, not the user's own ${UGLY_TEXT}`,
        );
        const uglyCardRatio = ratio(
          chan(getComputedStyle(uglyCard.label).color),
          bgUnder(uglyCard.label),
        );
        const uglyHintRatio = ratio(
          chan(getComputedStyle(uglyCard.hint).color),
          bgUnder(uglyCard.hint),
        );
        // Fixture self-check AND the statement of the trade: the label is under
        // the escape floor and still well clear of the trigger, and the hint is
        // worse than the label. If the label ever climbs past 4.5 this theme has
        // stopped being the uncomfortable case it is kept for.
        assert(
          uglyCardRatio < ESCAPE_FLOOR && uglyCardRatio > NAV_RESCUE_RATIO,
          `fixture drifted: the card's label is ${uglyCardRatio.toFixed(2)}:1, no longer "poor but a working way out"`,
        );
        assert(
          uglyHintRatio < uglyCardRatio,
          `the hint (${uglyHintRatio.toFixed(2)}:1) should be fainter than the label (${uglyCardRatio.toFixed(2)}:1)`,
        );
        // The control that actually undoes the theme, on the surface it is
        // really painted on. Deliberately the UNSELECTED "Dark" option and not
        // the selected one: clicking it is the escape, its ink is --text-1 on
        // the segmented track, and that pair is in the gate. (The SELECTED
        // option is --accent-strong and is no longer gated at all — losing it
        // costs you the marker saying which theme is live, not the way out.)
        // Re-queried rather than reusing the reference from section 4, which
        // several re-renders ago stopped being attached to this document.
        const escapeOpt = await waitFor(
          () => document.querySelector<HTMLElement>('[data-theme-opt="dark"]'),
          5_000,
          "the Dark theme option",
        );
        assert(
          escapeOpt.offsetParent !== null && escapeOpt.getClientRects().length > 0,
          "the Dark option is not rendered — there is no way to undo the theme",
        );
        const escapeRatio = ratio(chan(getComputedStyle(escapeOpt).color), bgUnder(escapeOpt));
        assert(
          escapeRatio > NAV_RESCUE_RATIO,
          `the way out reads ${escapeRatio.toFixed(2)}:1 under ${UGLY_TEXT} and the card was not rescued`,
        );

        // …and the other direction for the CARD, which is the promise this
        // release actually added: a theme whose faintest tier is merely poor
        // keeps the user's own colours on the one screen they were chosen from.
        // Before v0.7.5 this card was rescued unconditionally, so a permanently
        // mismatched panel sat in the middle of an app somebody had deliberately
        // coloured. If this half ever fires, that is back.
        await updateSettings({
          theme: "custom",
          customTheme: { background: CALM_BG, accent: CALM_ACCENT, text: CALM_TEXT },
        });
        await waitFor(
          () => (same(tok("--text-1"), CALM_TEXT) ? true : null),
          5_000,
          "the ugly-but-usable theme to paint",
        );
        const calm = await appearanceCard();
        assert(
          root.dataset.rescueAppearance === undefined,
          "the Appearance card was overridden for a theme it can be read in — that is clamping",
        );
        assert(
          root.dataset.rescueNav === undefined && root.dataset.rescueChrome === undefined,
          "a readable theme stamped a nav rescue",
        );
        // The card is really in the user's ink, not merely un-stamped: the row
        // label must compute to the exact pick, and NOT to the safe palette's
        // --safe-text-1, which is still published on the root the whole time.
        const calmLabelColor = getComputedStyle(calm.label).color;
        assert(
          same(calmLabelColor, CALM_TEXT),
          `the card's label is ${calmLabelColor}, not the user's own text colour ${CALM_TEXT}`,
        );
        assert(
          !same(calmLabelColor, tok("--safe-text-1")),
          `the card is still painted from the escape-hatch palette ${tok("--safe-text-1")}`,
        );
        const calmLabelRatio = ratio(chan(calmLabelColor), bgUnder(calm.label));
        const calmHintRatio = ratio(chan(getComputedStyle(calm.hint).color), bgUnder(calm.hint));
        // Fixture self-check, on the painted pixels rather than on the hex: the
        // label has to be comfortably readable and the HINT has to be genuinely
        // poor — a WCAG failure that is still above the trigger. If either drifts
        // this case stops being "ugly but usable" and stops testing anything.
        assert(
          calmLabelRatio > 4 && calmLabelRatio < 6,
          `fixture drifted: the card's label is ${calmLabelRatio.toFixed(2)}:1, not the ~4.7:1 this case is about`,
        );
        assert(
          calmHintRatio > NAV_RESCUE_RATIO && calmHintRatio < 3,
          `fixture drifted: the card's hint is ${calmHintRatio.toFixed(2)}:1, which is no longer "poor but above the line"`,
        );
        // The picker follows the same flag in this direction too — it is a
        // separate selector, so "the card kept the user's colours" says nothing
        // about the popover until the popover is opened and measured.
        await withPicker("text", (cp) => {
          const cpBg = getComputedStyle(cp).backgroundColor;
          assert(
            same(cpBg, tok("--bg-raised")),
            `the picker is painted ${cpBg}, not the user's own surface ${tok("--bg-raised")}`,
          );
          assert(
            !same(cpBg, tok("--safe-raised")),
            `the picker fell back to the escape-hatch surface ${tok("--safe-raised")} for a readable theme`,
          );
        });

        return `verbatim bg ${bg} / accent ${accent} / text ${text1} (${pickRatio.toFixed(2)}:1, unclamped), on-accent ${onAccent} == bg, panel ${panel} derived; card rescue fired on ${PATHO}: label ${labelRatio.toFixed(2)}:1 (theme btn ${optRatio.toFixed(2)}:1 ${segState}, predicted ${segAtRest.toFixed(2)}:1 at rest / ${segHovered.toFixed(2)}:1 hovered; colour btn ${rowRatio.toFixed(2)}:1), picker Reset ${resetRatio.toFixed(2)}:1; nav rescue fired on ${PATHO}: gear hit-tests at ${gearRatio.toFixed(2)}:1, and stayed OFF at ${uglyRatio.toFixed(2)}:1; BOTH flags stayed off on ${UGLY_TEXT} too — card in the user's own ink at label ${uglyCardRatio.toFixed(2)}:1 / hint ${uglyHintRatio.toFixed(2)}:1, way out ${escapeRatio.toFixed(2)}:1 (the accepted trade: hints unreadable, escape intact) — and on ${CALM_TEXT}: label ${calmLabelRatio.toFixed(2)}:1, hint ${calmHintRatio.toFixed(2)}:1`;
      } finally {
        // Never leak an open colour picker into a later block: it holds
        // document-level capture listeners for pointerdown and Escape, and a
        // dismiss firing later would commit a colour long after this block
        // finished. Closed through its own Done button so those listeners are
        // really released — the remove() only catches a popover that arrived
        // after the wait for it had already given up.
        for (const cp of Array.from(document.querySelectorAll<HTMLElement>(".cp"))) {
          cp.querySelector<HTMLElement>(".cp__done")?.click();
          cp.remove();
        }
        // Never leave the run's theme changed by this block (the run has its own
        // isolated settings, but every later block reads them) — and nothing
        // clamps any more, so a leaked pathological theme would leave the app
        // genuinely unusable. The repaint inside updateSettings is synchronous;
        // the await is only so the restore is the LAST write to settings.json.
        try {
          await updateSettings({ theme: before.theme, customTheme: before.customTheme });
        } catch {
          // The repaint already happened. A failed disk write must not mask the
          // assertion failure that sent us here.
        }
        navigate({ view: "home" });
      }
    });

    /* ---------------- settings across a navigation round trip ----------------
     *
     * WHY THIS EXISTS, and what it is for. The owner set a custom theme, went
     * home, came back to Settings, and the colour swatches were EMPTY — the hex
     * captions beside them still correct. Reported twice. 708 TS tests, 173 Rust
     * tests and thirty E2E blocks saw none of it, and the reason is exactly one
     * gap: not one of them ever left the Settings screen and came back.
     * `custom-theme-applies` above sets a theme and measures what it paints, but
     * it measures the screen it is standing on. Nothing anywhere asserted that
     * what is RENDERED after a re-mount still equals what is STORED.
     *
     * So the two blocks below do only that, and they compare three things that
     * have to agree WITH EACH OTHER rather than each with a constant:
     *
     *   swatch   the COMPUTED background-color of .settings__color-swatch.
     *            Deliberately not the style attribute (that is the string we
     *            wrote, which reads perfectly on a swatch the compositor is
     *            drawing nothing for) and not innerHTML (that is markup, not
     *            paint). The reported symptom is rgba(0, 0, 0, 0) here.
     *   caption  the .mono hex beside it — which in the report was RIGHT, which
     *            is precisely why a one-sided assertion would have shipped past
     *            this bug without a murmur.
     *   store    settingsStore.get().customTheme, what the app believes.
     *
     * …plus a fourth read that is not in the DOM at all: settings.json, through
     * the same ipc the app uses. A theme that repaints and is never written is
     * the other half of what the owner described, and it is invisible until the
     * next launch.
     *
     * WHAT THESE BLOCKS CANNOT DO, stated up front so nobody trusts them for it.
     * The original fault was Tauri's CSP refusing the swatch's inline `style`
     * ATTRIBUTE in a PACKAGED build — see the long note above `colorRow` in
     * settings/settings.ts. This harness runs against Vite's dev server, which
     * Tauri never rewrites, so an inline style attribute is honoured here and the
     * original defect is not reproducible in the E2E at all, by these blocks or
     * by any others. That invariant ("no colour reaches a swatch through the
     * markup") is a property of the emitted string and belongs in a unit test
     * against the now-exported, pure `colorRow`.
     *
     * What IS pinned here is the shape the fix left behind, which is the part
     * that regresses in dev exactly as it would in a shipped build: the swatch is
     * emitted empty and filled from the store on EVERY render, so dropping that
     * repaint — the single most likely way this bug comes back — leaves an empty
     * swatch beside a correct caption in dev too, and section 4 below proves that
     * is what these assertions go red on.
     */

    const THEME_ROLES = ["background", "accent", "text"] as const;
    type ThemeRole = (typeof THEME_ROLES)[number];

    /** The picks both round-trip blocks use.
     *
     *  A plum background, a mint accent and a cream text: pairwise MILES apart
     *  in every channel, and that is the whole point. If any two coincided, a
     *  swatch painted from the wrong role would still look correct — this
     *  project's documented way of making a bug invisible — so the fixture
     *  self-check below refuses to let anyone quietly tidy them together.
     *
     *  (Nothing here needs to be checked against DEFAULT_CUSTOM_THEME: `same`
     *  allows one channel step, so a default leaking through already fails the
     *  exact-match assertions. What those CANNOT catch is one role standing in
     *  for another, which is what the pairwise check covers.)
     *
     *  Chosen so no rescue flag fires — see the assertions in
     *  `checkSelectedSegment` — because a rescued Appearance card is painted
     *  from the fixed --safe-* palette, and every prediction below is read off
     *  the user's own tokens. */
    const TRIP: Record<ThemeRole, string> = {
      background: "#2a1420",
      accent: "#4fd6a8",
      text: "#f0e3c8",
    };

    /** One channel step: a hex/rgb round trip, and nothing else. */
    const SEG_SAME = 1;
    /** How far apart the selected segment's fill and an unselected one have to
     *  be before the control is telling the user anything. TRIP measures ~28
     *  steps at rest and ~21 under the pointer, so this is a floor with real
     *  room under it rather than a restatement of the measurement. */
    const SEG_FILL_MIN_DELTA = 10;

    const need = <T extends HTMLElement>(sel: string): T => {
      const el = document.querySelector<T>(sel);
      assert(el !== null, `expected ${sel} to be in the document and it is not`);
      return el!;
    };

    /** The three-way agreement, on whatever Settings is showing RIGHT NOW.
     *  Everything is re-queried, never captured: each settings write notifies
     *  the store, which rebuilds these nodes underneath. Throws on the first
     *  disagreement; returns what it measured so the report carries the values
     *  and not the word "ok". */
    const checkRows = (
      want: Record<ThemeRole, string>,
      stored: Record<ThemeRole, string>,
      where: string,
    ): string => {
      const parts: string[] = [];
      for (const role of THEME_ROLES) {
        const btn = document.querySelector<HTMLElement>(`#settings-color-${role}`);
        assert(btn !== null, `${where}: the ${role} colour row is not in the DOM at all`);
        assert(
          btn!.offsetParent !== null && btn!.getClientRects().length > 0,
          `${where}: the ${role} colour row is in the DOM but not rendered`,
        );
        const swatch = btn!.querySelector<HTMLElement>(".settings__color-swatch");
        const caption = btn!.querySelector<HTMLElement>(".mono");
        assert(
          swatch !== null && caption !== null,
          `${where}: the ${role} row lost its swatch or its hex caption`,
        );
        const box = swatch!.getBoundingClientRect();
        assert(
          swatch!.offsetParent !== null && box.width > 0 && box.height > 0,
          `${where}: the ${role} swatch has no box — there is nothing to paint`,
        );
        // THE WAVE-2 GEOMETRY, pinned from the rendered style, not the
        // stylesheet text. Measured in the packaged build (2026-08-12): a 16px
        // chip with a 1px --border-strong border inside its border-box was
        // 28-31% ring by area and its spatial mean landed exactly on
        // --bg-panel, so every pick read as card chrome. The fix is a 20px
        // face with ZERO border and the hairline OUTSIDE the box via
        // box-shadow spread. Each assertion here fails for exactly one way of
        // undoing that.
        const chip = getComputedStyle(swatch!);
        assert(
          Math.round(box.width) === 20 && Math.round(box.height) === 20,
          `${where}: the ${role} swatch face is ${box.width}x${box.height}, not 20x20`,
        );
        assert(
          chip.borderTopWidth === "0px",
          `${where}: the ${role} swatch has a ${chip.borderTopWidth} border back INSIDE its face — that ring was measured at 28-31% of the chip's pixels`,
        );
        assert(
          /rgba\(\d+, \d+, \d+, 0\.\d+\).* 0px 0px 0px 1px|0px 0px 0px 1px.*rgba\(\d+, \d+, \d+, 0\.\d+\)/.test(
            chip.boxShadow,
          ),
          `${where}: the ${role} swatch's outside hairline is gone or opaque — computed box-shadow is "${chip.boxShadow}", expected a 1px translucent spread ring (--swatch-ring)`,
        );
        const painted = getComputedStyle(swatch!).backgroundColor;
        const alpha = parse(painted).a;
        // THE REPORTED SYMPTOM, called by its name so the report says it.
        assert(
          alpha >= 0.999,
          `${where}: the ${role} swatch is EMPTY — its computed background-color is ${painted}. This is the bug that was reported twice.`,
        );
        assert(
          same(painted, want[role]),
          `${where}: the ${role} swatch is painted ${painted}, not the pick ${want[role]}`,
        );
        const shown = (caption!.textContent ?? "").trim().toLowerCase();
        assert(
          shown === want[role],
          `${where}: the ${role} caption reads "${shown}", not the pick ${want[role]}`,
        );
        const held = (stored[role] ?? "").trim().toLowerCase();
        assert(
          held === want[role],
          `${where}: the store holds ${role} ${held || "(nothing)"}, not the pick ${want[role]}`,
        );
        // …and now the three against EACH OTHER. The reported state is a right
        // caption beside a wrong swatch, so agreeing with a constant is not the
        // same question and would not have caught it.
        assert(
          same(painted, shown) && shown === held,
          `${where}: the ${role} row disagrees with itself — swatch ${painted}, caption ${shown}, store ${held}`,
        );
        // The fourth copy of the same value, and the only one a screen-reader
        // user gets: the swatch is decorative to them, the label is the colour.
        const aria = (btn!.getAttribute("aria-label") ?? "").toLowerCase();
        assert(
          aria.includes(want[role]),
          `${where}: the ${role} button's accessible name is "${aria}", which never mentions ${want[role]}`,
        );
        // Really on screen and really on top. A swatch sitting behind a sibling
        // measures perfectly and shows the user nothing.
        const hit = document.elementFromPoint(
          Math.round(box.left + box.width / 2),
          Math.round(box.top + box.height / 2),
        );
        assert(
          hit !== null && (hit === swatch! || swatch!.contains(hit) || btn!.contains(hit)),
          `${where}: the ${role} swatch is rendered but something else hit-tests at its centre`,
        );
        parts.push(`${role} ${painted} == ${shown}`);
      }
      return parts.join(", ");
    };

    /** The theme control's SELECTED state, measured rather than assumed.
     *
     *  Under a custom theme the live option is filled with --accent-dim —
     *  `html[data-custom-theme] .settings__segmented .btn--on` in settings.css —
     *  while the unselected ones sit on the bare segmented track. That fill is
     *  the signal that survives an arbitrary accent: the ink alone (
     *  --accent-strong against --text-1) can be almost nothing, and for TRIP it
     *  IS almost nothing, which is asserted below so the fill assertions stay
     *  load-bearing.
     *
     *  DELIBERATELY NOT ASSERTED FOR DARK AND LIGHT. The fill is scoped to
     *  custom themes on purpose — the shipped palettes keep the ink-only
     *  treatment they ship with — so pinning the same thing there would pin the
     *  opposite of what the CSS says. */
    const checkSelectedSegment = (where: string): string => {
      const opts = Array.from(document.querySelectorAll<HTMLElement>("[data-theme-opt]"));
      assert(opts.length >= 2, `${where}: the theme control is not rendered`);
      const on = opts.filter((o) => o.classList.contains("btn--on"));
      assert(
        on.length === 1 && on[0]!.dataset.themeOpt === "custom",
        `${where}: ${on.length} theme options are marked selected (${on.map((o) => String(o.dataset.themeOpt)).join(", ") || "none"}) — expected exactly Custom`,
      );
      const sel = on[0]!;
      assert(
        sel.offsetParent !== null && sel.getClientRects().length > 0,
        `${where}: the selected theme option is in the DOM but not rendered`,
      );
      // The fill only exists while this is stamped, so a lost flag would make
      // every measurement below a measurement of the wrong thing — and the flag
      // is written by applyTheme, which navigation does NOT re-run.
      assert(
        root.dataset.customTheme === "1",
        `${where}: data-custom-theme is not stamped, so the selected option's fill cannot apply at all`,
      );
      // …and every escape hatch must be OFF, or the card is painted from the
      // fixed --safe-* palette while the predictions below are read off the
      // user's own tokens.
      assert(
        root.dataset.rescueAppearance === undefined &&
          root.dataset.rescueNav === undefined &&
          root.dataset.rescueChrome === undefined,
        `${where}: fixture drifted — this theme fired a rescue (appearance ${String(root.dataset.rescueAppearance)}, nav ${String(root.dataset.rescueNav)}, chrome ${String(root.dataset.rescueChrome)}), so the segment is being read in the safe palette and not the user's`,
      );

      const dim = parse(tok("--accent-dim"));
      const trackRest = chan(tok("--bg-input"));
      const trackHover = chan(tok("--bg-hover"));
      const predicted = trackRest.map((v, i) => dim.rgb[i]! * dim.a + v * (1 - dim.a));
      const selFill = bgUnder(sel);
      assert(
        maxDelta(selFill, predicted) <= SEG_SAME,
        `${where}: the selected option is filled ${selFill.map(Math.round).join(",")}, not the --accent-dim over --bg-input this theme predicts (${predicted.map(Math.round).join(",")}) — the html[data-custom-theme] fill is not landing`,
      );
      // Fixture self-check. If --accent-dim's alpha or the accent itself ever
      // drifts toward the track, the separation assertions stop separating.
      const headroom = maxDelta(predicted, trackRest);
      assert(
        headroom >= SEG_FILL_MIN_DELTA * 1.8,
        `fixture drifted: the selected fill is only ${headroom.toFixed(1)} channel steps off the bare track, too near the floor to be a real test`,
      );

      const selInk = getComputedStyle(sel).color;
      assert(
        same(selInk, tok("--accent-strong")),
        `${where}: the selected option's ink is ${selInk}, not --accent-strong ${tok("--accent-strong")}`,
      );
      const states: string[] = [];
      for (const u of opts) {
        if (u === sel) continue;
        assert(
          u.offsetParent !== null && u.getClientRects().length > 0,
          `${where}: the ${String(u.dataset.themeOpt)} option is not rendered`,
        );
        const uFill = bgUnder(u);
        // Two legitimate resting states, exactly as in custom-theme-applies: the
        // harness clicks by dispatching events and never moves the mouse, so
        // whichever option the pointer happens to sit over gets --bg-hover
        // instead of the bare track. (The SELECTED one has no such ambiguity
        // under a custom theme — its at-rest rule and its :hover rule are both
        // --accent-dim.)
        const state =
          maxDelta(uFill, trackRest) <= SEG_SAME
            ? "at rest"
            : maxDelta(uFill, trackHover) <= SEG_SAME
              ? "hovered"
              : "neither";
        assert(
          state !== "neither",
          `${where}: the ${String(u.dataset.themeOpt)} option is filled ${uFill.map(Math.round).join(",")}, which is neither the track (${trackRest.join(",")}) nor its hover shade (${trackHover.join(",")}) — the segmented control's cascade changed`,
        );
        const gap = maxDelta(selFill, uFill);
        assert(
          gap >= SEG_FILL_MIN_DELTA,
          `${where}: the selected option and ${String(u.dataset.themeOpt)} are painted only ${gap.toFixed(1)} channel steps apart (${state}) — the user cannot see which theme is active`,
        );
        assert(
          same(getComputedStyle(u).color, tok("--text-1")),
          `${where}: the unselected ${String(u.dataset.themeOpt)} option's ink is ${getComputedStyle(u).color}, not --text-1 ${tok("--text-1")}`,
        );
        states.push(`${String(u.dataset.themeOpt)} ${gap.toFixed(0)} steps ${state}`);
      }
      // The ink must NOT be what is carrying "selected" here — that is the whole
      // reason the fill rule exists (settings.css: a dull accent draws the live
      // option FAINTER than the ones you can pick). If a future fixture makes
      // the two inks obviously different, everything above stops being
      // load-bearing and this is what says so.
      const inkRatio = ratio(chan(tok("--accent-strong")), chan(tok("--text-1")));
      assert(
        inkRatio < 1.6,
        `fixture drifted: the selected ink and the unselected ink are ${inkRatio.toFixed(2)}:1 apart, so ink alone already says which option is live and the fill is no longer what is under test`,
      );
      // …and it still has to be a control someone can READ: WCAG 2.1 SC 1.4.11's
      // UI-component floor, measured on the fill it is actually drawn on.
      const selReadable = ratio(chan(selInk), selFill);
      assert(
        selReadable >= 3,
        `${where}: the selected option's label is only ${selReadable.toFixed(2)}:1 on its own fill`,
      );
      return `selected fill ${selFill.map(Math.round).join(",")} vs ${states.join(" / ")}; its ink reads ${selReadable.toFixed(2)}:1 on that fill and is only ${inkRatio.toFixed(2)}:1 from the unselected ink, so the fill is the signal`;
    };

    /** PERSISTENCE, not paint. `get_settings` re-reads settings.json from disk
     *  on every call, so this is a genuine file round trip and not the store
     *  wearing a different hat. A write that repainted and never landed looks
     *  identical on screen until the next launch — the other half of what the
     *  owner described. */
    const checkOnDisk = async (want: Record<ThemeRole, string>): Promise<string> => {
      const onDisk = await ipc.getSettings();
      assert(
        onDisk !== null,
        "ipc.getSettings() came back empty — nothing reached settings.json at all",
      );
      assert(
        onDisk!.theme === "custom",
        `settings.json says theme "${String(onDisk!.theme)}", not "custom" — the theme repainted but was never persisted`,
      );
      // settings.json is opaque to the backend (serde_json::Value), so nothing
      // read back is trusted to be the shape the type claims.
      const stored = onDisk!.customTheme as Partial<Record<ThemeRole, unknown>> | null | undefined;
      assert(!!stored, "settings.json carries no customTheme block");
      for (const role of THEME_ROLES) {
        const got = String(stored![role] ?? "").trim().toLowerCase();
        assert(
          got === want[role],
          `settings.json holds ${role} ${got || "(nothing)"}, not the pick ${want[role]}`,
        );
      }
      return `theme "custom" + ${THEME_ROLES.map((r) => `${r} ${want[r]}`).join(" / ")}`;
    };

    /** Prove the guard can actually go red, on the live DOM, every run.
     *
     *  A block that cannot fail is worse than no block, and this one guards a
     *  bug that walked past 708 unit tests and thirty E2E blocks — so "it
     *  passes" is not evidence of anything on its own. `mutate` reproduces a
     *  real fault and hands back its own undo; the checker MUST throw; the DOM
     *  is put back and re-checked before anything else runs, so a self-check
     *  that failed to restore cannot poison every assertion after it. */
    const mustFail = (what: string, mutate: () => () => void, check: () => void): void => {
      const undo = mutate();
      let threw = false;
      try {
        check();
      } catch {
        threw = true;
      } finally {
        undo();
      }
      assert(threw, `the check does NOT fail when ${what} — it is not testing anything`);
      check();
    };

    // THE OWNER'S REPRO, in one block: Settings → home → Settings, in and out
    // through the real Back button and the real gear rather than through
    // navigate(), so the router, both dispose() paths and the re-mount are all
    // exercised the way a user gets them.
    await test("custom-theme-survives-home-round-trip", async () => {
      const { settingsStore, updateSettings } = await import("../core/session");
      const before = settingsStore.get();

      // Fixture self-check, before anything is applied: three picks that cannot
      // stand in for one another. 60 steps is far past "different colour"; TRIP
      // is 161 apart at its closest pair.
      for (let i = 0; i < THEME_ROLES.length; i++) {
        for (let j = i + 1; j < THEME_ROLES.length; j++) {
          const a = THEME_ROLES[i]!;
          const b = THEME_ROLES[j]!;
          const d = maxDelta(chan(TRIP[a]), chan(TRIP[b]));
          assert(
            d >= 60,
            `fixture no longer tests anything: ${a} ${TRIP[a]} and ${b} ${TRIP[b]} are ${d} channel steps apart, so a swatch painted from the wrong role would still look right`,
          );
        }
      }

      try {
        /* ---- 1. apply it, from the screen it is applied from ---- */

        navigate({ view: "settings" });
        const firstInner = await waitFor(
          () => document.querySelector<HTMLElement>("#settings-inner"),
          10_000,
          "the Settings screen",
        );
        await updateSettings({ theme: "custom", customTheme: { ...TRIP } });
        await waitFor(
          () => (same(tok("--bg-app"), TRIP.background) ? true : null),
          5_000,
          "the round-trip theme to paint",
        );
        // Measured BEFORE the trip as well, so that a failure after it can only
        // be the trip's doing and the report says which side broke.
        const beforeTrip = checkRows(TRIP, settingsStore.get().customTheme, "before the round trip");

        /* ---- 2. leave, and come back ---- */

        need<HTMLElement>("#settings-back").click();
        const gear = await waitFor(
          () => document.querySelector<HTMLElement>("#home-settings"),
          10_000,
          "the home Settings gear",
        );
        // The screen really was torn down. Without this the whole block could be
        // re-measuring the nodes it already measured and passing for free.
        assert(
          !document.contains(firstInner),
          "home is showing but the old Settings DOM is still in the document — nothing below would be testing a re-render",
        );
        gear.click();
        // #settings-inner is built by mountSettings and NOT by render(), so a
        // new one means a real re-mount and not merely a store notification.
        await waitFor(
          () => {
            const el = document.querySelector<HTMLElement>("#settings-inner");
            return el && el !== firstInner ? el : null;
          },
          10_000,
          "Settings to re-mount",
        );

        /* ---- 3. what is painted still equals what is stored ---- */

        const afterTrip = checkRows(TRIP, settingsStore.get().customTheme, "after home → Settings");

        /* ---- 4. …and that check is proven to go red ---- */

        const recheck = (): void => {
          checkRows(TRIP, settingsStore.get().customTheme, "self-check");
        };
        // 4a. THE REPORTED FAULT: an empty swatch beside a correct caption.
        mustFail(
          "the background swatch's fill is removed (the reported bug)",
          () => {
            const el = need<HTMLElement>("#settings-color-background .settings__color-swatch");
            const had = el.style.background;
            el.style.background = "";
            return () => {
              el.style.background = had;
            };
          },
          recheck,
        );
        // 4b. One role's colour standing in for another's — the failure that is
        //     invisible to any fixture whose picks coincide.
        mustFail(
          "the accent swatch is painted with the background colour",
          () => {
            const el = need<HTMLElement>("#settings-color-accent .settings__color-swatch");
            const had = el.style.background;
            el.style.background = TRIP.background;
            return () => {
              el.style.background = had;
            };
          },
          recheck,
        );
        // 4c. The other side of the three-way: a caption disagreeing with a
        //     perfectly good swatch.
        mustFail(
          "the text row's hex caption is rewritten",
          () => {
            const el = need<HTMLElement>("#settings-color-text .mono");
            const had = el.textContent ?? "";
            el.textContent = "#000000";
            return () => {
              el.textContent = had;
            };
          },
          recheck,
        );
        // 4d. The wave-2 regression: the ring moves back INSIDE the chip's
        //     face (measured at 28-31% of its pixels, mean == --bg-panel).
        mustFail(
          "the border-strong ring is put back inside the swatch face",
          () => {
            const el = need<HTMLElement>("#settings-color-background .settings__color-swatch");
            const had = el.style.border;
            el.style.border = "1px solid var(--border-strong)";
            return () => {
              el.style.border = had;
            };
          },
          recheck,
        );

        /* ---- 5. the theme control still says which theme is live ---- */

        const seg = checkSelectedSegment("after home → Settings");

        /* ---- 6. and it is on disk, not just in the store ---- */

        const disk = await checkOnDisk(TRIP);

        return `Settings → home → Settings via the real Back and gear: ${afterTrip} (unchanged from ${beforeTrip}); ${seg}; persisted ${disk}; and the guard was proven red on a blanked swatch, a swatch painted from the wrong role, a rewritten caption, and a ring put back inside the chip face`;
      } finally {
        // Never leave the run's theme changed by this block: later blocks read
        // the same (isolated) settings. Nothing
        // clamps any more, so a leaked theme is a genuinely unusable app. The
        // repaint inside updateSettings is synchronous; the await is only so the
        // restore is the LAST write to settings.json.
        try {
          await updateSettings({ theme: before.theme, customTheme: before.customTheme });
        } catch {
          // The repaint already happened. A failed disk write must not mask the
          // assertion failure that sent us here.
        }
        navigate({ view: "home" });
      }
    });

    // The same round trip through the EDITOR. The router tears every screen down
    // the same way, but the editor's dispose() is by far the heaviest in the app
    // — playback engine, audio graph, media manager, timeline controller and the
    // project session all go down together, and any one of them clearing
    // something off <html> takes the theme with it. The owner's repro went
    // through home, which is the block above; this is the harder teardown, and
    // the one a user is actually standing in when they go to Settings to change
    // a colour without closing their project.
    await test("custom-theme-survives-editor-round-trip", async () => {
      const { settingsStore, updateSettings } = await import("../core/session");
      const before = settingsStore.get();
      try {
        navigate({ view: "settings" });
        await waitFor(
          () => document.querySelector<HTMLElement>("#settings-inner"),
          10_000,
          "the Settings screen",
        );
        await updateSettings({ theme: "custom", customTheme: { ...TRIP } });
        await waitFor(
          () => (same(tok("--bg-app"), TRIP.background) ? true : null),
          5_000,
          "the round-trip theme to paint",
        );
        const firstInner = need<HTMLElement>("#settings-inner");
        const beforeTrip = checkRows(
          TRIP,
          settingsStore.get().customTheme,
          "before the editor round trip",
        );

        /* ---- into the project, and back out through the editor's own gear ---- */

        // A fresh dev hook is mountEditor's own completion signal — the previous
        // one is still on window from the top of this run, so presence alone
        // would resolve instantly against a screen that no longer exists.
        const prevHook = (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
        navigate({ view: "editor", projectPath });
        await waitFor(
          () => {
            const h = (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
            return h && h !== prevHook ? h : null;
          },
          // mountEditor awaits only loadProject and media.init() (a listener
          // registration) before it paints — ensureAll runs in the background —
          // so this should land in well under a second. Kept tight on purpose:
          // the whole run shares one time budget, and a generous wait here would
          // spend it on the one path where nothing is going to arrive anyway.
          15_000,
          "the editor to re-mount",
        );
        assert(
          !document.contains(firstInner),
          "the editor is up but the old Settings DOM is still in the document — nothing below would be testing a re-render",
        );
        // Asserted here rather than only at the end: if the theme is dropped by
        // the navigation INTO the editor, the report should say so happened on
        // the way in and not leave it looking like a re-render fault.
        assert(
          root.dataset.customTheme === "1" && same(tok("--bg-app"), TRIP.background),
          `the custom theme was lost on the way into the editor: --bg-app is ${tok("--bg-app")}, data-custom-theme ${String(root.dataset.customTheme)}`,
        );
        const edGear = await waitFor(
          () => document.querySelector<HTMLElement>("#ed-settings"),
          10_000,
          "the editor's Settings gear",
        );
        assert(
          edGear.offsetParent !== null && edGear.getClientRects().length > 0,
          "the editor's Settings gear is in the DOM but not rendered",
        );
        edGear.click();
        await waitFor(
          () => {
            const el = document.querySelector<HTMLElement>("#settings-inner");
            return el && el !== firstInner ? el : null;
          },
          15_000,
          "Settings to re-mount after the editor",
        );

        const afterTrip = checkRows(
          TRIP,
          settingsStore.get().customTheme,
          "after editor → Settings",
        );
        const seg = checkSelectedSegment("after editor → Settings");
        const disk = await checkOnDisk(TRIP);

        return `Settings → editor → Settings via the editor's own gear (the heaviest teardown in the app): ${afterTrip} (unchanged from ${beforeTrip}); ${seg}; persisted ${disk}`;
      } finally {
        try {
          await updateSettings({ theme: before.theme, customTheme: before.customTheme });
        } catch {
          // As above: a failed disk write must not mask a real failure.
        }
        navigate({ view: "home" });
      }
    });

    await test("exif-orientation-still", async () => {
      // A portrait phone photo in miniature: CODED 64x36 landscape, EXIF
      // orientation 6 (make-fixtures splices the tag in). ffmpeg autorotates
      // it on decode, so the only size that is right for the export is the
      // PORTRAIT one — and the probe used to store the coded pair: a squashed
      // preview and export, and an abort under any crop wider than 36 px or
      // any opacity keyframe. The other half of the parity is the webview's:
      // the preview's <img> is sized from these numbers and Chromium applies
      // the EXIF itself, so its natural size must be the same pair. Nothing is
      // added to the session's project — this is probe ↔ webview only.
      const { mediaUrl } = await import("../core/ipc");
      const path = `${fixturesDir}\\photo_o6.jpg`;
      const info = await ipc.probeMedia(path);
      assert(info.kind === "image", `photo_o6.jpg probed as ${info.kind}, not a still`);
      assert(
        info.width === 36 && info.height === 64,
        `probe stored ${info.width}x${info.height}; the decoder hands the filtergraph 36x64 (coded 64x36, orientation 6)`,
      );
      assert(info.oriented === true, `probe did not stamp the still as oriented (got ${String(info.oriented)})`);

      const img = new Image();
      img.src = mediaUrl(path);
      // decode() rejects if the src is cleared first, so it is given a handler
      // up front: a timeout must not leave an unhandled rejection behind to
      // fail the whole run from the errors list.
      const decoding = img.decode();
      decoding.catch(() => {});
      let timer = 0;
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("timed out decoding photo_o6.jpg")), 5_000);
      });
      try {
        await Promise.race([decoding, timeout]);
        assert(
          img.naturalWidth === info.width && img.naturalHeight === info.height,
          `the webview decodes ${img.naturalWidth}x${img.naturalHeight} but the probe stored ${info.width}x${info.height} — preview and export disagree about this photo's shape`,
        );
        return `probe ${info.width}x${info.height} oriented=${String(info.oriented)} (coded 64x36, EXIF 6); webview <img> natural ${img.naturalWidth}x${img.naturalHeight} — WebView2 applies JPEG EXIF orientation, parity holds`;
      } finally {
        clearTimeout(timer);
        img.removeAttribute("src");
      }
    });
    await (await import("./autotest-wave1")).runWave1Blocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-viewer")).runViewerBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-image")).runImageBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-pdf")).runPdfBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-home")).runHomeBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-fonts")).runFontBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095-pdf-pages")).runPdfPagesBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095-pictures")).runPicturePagesBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095-image-pdf")).runImagePdfBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-home")).runHomePdfPictureBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-pdf-pictures")).runPdfPictureBlocks2({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-pdf-text")).runPdfTextExportBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-image-text")).runImageTextToolBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-audio")).runAudioFailureBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-text-runs")).runTextRunsBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095b-image-polish")).runImageTextPolishBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v095c-editor-pacing")).runEditorPacingBlocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v096")).runV096Blocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await (await import("./autotest-v097")).runV097Blocks({ test, assert, waitFor, sleep, fixturesDir, projectPath });
    await runDamagedVideoBlocks(test, fixturesDir);
    await runFragmentedEditorBlock(test, fixturesDir);

    // A fullscreen request that is granted makes the WINDOW fullscreen on the
    // nearest monitor, so the parked test window lands on a screen someone
    // is using. The test window's start-up script (main.rs,
    // AUTOTEST_INIT_SCRIPT) refuses every request; this asks once and reads
    // the refusal's own words, which the engine's refusal does not use.
    await test("fullscreen-refused-in-test-run", async () => {
      let said = "the request was granted";
      try {
        await document.body.requestFullscreen();
        await document.exitFullscreen().catch(() => {});
      } catch (e) {
        said = e instanceof Error ? e.message : String(e);
      }
      assert(said === "fullscreen is refused in the test run", `the test window does not refuse fullscreen itself: ${said}`);
      assert(document.fullscreenElement === null, "an element holds fullscreen at the end of the run");
      return `a fullscreen request is refused by the test window ("${said}"); no element holds fullscreen`;
    });
  } catch (e) {
    results.push({ name: "setup", pass: false, detail: String(e) });
  }

  clearTimeout(hardTimeout);
  ipc.debugPushOpenPath = realPushOpenPath;
  unlistenOpenPath();
  await finish();
}

/* ------------------------------------------------------------------ */
/* A damaged recording, as the user meets it: a video the probe calls */
/* clean H.264 whose first seconds the WebView's decoder refuses      */
/* (Chromium stops the whole file at the first one). Nothing to       */
/* press: the INSTANT copy (a lossless stream copy from the first     */
/* clean keyframe, its audio whole) plays at once, the user is told   */
/* the file is damaged, and the FULL repair (decoded with the in-band */
/* SPS, PPS and SEI removed) runs behind it and swaps in. The fixture */
/* is make-fixtures.mjs's damaged_h264.mp4: 512x384, 2 s of garbage   */
/* that hides a 16x32 SPS/PPS and a 90-degree display-orientation     */
/* SEI, then 2 s clean from the IDR at 2.000 s — measured there to    */
/* fail in Chromium as the reported recording did (D3D11 →            */
/* FFmpegVideoDecoder → PIPELINE_ERROR_DECODE, MediaError 3). Both    */
/* blocks prove the refusal happened in THIS WebView before crediting */
/* the repair: a runtime that plays the fixture directly would make   */
/* them pass while exercising nothing, so they fail then.             */
/*                                                                    */
/* The full repair of this 4 s fixture takes ~130 ms, so the instant  */
/* phase would be over before anything could look at it. Each block  */
/* HOLDS the full repair's job:done from the moment the repair plan   */
/* is asked for — that done can beat the answer naming it — keyed on  */
/* the file it wrote (recordPlans + holdJobDone, repair-hold.ts),     */
/* measures the instant phase, then releases it: the swap a slow PC   */
/* meets half a minute in, on demand. Both start                      */
/* from a cache holding none of the fixture's copies                  */
/* (clearCachedRepair) and leave none behind, so every run takes both */
/* phases. Estimated from the neighbours (a mount ~0.3 s, a seek      */
/* ~0.1 s, the playback readings as timed): ~4 s for the editor       */
/* block, ~3 s for the viewer's.                                      */
/* ------------------------------------------------------------------ */

/** The fixture's own size: both copies keep it (the repair scales only past
 *  720 lines), and no other fixture is 512x384, so a <video> showing these
 *  numbers is showing this file. */
const DAMAGED_W = 512;
const DAMAGED_H = 384;
/** The fixture's first clean IDR (sample 60), as make-fixtures.mjs reads it
 *  back from the container: what the backend's damage scan must answer, and
 *  where the instant copy's video starts. */
const DAMAGED_UNTIL = 2.0;
/** Mid-frame times (30 fps) inside the damage, just before the full repair's
 *  last recovered frame (1.433 s), past the damage and in the clean tail, so
 *  no seek lands on a frame boundary two decoders could round apart. */
const IN_DAMAGE_T = 1 + 1 / 60;
const CROSS_FROM_T = 1.3 + 1 / 60;
const CLEAN_T = 2.3 + 1 / 60;
const REF_T = 3 + 1 / 60;
/** Mean luma distance (0-255 over 16x12 blocks) under which two frames show
 *  the same picture. Calibrated with ffmpeg on this fixture: the full repair
 *  against the instant copy 0.1, frames one apart 0.9-2.5, five apart
 *  3.9-9.6 — and the clean tail decoded with the orientation SEI kept
 *  (turned, then scaled back into 512x384 — the owner's copy came out turned
 *  and sheared) 62-70. */
const SAME_PICTURE = 25;
/** The editor's toast for a video first found damaged. */
const DAMAGED_TOAST = "This video is damaged";
/** "0:00-0:02" (a hyphen or an en dash): the unreadable range as m:ss. */
const DAMAGED_RANGE = /0:00\s*[-–]\s*0:02/;

const isDamagedFixture = (p: string): boolean => /(^|[\\/])damaged_h264\.mp4$/i.test(p);
/** An asset url back to the path it names (convertFileSrc percent-encodes it). */
function urlPath(u: string): string {
  try {
    return decodeURIComponent(u);
  } catch {
    return u;
  }
}
/** Which of the fixture's files `p` is, for messages. */
const copyName = (p: string): string =>
  isQuickCopy(p) ? "instant copy" : isFullCopy(p) ? "full repair" : isDamagedFixture(p) ? "raw file" : lastName(p) || "nothing";
const textOf = (el: Element | null): string => (el?.textContent ?? "").trim();

/** `v`, or a throw carrying `detail` — the narrowing `assert` cannot give. */
function must<T>(v: T | null | undefined, detail: string): T {
  if (v === null || v === undefined) throw new Error(detail);
  return v;
}

/** Delete files this run made in the derived-file cache. The DEV-only
 *  command refuses anything outside the run's scratch root and that cache,
 *  and treats "already gone" as done. Retried: a <video> that has just let go
 *  of a file can still hold it for a moment. Answers what could not go. */
async function removeCacheFiles(paths: Iterable<string>): Promise<string[]> {
  const failed: string[] = [];
  for (const p of new Set(paths)) {
    let last: unknown = null;
    for (let i = 0; i < 5; i++) {
      try {
        await invoke<void>("debug_remove_test_file", { path: p });
        last = null;
        break;
      } catch (e) {
        last = e;
        await sleep(60);
      }
    }
    if (last !== null) failed.push(`${lastName(p)}: ${String(last)}`);
  }
  return failed;
}

/** Leave no repair copy of `media` in the cache, so the block after it meets
 *  the instant phase. The cache outlives runs (%TEMP%\taroting-autotest-cache)
 *  and a run that died before its own cleanup leaves copies behind, but their
 *  names hash the file's identity (xxh3, out of reach here) — so the backend
 *  is asked: with a full copy cached, a repair plan answers `ready` on it at
 *  once, starting nothing. An instant copy left without its full copy is not
 *  found this way; it only makes the instant phase start `ready`, which the
 *  blocks accept. Answers what it did, for the block's detail. */
async function clearCachedRepair(media: MediaRef): Promise<string> {
  const hints = codecHints();
  if (!(await ipc.classifyPlayback(media, hints, false)).repaired) return "cold cache";
  const plan = await ipc.planPlayback(media, hints, false, true);
  if (plan.mode !== "ready") {
    if (plan.mode === "pending") {
      await ipc.cancelJob(plan.jobId).catch(() => false);
      if (plan.upgrade) await ipc.cancelJob(plan.upgrade.jobId).catch(() => false);
    }
    throw new Error(`a repair copy of damaged_h264.mp4 is cached, but its plan answered ${plan.mode}, not ready`);
  }
  const family = repairFamily(plan.path);
  const failed = await removeCacheFiles(family);
  assert(failed.length === 0, `could not clear the cached repair copies, so the instant phase cannot run: ${failed.join("; ")}`);
  assert(
    !(await ipc.classifyPlayback(media, hints, false)).repaired,
    `${lastName(plan.path)} was removed, yet the backend still reports a cached repair of damaged_h264.mp4`,
  );
  return `cleared ${family.map(lastName).join(", ")}`;
}

const describeNote = (n: RepairNote | undefined): string =>
  n === undefined
    ? ""
    : ` (dropsHeaders ${String(n.dropsHeaders)}${n.damagedUntil !== undefined ? `, damagedUntil ${n.damagedUntil}` : ""}${n.quick ? ", quick" : ""})`;
const describePlans = (calls: readonly PlanCall[]): string =>
  calls.length === 0
    ? "none"
    : calls
        .map(
          (c) =>
            `${c.repair ? "repair" : "plain"} → ${c.answer}${describeNote(c.note)}${c.upgrade ? ` + upgrade ${lastName(c.upgrade.output)}` : ""}`,
        )
        .join(", ");
/** Every cache file the recorded plans named: instant copies and full repairs. */
const plannedFiles = (calls: readonly PlanCall[]): string[] =>
  calls.flatMap((c) => [
    ...(c.repair && c.file !== null ? [c.file] : []),
    ...(c.upgrade ? [c.upgrade.output] : []),
  ]);

/** A block's one hold on the full repair's job:done, or why there is none. */
interface RepairHold {
  hold: JobDoneHold | null;
  error: string;
}
/** recordPlans' `beforeRepair` for the blocks: the FIRST repair plan for the
 *  fixture makes the hold; a later one (a reopen, a revisit) finds it made
 *  and leaves it, so a released hold is never re-armed. */
function holdFirstFullRepair(held: RepairHold): void {
  if (held.hold !== null || held.error !== "") return;
  const h = holdJobDone(window, holdsFullRepair);
  if (typeof h === "string") held.error = h;
  else held.hold = h;
}
/** Why the full repair could reach the page before any instant copy. */
const holdMissed = (held: RepairHold): string =>
  held.error || (held.hold ? "the hold did not catch its job:done" : "no repair plan had been asked for, so nothing held it");
/** The hold is keyed on the file a done wrote, before any answer gives the
 *  full repair's id, so this checks it caught THAT job: a done held for any
 *  other id is a full repair the plan did not name. "" when it is only that. */
const heldOtherThan = (hold: JobDoneHold, jobId: number): string =>
  hold.heldIds.every((id) => id === jobId)
    ? ""
    : `the hold caught the job:done of job(s) ${hold.heldIds.join(", ")}, but the plan's full repair is job ${jobId}`;

interface Refusal {
  code: number;
  src: string;
  message: string;
  at: number;
}

/** Every MediaError any <video>/<audio> in the page raises, from a CAPTURE
 *  listener on document: a media `error` does not bubble, but the capture
 *  phase passes every ancestor, so the editor's pooled elements and the
 *  viewer's are all seen without touching either. This is the evidence that
 *  the WebView itself refused the raw file. */
function recordRefusals(): { list: Refusal[]; stop(): void } {
  const list: Refusal[] = [];
  const on = (e: Event): void => {
    const el = e.target;
    if (!(el instanceof HTMLMediaElement) || el.error === null) return;
    list.push({
      code: el.error.code,
      src: urlPath(el.currentSrc || el.getAttribute("src") || ""),
      message: el.error.message,
      at: performance.now(),
    });
  };
  document.addEventListener("error", on, true);
  return { list, stop: () => document.removeEventListener("error", on, true) };
}
const describeRefusals = (list: readonly Refusal[]): string =>
  list.length === 0 ? "none" : list.map((r) => `${r.code} on ${lastName(r.src)} ("${r.message.slice(0, 90)}")`).join(", ");
/** A refusal of the RAW fixture with a code that earns a repair (3 decode, 4 not supported). */
const rawRefusal = (list: readonly Refusal[]): Refusal | undefined =>
  list.find((r) => isDamagedFixture(r.src) && (r.code === 3 || r.code === 4));

/** Every `.toast` (the app's one toast component) whose text starts with
 *  `prefix`, each counted once from the moment it appears — even if it is
 *  gone again by the time a block looks. */
function watchToasts(prefix: string): { list: HTMLElement[]; stop(): void } {
  const list: HTMLElement[] = [];
  const counted = new WeakSet<Element>();
  const scan = (): void => {
    for (const t of Array.from(document.querySelectorAll<HTMLElement>(".toast"))) {
      if (!counted.has(t) && textOf(t).startsWith(prefix)) {
        counted.add(t);
        list.push(t);
      }
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true });
  scan();
  return { list, stop: () => observer.disconnect() };
}

/** Does `el` really decode while it plays for `ms`? Three readings: frames
 *  the decoder produced (getVideoPlaybackQuality), frames presented
 *  (requestVideoFrameCallback, with the first and last media time), and the
 *  clock. A <video> holding only metadata has its size but none of the first
 *  two; one refused mid-way has an error. */
async function playbackReading(
  el: HTMLVideoElement,
  ms: number,
): Promise<{ decoded: number; presented: number; first: number; last: number; advanced: number; ok: boolean; text: string }> {
  const q0 = el.getVideoPlaybackQuality().totalVideoFrames;
  const t0 = el.currentTime;
  let presented = 0;
  let first = -1;
  let last = -1;
  let watching = true;
  const onFrame: Parameters<HTMLVideoElement["requestVideoFrameCallback"]>[0] = (_now, meta) => {
    presented++;
    if (first < 0) first = meta.mediaTime;
    last = meta.mediaTime;
    if (watching) handle = el.requestVideoFrameCallback(onFrame);
  };
  let handle = el.requestVideoFrameCallback(onFrame);
  await sleep(ms);
  watching = false;
  el.cancelVideoFrameCallback(handle);
  const decoded = el.getVideoPlaybackQuality().totalVideoFrames - q0;
  const mediaSpan = last - first;
  const advanced = el.currentTime - t0;
  // Either frame count alone proves decoding; the clock alone does not (it
  // runs on the audio track too), so it is required on top, never instead.
  const ok = el.error === null && advanced >= 0.25 && (decoded >= 5 || (presented >= 3 && mediaSpan > 0));
  const text = `${decoded} frames decoded, ${presented} presented (media ${first.toFixed(2)}-${last.toFixed(2)} s), clock +${advanced.toFixed(2)} s in ${ms} ms${el.error ? `, ERROR ${el.error.code}` : ""}`;
  return { decoded, presented, first, last, advanced, ok, text };
}

/** The picture `el` shows now, as mean luma over 16x12 blocks of a 64x48
 *  draw. Coarse on purpose: two decodes of one frame agree to ~0.1, while a
 *  turned or distorted picture is ~60 away (see SAME_PICTURE). Needs a CORS-
 *  clean source (crossOrigin + the asset protocol's ACAO), or the read throws. */
function frameSignature(el: HTMLVideoElement): number[] {
  const W = 64;
  const H = 48;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = must(c.getContext("2d", { willReadFrequently: true }), "no 2D context for a frame signature");
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(el, 0, 0, W, H);
  let d: Uint8ClampedArray;
  try {
    d = g.getImageData(0, 0, W, H).data;
  } catch (e) {
    throw new Error(`could not read ${copyName(urlPath(el.currentSrc))}'s frame back (${String(e)}) — the canvas is tainted, so its pixels cannot be compared`);
  }
  const out: number[] = [];
  for (let by = 0; by < H; by += 4) {
    for (let bx = 0; bx < W; bx += 4) {
      let s = 0;
      for (let y = by; y < by + 4; y++) {
        for (let x = bx; x < bx + 4; x++) {
          const i = (y * W + x) * 4;
          s += 0.299 * (d[i] ?? 0) + 0.587 * (d[i + 1] ?? 0) + 0.114 * (d[i + 2] ?? 0);
        }
      }
      out.push(s / 16);
    }
  }
  return out;
}
const pictureDistance = (a: readonly number[], b: readonly number[]): number =>
  a.reduce((s, v, i) => s + Math.abs(v - (b[i] ?? 0)), 0) / Math.max(1, a.length);
/** How much a signature varies: a flat (black, grey) frame is ~0, the
 *  fixture's test pattern ~55. */
function pictureSpread(a: readonly number[]): number {
  const mean = a.reduce((s, v) => s + v, 0) / Math.max(1, a.length);
  return Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, a.length));
}

/** The frame `url` shows at `t`, read through a probe <video> of the page's
 *  own — CORS-clean, where the viewer's element is not — and released after.
 *  In the document (off to the side, transparent) so the engine decodes it
 *  like any shown element. */
async function probeFrame(url: string, t: number): Promise<{ sig: number[]; w: number; h: number; at: number }> {
  const v = document.createElement("video");
  v.crossOrigin = "anonymous";
  v.muted = true;
  v.preload = "auto";
  Object.assign(v.style, { position: "fixed", left: "0", top: "0", width: "64px", height: "48px", opacity: "0", pointerEvents: "none" });
  document.body.appendChild(v);
  const name = copyName(urlPath(url));
  // Read through a call: the element's error changes under us, which a
  // narrowed `v.error` would not admit.
  const failure = (): MediaError | null => v.error;
  try {
    v.src = url;
    await until(() => failure() !== null || v.readyState >= 1, 4_000, () => `the ${name} to load in a probe <video>`);
    const loadErr = failure();
    if (loadErr) throw new Error(`a probe <video> could not load the ${name}: error ${loadErr.code}`);
    v.currentTime = t;
    await until(
      () => failure() !== null || (!v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - t) < 0.05),
      3_000,
      () => `a probe <video> on the ${name} to settle at ${t.toFixed(3)} s (at ${v.currentTime.toFixed(3)}, readyState ${v.readyState})`,
    );
    const seekErr = failure();
    if (seekErr) throw new Error(`a probe <video> failed seeking the ${name}: error ${seekErr.code}`);
    return { sig: frameSignature(v), w: v.videoWidth, h: v.videoHeight, at: v.currentTime };
  } finally {
    v.removeAttribute("src");
    v.load();
    v.remove();
  }
}

/** A CSS colour as [r, g, b, alpha] (0-255, 0-1): "rgb()", "rgba()" and the
 *  "color(srgb …)" that color-mix() computes to. Null for anything else. */
function cssRgb(s: string): [number, number, number, number] | null {
  const alpha = (a: string | undefined): number => (a === undefined ? 1 : a.endsWith("%") ? parseFloat(a) / 100 : parseFloat(a));
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s.trim());
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), alpha(m[4])];
  m = /^color\(srgb\s+([-\d.e]+)\s+([-\d.e]+)\s+([-\d.e]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/.exec(s.trim());
  if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, alpha(m[4])];
  return null;
}
const sameRgb = (a: readonly number[] | null, b: readonly number[] | null): boolean =>
  a !== null && b !== null && [0, 1, 2].every((i) => Math.abs((a[i] ?? 0) - (b[i] ?? 0)) <= 3);
/** The app's --warn as it computes inside `scope` (themes redefine tokens). */
function warnRgb(scope: Element): [number, number, number, number] | null {
  const probe = document.createElement("span");
  probe.style.color = "var(--warn)";
  scope.appendChild(probe);
  try {
    return cssRgb(getComputedStyle(probe).color);
  } finally {
    probe.remove();
  }
}

/** The deepest element under `scope` whose own text passes `test` (none of
 *  its children's does), in document order. */
function innermostWithText(scope: Element | null, test: (text: string) => boolean): HTMLElement | null {
  if (!scope) return null;
  const all = Array.from(scope.querySelectorAll<HTMLElement>("*")).filter((el) => test(textOf(el)));
  return all.find((el) => !Array.from(el.children).some((c) => test(textOf(c)))) ?? null;
}
/** The tooltip `el` shows: its own title or its nearest titled ancestor below
 *  `stop` (a bin row's own title is the file path, not the status's). */
function titleWithin(el: HTMLElement, stop: Element | null): string {
  for (let e: HTMLElement | null = el; e !== null && e !== stop; e = e.parentElement) if (e.title) return e.title;
  return "";
}
/** The topmost element of `scope` at (x, y). Chrome laid over it from outside
 *  — a toast, the viewer's arrows and bars — is not what covers its picture,
 *  so the hit stack is read down to the first element of `scope`. */
function topWithin(scope: Element, x: number, y: number): Element | null {
  return document.elementsFromPoint(x, y).find((el) => el === scope || scope.contains(el)) ?? null;
}
const describeHit = (el: Element | null): string =>
  el === null ? "nothing" : `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.trim().replace(/\s+/g, ".")}` : ""}`;

/** Poll every 20 ms; `what` is read on timeout, so it says what was there THEN. */
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await sleep(20);
  }
}

function paints(el: Element | null): el is HTMLElement {
  return (
    el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden"
  );
}

/** What the viewer publishes on window while mounted (S19); see autotest-viewer.ts. */
interface ViewerDevHook {
  loads: number;
  lastClass: PlaybackClass | null;
  jobId: number | null;
  path(): string;
}

/* ------------------------------------------------------------------ */
/* A fragmented MP4 in the editor (owner's call, 2026-11-11): played  */
/* from its defragmented copy, never as it is                          */
/* ------------------------------------------------------------------ */

/**
 * WebView2 157 fails a seek into a FRAGMENTED MP4 (OBS's layout: an mvex in
 * the moov, moof/mdat fragments) while it plays — MediaError 2, "demuxer seek
 * failed" — and the editor takes a code 2 for a file it cannot play at all:
 * the bin row "This file couldn't be played", every clip black until a
 * re-import. So the backend plans such a file as a stream copy into an
 * ordinary MP4 (playability.rs `Decision::Defragment`, the remux recipe), and
 * the editor's stage never gets the original. Asserted on what plays: the
 * media ready on a cache copy, the stage's <video> on that copy (not the
 * fixture), no media error, a bin row that is not failed, and two playhead
 * positions presenting two different frames, then a short play that decodes.
 * The viewer block (viewer-fragmented-scrub) runs earlier and usually leaves
 * the copy cached; a cold cache waits for the ~30 MB stream copy.
 */
async function runFragmentedEditorBlock(
  test: (name: string, fn: () => Promise<string> | string) => Promise<void>,
  fixturesDir: string,
): Promise<void> {
  const FILE = `${fixturesDir}\\fragmented_h264.mp4`;
  const isFixture = (p: string): boolean => /(^|[\\/])fragmented_h264\.mp4$/i.test(p);
  const isRemuxCopy = (p: string): boolean => /[\\/]remux[\\/][0-9a-f]+\.mp4$/i.test(p);
  const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
  const editorHook = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;

  await test("editor-fragmented-plays-copy", async () => {
    const t0 = performance.now();
    let path = "";
    const refusals = recordRefusals();
    let watching = true;
    try {
      assert(await ipc.pathExists(FILE), `fixture ${FILE} is missing — run npm run fixtures`);
      const info = await ipc.probeMedia(FILE);
      assert(info.kind === "video" && info.hasAudio, `fragmented_h264.mp4 probed as ${info.kind}, hasAudio ${String(info.hasAudio)}`);
      path = await ipc.newProjectPath("Autotest fragmented video");
      await ipc.saveProject(path, importMediaAsClip(createProject("Autotest fragmented video"), info).project);

      const prev = editorHook();
      navigate({ view: "editor", projectPath: path });
      const ed = await until(
        () => {
          const h = editorHook();
          return h && h !== prev && $(".editor:not(.imged)") ? h : null;
        },
        10_000,
        () => "the editor to mount on the fragmented-video project",
      );
      const mediaId = ed.session.project.media[0]?.id ?? "";
      assert(mediaId !== "", "the project mounted without its media");
      const states: string[] = [];
      const logState = (): void => {
        const st = ed.media.status.get()[mediaId];
        const s = st === undefined ? "none" : st.state === "ready" ? `ready on ${lastName(st.sourcePath)}` : st.state === "failed" ? `failed "${st.message}"` : st.state;
        if (states[states.length - 1] !== s) states.push(s);
      };
      logState();
      const unwatch = ed.media.status.subscribe(logState);
      const tMount = performance.now();
      let ready: { sourcePath: string };
      try {
        ready = await until(
          () => {
            const st = ed.media.status.get()[mediaId];
            if (st?.state === "failed") throw new Error(`the fragmented clip failed: "${st.message}" — states ${states.join(" → ")}`);
            return st?.state === "ready" ? st : null;
          },
          30_000,
          () => `the fragmented clip ready — states ${states.join(" → ")}`,
        );
      } finally {
        unwatch();
      }
      const readyMs = Math.round(performance.now() - tMount);
      assert(
        isRemuxCopy(ready.sourcePath) && !isFixture(ready.sourcePath),
        `the clip is ready on ${ready.sourcePath} — want the defragmented copy in the cache's remux folder, never the fragmented original`,
      );
      const row = $(`.media-row[data-id="${CSS.escape(mediaId)}"]`);
      assert(row !== null, "the clip has no bin row");
      assert(!/couldn't be played/i.test(textOf(row)), `the bin row says "${textOf(row)}"`);

      // Playback is measured below: pull the silent harness's audio graph (a
      // clip with sound advances only while the graph pulls it; see
      // damaged-video-editor-repair).
      assert(await ed.audioGraph.devEnsureRunning(), "the editor's AudioContext would not run, so no playback could be measured");
      ed.audioGraph.devMasterAnalyser();

      let presented = -1;
      /** The stage's <video> on the copy, settled at `t`, with a frame
       *  presented there (requestVideoFrameCallback's mediaTime). */
      const settleAt = async (t: number): Promise<{ v: HTMLVideoElement; sig: number[] }> => {
        presented = -1;
        ed.engine.seek(t);
        let hooked: HTMLVideoElement | null = null;
        const v = await until(
          () => {
            const el = ed.activeVideo();
            if (el === null) return null;
            if (hooked !== el) {
              hooked = el;
              const on: VideoFrameRequestCallback = (_n, meta) => {
                presented = meta.mediaTime;
                if (watching && hooked === el) el.requestVideoFrameCallback(on);
              };
              el.requestVideoFrameCallback(on);
            }
            // The frame callback is recorded for the failure message only. A
            // paused element fires it once per new frame, and a seek onto a
            // cached copy can present its frame before this hook is on the
            // element, so it cannot be a condition. Which picture is showing
            // is settled by the signatures compared below.
            return !el.seeking && el.readyState >= 2 && Math.abs(el.currentTime - t) < 0.05 ? el : null;
          },
          4_000,
          () => {
            const el = ed.activeVideo();
            return el
              ? `the stage's <video> settled at ${t.toFixed(3)} s — on ${lastName(urlPath(el.currentSrc))} at ${el.currentTime.toFixed(3)} s, presented ${presented.toFixed(3)}, readyState ${el.readyState}${el.seeking ? ", seeking" : ""}${el.error ? `, error ${el.error.code}` : ""}`
              : "the stage's <video> (none active)";
          },
        );
        // Two animation frames and a beat, so the seeked frame is the one
        // composited before its pixels are read.
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        await sleep(60);
        return { v, sig: frameSignature(v) };
      };

      const T1 = 5.5 + 1 / 60;
      const T2 = 26.5 + 1 / 60;
      const a = await settleAt(T1);
      const src = urlPath(a.v.currentSrc);
      assert(isRemuxCopy(src) && !isFixture(src), `the stage's <video> plays ${src} — want the defragmented copy, never the fragmented original`);
      assert(src === urlPath(ready.sourcePath) || src.endsWith(lastName(ready.sourcePath)), `the stage plays ${src}, the media says ${ready.sourcePath}`);
      assert(pictureSpread(a.sig) > 10, `the frame at ${T1.toFixed(3)} s is flat (spread ${pictureSpread(a.sig).toFixed(1)}): nothing decoded`);
      const b = await settleAt(T2);
      const back = await settleAt(T1);
      const apart = pictureDistance(a.sig, b.sig);
      const same = pictureDistance(a.sig, back.sig);
      assert(
        apart > 4 * same + 0.5,
        `${T1.toFixed(2)} s and ${T2.toFixed(2)} s presented the same picture (distance ${apart.toFixed(2)}; the same frame read twice differs by ${same.toFixed(2)})`,
      );

      ed.engine.play();
      let reading: Awaited<ReturnType<typeof playbackReading>>;
      try {
        reading = await playbackReading(back.v, 500);
      } finally {
        ed.engine.pause();
      }
      assert(reading.ok, `the copy does not play: ${reading.text}`);
      const errors = refusals.list.filter((r) => isFixture(r.src) || isRemuxCopy(r.src));
      assert(errors.length === 0, `media error(s) on the fragmented clip: ${describeRefusals(errors)}`);
      const st = ed.media.status.get()[mediaId];
      assert(st?.state === "ready", `the clip ended the block ${st?.state ?? "with no status"} — states ${states.join(" → ")}`);
      return `ready in ${readyMs} ms on ${lastName(ready.sourcePath)} (states ${states.join(" → ")}); stage on the copy; ${T1.toFixed(2)} s vs ${T2.toFixed(2)} s distance ${apart.toFixed(1)} (same frame twice ${same.toFixed(2)}); play: ${reading.text}; no media error — ${Math.round(performance.now() - t0)} ms`;
    } finally {
      watching = false;
      refusals.stop();
      navigate({ view: "home" });
      try {
        await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => "Home after the fragmented-video block");
      } catch (e) {
        console.error("fragmented-video autotest: cleanup did not reach Home", e);
      }
      if (path) {
        await ipc.deleteProject(path).catch(() => {});
        await ipc.removeRecent(path).catch(() => {});
      }
    }
  });
}

async function runDamagedVideoBlocks(
  test: (name: string, fn: () => Promise<string> | string) => Promise<void>,
  fixturesDir: string,
): Promise<void> {
  const FILE = `${fixturesDir}\\damaged_h264.mp4`;
  const missing = (): string => `fixture ${FILE} is missing — run npm run fixtures`;
  const editorHook = (): DevHook | undefined => (window as unknown as { __tarotingDev?: DevHook }).__tarotingDev;
  const viewerHook = (): ViewerDevHook | undefined =>
    (window as unknown as { __tarotingViewerDev?: ViewerDevHook }).__tarotingViewerDev;
  const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
  const onScreen = (): string =>
    $(".editor") ? "editor" : $("#vw") ? "viewer" : $(".home") ? "home" : $("#settings-inner") ? "settings" : "?";
  /** The fixture as a project's media entry — the identity the cache keys. */
  const fixtureMedia = async (): Promise<{ info: MediaInfo; media: MediaRef }> => {
    assert(await ipc.pathExists(FILE), missing());
    const info = await ipc.probeMedia(FILE);
    assert(
      info.kind === "video" && info.width === DAMAGED_W && info.height === DAMAGED_H,
      `damaged_h264.mp4 probed as ${info.kind} ${String(info.width)}x${String(info.height)}, not a ${DAMAGED_W}x${DAMAGED_H} video`,
    );
    const media = must(importMediaAsClip(createProject("Autotest damaged video"), info).project.media[0], "importing the fixture made no media entry");
    return { info, media };
  };

  /** Mount the editor on `path` and wait for ITS hook (the previous mount's is
   *  still on window and would resolve at once). Back to Home on a timeout, so
   *  a mount that lands late cannot park the run in an editor. */
  const openEditor = async (path: string, what: string): Promise<DevHook> => {
    const prev = editorHook();
    navigate({ view: "editor", projectPath: path });
    try {
      return await until(
        () => {
          const h = editorHook();
          return h && h !== prev && $(".editor") ? h : null;
        },
        10_000,
        () => `the editor to mount on ${what} (on screen: ${onScreen()})`,
      );
    } catch (e) {
      navigate({ view: "home" });
      throw e;
    }
  };
  const toHome = async (): Promise<void> => {
    navigate({ view: "home" });
    await until(() => $(".home") && !$(".editor") && !$("#vw"), 5_000, () => `Home (on screen: ${onScreen()})`);
  };

  // The editor: nothing to press. Asserted in the order the mechanism runs —
  // the plain plan says Direct (the probe sees clean H.264: the trap), the
  // WebView refuses the raw file, THEN a repair plan answers with the instant
  // copy and the full repair behind it. While that repair is held: the clip
  // plays the instant copy, the bin says "Damaged", the stage covers the part
  // the copy has no picture for, and a quiet notice (not the error tone: the
  // file is damaged, nothing in the app failed) says it once. Released: the
  // full repair swaps in where the playhead stands, UPRIGHT (the orientation
  // SEI regression: a copy that kept it is turned and scaled back into
  // 512x384, so its size alone would pass), decodes on both sides of the
  // clean start, carries the flag into the session and the .trt — and a
  // reopen goes straight to it, with no notice: no repair runs then.
  await test("damaged-video-editor-repair", async () => {
    const t0 = performance.now();
    let path = "";
    let plans: ReturnType<typeof recordPlans> | null = null;
    const held: RepairHold = { hold: null, error: "" };
    const refusals = recordRefusals();
    const toasts = watchToasts(DAMAGED_TOAST);
    const unwatch: Array<() => void> = [];
    try {
      const { info, media: fixture } = await fixtureMedia();
      const cache = await clearCachedRepair(fixture);
      path = await ipc.newProjectPath("Autotest damaged video");
      await ipc.saveProject(path, importMediaAsClip(createProject("Autotest damaged video"), info).project);
      plans = recordPlans(ipc, isDamagedFixture, () => holdFirstFullRepair(held));
      const calls = plans.calls;

      const ed = await openEditor(path, "the damaged-video project");
      const mediaId = ed.session.project.media[0]?.id ?? "";
      assert(mediaId !== "", "the project mounted without its media");
      // The sequences as they happen: each Tauri event is its own task, so
      // the instant ready and the full ready are separate notifications.
      const states: string[] = [];
      const phases: string[] = [];
      const logState = (): void => {
        const st = ed.media.status.get()[mediaId];
        const s = st === undefined ? "none" : st.state === "ready" ? `ready on the ${copyName(st.sourcePath)}` : st.state === "failed" ? `failed "${st.message}"` : st.state;
        if (states[states.length - 1] !== s) states.push(s);
      };
      const logPhase = (): void => {
        const d = ed.media.damage.get()[mediaId];
        const s = d === undefined ? "healthy" : d.phase;
        if (phases[phases.length - 1] !== s) phases.push(s);
      };
      logState();
      logPhase();
      unwatch.push(ed.media.status.subscribe(logState), ed.media.damage.subscribe(logPhase));
      const evidence = (): string =>
        `states: ${states.join(" → ")}; damage: ${phases.join(" → ")}; plans: ${describePlans(calls)}; media errors: ${describeRefusals(refusals.list)}`;
      const stageVideo = (): string => {
        const v = ed.activeVideo();
        return v
          ? `the stage's <video> is on the ${copyName(urlPath(v.currentSrc))} at ${v.currentTime.toFixed(3)} s, readyState ${v.readyState}${v.seeking ? ", seeking" : ""}${v.error ? `, error ${v.error.code}` : ""}`
          : "the stage has no active <video>";
      };
      /** The stage's <video> on a copy, settled at the playhead `t`. */
      const settled = (isCopy: (p: string) => boolean, t: number) => (): HTMLVideoElement | null => {
        const v = ed.activeVideo();
        return v && isCopy(urlPath(v.currentSrc)) && !v.seeking && v.readyState >= 2 && Math.abs(v.currentTime - t) < 0.05 ? v : null;
      };
      const scrim = must($(".preview__overlay"), "no .preview__overlay status overlay in the stage");
      const canvas = must(scrim.parentElement, "the stage overlay has no canvas around it");
      const scrimSays = (): string => (paints(scrim) ? textOf(scrim) : "");
      const row = (): HTMLElement | null => $(`.media-row[data-id="${CSS.escape(mediaId)}"]`);
      const binLabel = (): HTMLElement | null => innermostWithText(row(), (t) => t === "Damaged");
      const binSays = (): string => textOf(row()?.querySelector(".media-row__status") ?? row());

      /* ---- 1. the instant copy plays, unasked ---- */
      // A "failed" that holds is final, no refusal within 3 s means this
      // WebView played the raw fixture, and the full repair arriving first
      // means the hold missed it: each fails at once, for its own reason.
      const tMount = performance.now();
      let failedAt = 0;
      await until(
        () => {
          const st = ed.media.status.get()[mediaId];
          if (st?.state === "failed") {
            failedAt ||= performance.now();
            if (performance.now() - failedAt > 500) throw new Error(`the damaged clip failed instead of playing an instant copy — ${evidence()}`);
          } else failedAt = 0;
          if (rawRefusal(refusals.list) === undefined && performance.now() - tMount > 3_000) {
            throw new Error(
              `this WebView raised no MediaError 3/4 on the raw damaged_h264.mp4 within 3 s — it plays the fixture directly (or refused it some other way), so nothing here exercises the repair — ${evidence()}`,
            );
          }
          if (st?.state === "ready" && isFullCopy(st.sourcePath)) {
            throw new Error(
              `the full repair played before any instant copy (${holdMissed(held)}) — ${evidence()}`,
            );
          }
          return st?.state === "ready" && isQuickCopy(st.sourcePath) ? st : null;
        },
        8_000,
        () => `the clip ready on its instant .quick.mp4 copy — ${evidence()}`,
      );
      const quickMs = Math.round(performance.now() - tMount);

      const first = calls[0];
      assert(
        first !== undefined && !first.repair && first.answer === "direct",
        `the first plan was not a plain one answered Direct (the probe calling the file clean): ${describePlans(calls)}`,
      );
      const refused = must(rawRefusal(refusals.list), `no MediaError 3/4 on the raw damaged_h264.mp4 — media errors: ${describeRefusals(refusals.list)}`);
      const repairCall = must(calls.find((c) => c.repair), `no repair plan was asked for — plans: ${describePlans(calls)}`);
      assert(repairCall.at >= refused.at, `the repair was planned before the WebView refused the file — ${evidence()}`);
      const note = must(repairCall.note, `the repair plan answered ${describePlans([repairCall])} with no repair note`);
      assert(
        note.quick === true && note.dropsHeaders === true && repairCall.file !== null && isQuickCopy(repairCall.file),
        `the repair plan answered ${describePlans([repairCall])} — expected the instant .quick.mp4 copy (quick) of a recipe that drops in-band headers (dropsHeaders)`,
      );
      assert(
        typeof note.damagedUntil === "number" && Math.abs(note.damagedUntil - DAMAGED_UNTIL) < 0.01,
        `the backend's scan put the damage until ${String(note.damagedUntil)} s, not at the fixture's first clean IDR, ${DAMAGED_UNTIL.toFixed(3)} s`,
      );
      const upgrade = must(repairCall.upgrade, `the instant copy's plan names no full repair behind it — ${describePlans([repairCall])}`);
      assert(
        isHeaderFreeCopy(upgrade.output),
        `the upgrade writes ${lastName(upgrade.output)}, not the .repairh.mp4 full repair of the header-dropping recipe its note names`,
      );
      assert(held.error === "", `the full repair's job:done could not be held: ${held.error}`);
      const hold = must(held.hold, "no hold was set on the full repair");
      const stray = heldOtherThan(hold, upgrade.jobId);
      assert(stray === "", stray);

      const dmg = must(ed.media.damage.get()[mediaId], `no damage record for the clip on its instant copy — ${evidence()}`);
      assert(
        dmg.phase === "repairing" && dmg.until !== null && Math.abs(dmg.until - DAMAGED_UNTIL) < 0.01,
        `the clip's damage record is ${JSON.stringify(dmg)} on the instant copy — expected repairing, until ${DAMAGED_UNTIL} s`,
      );

      // The bin says so, in the app's warning colour, with the range.
      const label = await until(
        () => {
          const l = binLabel();
          return paints(l) ? l : null;
        },
        1_500,
        () => `a rendered "Damaged" in the clip's bin row — it says "${binSays()}"`,
      );
      const tip = titleWithin(label, row());
      assert(
        DAMAGED_RANGE.test(tip) && /couldn't be read/.test(tip) && /repairing/.test(tip),
        `the bin's "Damaged" tooltip says "${tip}" — expected the unreadable range 0:00-0:02 and that it is repairing`,
      );
      const warn = warnRgb(label.parentElement ?? label);
      assert(
        sameRgb(cssRgb(getComputedStyle(label).color), warn),
        `the bin's "Damaged" is ${getComputedStyle(label).color}, not the app's --warn (${String(warn)})`,
      );
      // Told once, in the notice tone (src/ui/toast.ts): the file is damaged,
      // nothing in the app failed. The error tone (red, an alert, a
      // Diagnostics entry) on every open of a file that plays read as a fault.
      const toastEl = await until(() => toasts.list[0] ?? null, 1_500, () => `the "${DAMAGED_TOAST}" notice (none appeared)`);
      assert(paints(toastEl), `the "${DAMAGED_TOAST}" notice ${toastEl.isConnected ? "is in the page but not rendered" : "was gone before the instant copy played"}`);
      assert(
        toastEl.classList.contains("toast--notice") && !toastEl.classList.contains("toast--error"),
        `"${DAMAGED_TOAST}" is shown as class "${toastEl.className}" — expected the notice tone (toast--notice), not the error tone`,
      );

      // Playback is measured from here on: a video wired into the audio graph
      // (this fixture has a sound track) advances only while the graph PULLS
      // its audio — its clock is the audio renderer's. Under this harness
      // nothing does by default (master is left unconnected from the speakers
      // for silent runs, see audio-graph.ts, and a fresh mount has no
      // AudioContext activation): PLAYING, readyState 4, clock frozen. The
      // analyser tap is what pulls a silent graph. A release build connects
      // master to the destination, so a user's Play never meets this.
      assert(await ed.audioGraph.devEnsureRunning(), "the editor's AudioContext would not run, so no playback could be measured");
      ed.audioGraph.devMasterAnalyser();

      // Inside the damage the instant copy has no picture (it holds its first
      // good frame there, which reads as a frozen video): covered, on black.
      ed.engine.seek(IN_DAMAGE_T);
      const covered = await until(
        () => (/^Damaged section/.test(scrimSays()) ? scrimSays() : null),
        1_500,
        () => `the stage's "Damaged section" at ${IN_DAMAGE_T.toFixed(3)} s on the instant copy — the overlay ${paints(scrim) ? `says "${scrimSays()}"` : "is not shown"}`,
      );
      assert(/repairing/.test(covered), `the stage says "${covered}" while the full repair has not landed — expected that it is repairing`);
      const cr = canvas.getBoundingClientRect();
      for (const [fx, fy] of [[0.5, 0.5], [0.08, 0.5], [0.92, 0.92]] as const) {
        const hit = topWithin(canvas, cr.left + cr.width * fx, cr.top + cr.height * fy);
        assert(
          hit === scrim || scrim.contains(hit),
          `the instant copy's held frame is not covered at (${fx}, ${fy}) of the stage: ${describeHit(hit)} paints on top of "Damaged section"`,
        );
      }
      const coverBg = getComputedStyle(scrim).backgroundColor;
      assert((cssRgb(coverBg)?.[3] ?? 0) >= 0.99, `the "Damaged section" cover is ${coverBg}: not opaque, so the instant copy's frozen frame shows through`);

      // Past the damage the instant copy is the video itself: nothing over it,
      // and it decodes.
      ed.engine.seek(CLEAN_T);
      const qv = await until(settled(isQuickCopy, CLEAN_T), 3_000, () => `the instant copy settled at ${CLEAN_T.toFixed(3)} s — ${stageVideo()}`);
      assert(!/Damaged section|Preview unavailable/.test(scrimSays()), `at ${CLEAN_T.toFixed(3)} s, past the damage, the stage still says "${scrimSays()}"`);
      const quickDims = `${qv.videoWidth}x${qv.videoHeight}`;
      assert(qv.videoWidth === DAMAGED_W && qv.videoHeight === DAMAGED_H, `the instant copy plays at ${quickDims}, not ${DAMAGED_W}x${DAMAGED_H}`);
      ed.engine.play();
      let quickReading: Awaited<ReturnType<typeof playbackReading>>;
      try {
        quickReading = await playbackReading(qv, 500);
      } finally {
        ed.engine.pause();
      }
      assert(quickReading.ok, `the instant copy does not decode past the damage: ${quickReading.text}`);

      // The picture the full repair must match, from the lossless copy of the
      // clean tail, at a playhead nothing touches until the swap has landed.
      ed.engine.seek(REF_T);
      const rv = await until(settled(isQuickCopy, REF_T), 2_000, () => `the instant copy settled at ${REF_T.toFixed(3)} s — ${stageVideo()}`);
      await sleep(40);
      const ref = frameSignature(rv);
      assert(pictureSpread(ref) > 20, `the instant copy's frame at ${REF_T.toFixed(3)} s is flat (spread ${pictureSpread(ref).toFixed(1)}): nothing to compare the full repair against`);

      /* ---- 2. the full repair lands ---- */
      assert(
        !states.some((s) => s.endsWith("full repair")),
        `the full repair reached the editor while its job:done was held (a second plan answered it?) — ${evidence()}`,
      );
      const strayAtRelease = heldOtherThan(hold, upgrade.jobId);
      assert(strayAtRelease === "", strayAtRelease);
      const heldDones = hold.held;
      const tRelease = performance.now();
      hold.release();
      await until(
        () => {
          const st = ed.media.status.get()[mediaId];
          return st?.state === "ready" && isFullCopy(st.sourcePath) && ed.media.damage.get()[mediaId]?.phase === "recovered" ? st : null;
        },
        4_000,
        () => `ready on the full repair with the damage recovered — ${evidence()}`,
      );
      const swapMs = Math.round(performance.now() - tRelease);
      assert(toasts.list.length === 1, `"${DAMAGED_TOAST}" was shown ${toasts.list.length} times for one file in one session`);

      // The swap kept the playhead's frame, and that frame is upright.
      const fv = await until(
        settled(isFullCopy, REF_T),
        3_000,
        () => `the full repair on the stage at the playhead's ${REF_T.toFixed(3)} s after the swap — ${stageVideo()}`,
      );
      const fullDims = `${fv.videoWidth}x${fv.videoHeight}`;
      assert(fv.videoWidth === DAMAGED_W && fv.videoHeight === DAMAGED_H, `the full repair plays at ${fullDims}, not ${DAMAGED_W}x${DAMAGED_H}`);
      await sleep(40);
      const upright = pictureDistance(ref, frameSignature(fv));
      assert(
        upright < SAME_PICTURE,
        `the full repair's frame at ${REF_T.toFixed(3)} s is not the instant copy's picture (mean luma distance ${upright.toFixed(1)}, limit ${SAME_PICTURE}): turned or distorted — the orientation SEI reached the repair's decoder`,
      );

      const recovered = await until(
        () => {
          const l = binLabel();
          return paints(l) && /recovered/.test(titleWithin(l, row())) ? l : null;
        },
        1_500,
        () => `the bin's "Damaged" saying recovered — it says "${binSays()}", tooltip "${binLabel() ? titleWithin(binLabel()!, row()) : ""}"`,
      );
      const recoveredTip = titleWithin(recovered, row());

      // Inside the damage only a small label sits over the full repair: its
      // picture there is ffmpeg's recovered one, shown as it is.
      ed.engine.seek(IN_DAMAGE_T);
      await until(settled(isFullCopy, IN_DAMAGE_T), 2_000, () => `the full repair settled at ${IN_DAMAGE_T.toFixed(3)} s — ${stageVideo()}`);
      await until(
        () => scrimSays() === "Damaged section" || null,
        1_000,
        () => `the stage's "Damaged section" label over the recovered picture at ${IN_DAMAGE_T.toFixed(3)} s — the overlay ${paints(scrim) ? `says "${scrimSays()}"` : "is not shown"}`,
      );
      const lr = scrim.getBoundingClientRect();
      const cr2 = canvas.getBoundingClientRect();
      const share = (lr.width * lr.height) / Math.max(1, cr2.width * cr2.height);
      const cx = cr2.left + cr2.width / 2;
      const cy = cr2.top + cr2.height / 2;
      assert(
        share < 0.25 && !(cx >= lr.left && cx <= lr.right && cy >= lr.top && cy <= lr.bottom),
        `over the recovered picture "Damaged section" covers ${Math.round(share * 100)}% of the stage${share < 0.25 ? " and its centre" : ""} — it must be a small label, not a cover`,
      );

      // Played from just before its last recovered frame, it presents that
      // frame (1.433 s; ffmpeg concealed the garbage into flat frames, so a
      // still could not tell one from black) and then the clean ones: it
      // decodes on both sides of the clean start, where the instant copy has
      // no frame before it at all.
      ed.engine.seek(CROSS_FROM_T);
      const xv = await until(settled(isFullCopy, CROSS_FROM_T), 2_000, () => `the full repair settled at ${CROSS_FROM_T.toFixed(3)} s — ${stageVideo()}`);
      ed.engine.play();
      let cross: Awaited<ReturnType<typeof playbackReading>>;
      try {
        // 1400 ms, not 900: the copy has no frame from 1.433 s to the clean
        // start (ffmpeg dropped what it could not conceal), so 900 ms left
        // ~0.2 s after 2.0 for the frames `ok` counts, and a decoder that took
        // that long to resume failed the block in 2 of 5 runs (2026-10-07).
        cross = await playbackReading(xv, 1400);
      } finally {
        ed.engine.pause();
      }
      assert(
        cross.ok && cross.first >= 0 && cross.first < DAMAGED_UNTIL - 0.01 && cross.last >= DAMAGED_UNTIL,
        `the full repair, played from ${CROSS_FROM_T.toFixed(3)} s, did not present frames on both sides of the clean start at ${DAMAGED_UNTIL} s: ${cross.text}`,
      );
      assert(!/Damaged section/.test(scrimSays()), `paused past the damage the stage still says "${scrimSays()}"`);

      // The flag, in the session and on disk: the export reads the .trt, so
      // this is the half that reaches it.
      const m0 = (): MediaRef | undefined => ed.session.project.media[0];
      await until(
        () => m0()?.dropInbandHeaders === true || null,
        2_000,
        () => `dropInbandHeaders on the session's media (it is ${String(m0()?.dropInbandHeaders)})`,
      );
      const oldKeys = (m: MediaRef | undefined): string[] => Object.keys(m ?? {}).filter((k) => /paramsets/i.test(k));
      assert(oldKeys(m0()).length === 0, `the session's media also carries ${oldKeys(m0()).join(", ")} — a key from before the rename`);
      await ed.session.save();
      const disk = await ipc.loadProject(path);
      assert(
        disk.project.media[0]?.dropInbandHeaders === true,
        `the .trt on disk does not carry dropInbandHeaders (${String(disk.project.media[0]?.dropInbandHeaders)}) — the session stamped it, the save dropped it`,
      );
      assert(oldKeys(disk.project.media[0]).length === 0, `the .trt carries ${oldKeys(disk.project.media[0]).join(", ")} — a key from before the rename`);

      /* ---- 3. a later open goes straight to the full repair ---- */
      for (const u of unwatch.splice(0)) u();
      await toHome();
      const callsBefore = calls.length;
      const refusedBefore = refusals.list.length;
      const toastsBefore = toasts.list.length;
      const again = await openEditor(path, "the damaged-video project, reopened");
      const tReopen = performance.now();
      await until(
        () => {
          const st = again.media.status.get()[mediaId];
          return st?.state === "ready" && isFullCopy(st.sourcePath) && again.media.damage.get()[mediaId]?.phase === "recovered" ? st : null;
        },
        5_000,
        () => `the reopened clip ready on its full repair, damage recovered — status ${JSON.stringify(again.media.status.get()[mediaId] ?? null)}, damage ${JSON.stringify(again.media.damage.get()[mediaId] ?? null)}; plans since the reopen: ${describePlans(calls.slice(callsBefore))}`,
      );
      const reopenMs = Math.round(performance.now() - tReopen);
      const reopenCalls = calls.slice(callsBefore);
      assert(
        reopenCalls.length > 0 &&
          reopenCalls.every((c) => c.repair && c.file !== null && isHeaderFreeCopy(c.file) && c.note?.quick !== true && c.upgrade === undefined),
        `the reopen planned [${describePlans(reopenCalls)}] — a flagged file whose .repairh.mp4 full repair is cached must plan that copy only`,
      );
      const rerefused = refusals.list.slice(refusedBefore).filter((r) => isDamagedFixture(r.src));
      assert(rerefused.length === 0, `the reopen handed the WebView the raw file again: ${describeRefusals(rerefused)}`);
      const reopenLabel = await until(
        () => {
          const l = binLabel();
          return paints(l) ? l : null;
        },
        1_500,
        () => `a rendered "Damaged" in the reopened bin row — it says "${binSays()}"`,
      );
      // No repair runs on this open, so there is nothing to tell: the bin and
      // the stage still say "Damaged", and a notice on every open of a file
      // that plays would be noise. Counted after the clip went ready — the
      // manager tells it in the same task as the plan's answer.
      const reopenToasts = toasts.list.length - toastsBefore;
      assert(reopenToasts === 0, `the reopen, which found the recovered copy and ran no repair, showed "${DAMAGED_TOAST}" ${reopenToasts} time(s)`);

      return `${cache}; plain plan → Direct; WebView refused the raw file (${refused.code}: "${refused.message.slice(0, 60)}"); repair plan → ${describePlans([repairCall])}; instant copy ready ${quickMs} ms after mount (${quickDims}), its full repair held (${heldDones} job:done); bin "Damaged" in --warn, tooltip "${tip}"; a notice once, not in the error tone; stage "${covered}" on black over ${IN_DAMAGE_T.toFixed(2)} s; instant copy past the damage: ${quickReading.text}; released → full repair in ${swapMs} ms at the playhead (${fullDims}, luma distance ${upright.toFixed(1)} from the instant copy's frame: upright); bin "${recoveredTip}"; a ${Math.round(share * 100)}% "Damaged section" label over its recovered part; played across ${DAMAGED_UNTIL} s: ${cross.text}; dropInbandHeaders in session + .trt; reopen → ${describePlans(reopenCalls)} in ${reopenMs} ms, raw file untouched, bin "${textOf(reopenLabel)}", no notice on the reopen — ${Math.round(performance.now() - t0)} ms`;
    } finally {
      for (const u of unwatch) u();
      // Handed over before leaving: a held done must not outlive the block.
      held.hold?.release();
      plans?.restore();
      refusals.stop();
      toasts.stop();
      try {
        await toHome();
      } catch (e) {
        console.error("damaged-video autotest: cleanup did not reach Home", e);
      }
      if (path) {
        await ipc.deleteProject(path).catch(() => {});
        await ipc.removeRecent(path).catch(() => {});
      }
      // The next block (and the next run) must meet the instant phase again.
      const left = await removeCacheFiles(plannedFiles(plans?.calls ?? []));
      if (left.length) console.error("damaged-video autotest: repair copies left in the cache", left);
    }
  });

  // The viewer: nothing to press either. The WebView refuses the raw file,
  // the instant copy plays unasked under a "Damaged video" pill, the seek bar
  // shades the unreadable range, and the part the copy has no picture for is
  // covered and labelled. Released, the full repair swaps in WHILE PLAYING —
  // no "Can't show this file", no loading state, no src dropped between the
  // two, the video still playing from where it was — upright, with nothing
  // over its recovered part. A revisit plays the cached full repair at once.
  // The viewer is mounted on a still first and files are opened through the
  // real Explorer route (debugPushOpenPath), which swaps the shown file in place.
  await test("damaged-video-viewer-repair", async () => {
    const t0 = performance.now();
    const STILL = `${fixturesDir}\\photo.png`;
    const { currentSession, settingsStore, updateSettings } = await import("../core/session");
    const openWithBefore = settingsStore.get().openWith;
    let plans: ReturnType<typeof recordPlans> | null = null;
    const held: RepairHold = { hold: null, error: "" };
    const refusals = recordRefusals();
    let observer: MutationObserver | null = null;
    const vwVideo = (): HTMLVideoElement | null => $<HTMLVideoElement>("#vw-video");
    const stage = (): HTMLElement | null => $("#vw-stage");
    const pill = (): HTMLElement | null => innermostWithText($("#vw-top"), (t) => t.startsWith("Damaged video"));
    const coverLabel = (): HTMLElement | null => {
      const l = innermostWithText(stage(), (t) => t.startsWith("Damaged section"));
      return paints(l) ? l : null;
    };
    /** What paints topmost at a point of the stage. The viewer's cover and its
     *  label opt out of pointer events on purpose (a click must reach the
     *  video), which hides them from elementFromPoint — so every stage child
     *  but the media is made hit-testable for the probe, and put back. */
    const topmostInStage = (x: number, y: number): Element | null => {
      const s = must(stage(), "#vw-stage is gone");
      const media = [vwVideo(), $("#vw-img")];
      const touched: Array<[HTMLElement, string]> = [];
      for (const el of Array.from(s.querySelectorAll<HTMLElement>("*"))) {
        if (media.some((m) => m !== null && (m === el || m.contains(el)))) continue;
        if (getComputedStyle(el).pointerEvents === "none") {
          touched.push([el, el.style.pointerEvents]);
          el.style.pointerEvents = "auto";
        }
      }
      try {
        return topWithin(s, x, y);
      } finally {
        for (const [el, v] of touched) el.style.pointerEvents = v;
      }
    };
    /** The picture shows at a point of the video: nothing of the stage over it. */
    const pictureAt = (v: HTMLVideoElement, fx: number, fy: number): { shows: boolean; hit: Element | null } => {
      const r = v.getBoundingClientRect();
      const hit = topmostInStage(r.left + r.width * fx, r.top + r.height * fy);
      return { shows: hit === v || hit === stage(), hit };
    };
    const viewerState = (): string => {
      const d = viewerHook();
      const v = vwVideo();
      return [
        `#vw ${$("#vw") ? "mounted" : "ABSENT"}`,
        `dev ${d ? `on ${lastName(d.path())}, class ${String(d.lastClass)}, job ${String(d.jobId)}, loads ${d.loads}` : "ABSENT"}`,
        `status "${paints($("#vw-status")) ? textOf($("#vw-status")) : ""}"`,
        `pill "${paints(pill()) ? textOf(pill()) : ""}"`,
        `video ${v ? `${v.videoWidth}x${v.videoHeight} rs${v.readyState} at ${v.currentTime.toFixed(2)} on the ${copyName(urlPath(v.currentSrc))}${v.paused ? ", paused" : ""}${v.error ? ` error ${v.error.code}` : ""}` : "none"}`,
        `plans: ${describePlans(plans?.calls ?? [])}`,
        `media errors: ${describeRefusals(refusals.list)}`,
      ].join("; ");
    };
    /** Seek `v` and wait for it to land. A frame is required only where the
     *  file has one: the instant copy's video starts at the clean IDR, so
     *  before it the element can stop at metadata (what WebView2 shows there,
     *  the held first frame, is not this block's question — the cover is). */
    const settledAt = async (v: HTMLVideoElement, t: number, what: string): Promise<void> => {
      const minReady = t < DAMAGED_UNTIL && isQuickCopy(urlPath(v.currentSrc)) ? 1 : 2;
      v.currentTime = t;
      await until(() => !v.seeking && v.readyState >= minReady && Math.abs(v.currentTime - t) < 0.05, 2_000, () => `${what} to settle at ${t.toFixed(3)} s — ${viewerState()}`);
    };
    // What the viewer did, as it did it: an offer it must no longer make, the
    // status card's every text, and every src/hidden change of the <video>
    // (old values, so a drop and a re-set within one task both show).
    const offers: string[] = [];
    const statusTexts: string[] = [];
    /** When each of statusTexts was seen (performance.now()). */
    const statusAt: number[] = [];
    const videoChanges: string[] = [];
    /** The status card's text while it is shown, "" while it is not - and ""
     *  while the card is the COVER's label (viewer__status--passive: "Damaged
     *  section · ..." over the picture of the instant copy), which is painted
     *  the moment the copy is handed over and is asserted on its own below. */
    const cardText = (): string => {
      const card = $("#vw-status");
      if (!paints(card) || card.classList.contains("viewer__status--passive")) return "";
      return textOf($("#vw-status .viewer__status-text") ?? card);
    };
    const record = (list: MutationRecord[]): void => {
      if ($("#vw-prepare") && offers.length === 0) offers.push(`Prepare preview under "${textOf($("#vw-status"))}"`);
      const s = cardText();
      if (s !== "" && statusTexts[statusTexts.length - 1] !== s) {
        statusTexts.push(s);
        statusAt.push(performance.now());
      }
      const runs = new Map<string, Array<string | null>>();
      for (const r of list) {
        if (r.type !== "attributes" || r.target !== vwVideo() || r.attributeName === null) continue;
        const key = r.attributeName;
        if (!runs.has(key)) runs.set(key, []);
        runs.get(key)!.push(r.oldValue);
      }
      for (const [attr, olds] of runs) {
        const now = vwVideo()?.getAttribute(attr) ?? null;
        const values = [...olds, now];
        for (let i = 1; i < values.length; i++) {
          const shown = (x: string | null): string => (x === null ? "none" : attr === "src" ? copyName(urlPath(x)) : JSON.stringify(x));
          videoChanges.push(`${attr} ${shown(values[i - 1] ?? null)} → ${shown(values[i] ?? null)}`);
        }
      }
    };
    const showStill = async (dev: ViewerDevHook): Promise<void> => {
      await ipc.debugPushOpenPath(STILL);
      await until(
        () => {
          const img = $<HTMLImageElement>("#vw-img");
          return lastName(dev.path()) === "photo.png" && img?.complete && img.naturalWidth === 1920 && paints(img);
        },
        4_000,
        () => `photo.png shown — ${viewerState()}`,
      );
    };
    try {
      const { media: fixture } = await fixtureMedia();
      assert(await ipc.pathExists(STILL), `fixture ${STILL} is missing — run npm run fixtures`);
      const cache = await clearCachedRepair(fixture);
      plans = recordPlans(ipc, isDamagedFixture, () => holdFirstFullRepair(held));
      const calls = plans.calls;
      if (openWithBefore !== "viewer") await updateSettings({ openWith: "viewer" });
      await ipc.debugPushOpenPath(STILL);
      const dev = await until(
        () => {
          const d = viewerHook();
          return $("#vw") && d && lastName(d.path()) === "photo.png" ? d : null;
        },
        5_000,
        () => `the viewer on photo.png (on screen: ${onScreen()})`,
      );
      observer = new MutationObserver(record);
      observer.observe(must($("#vw"), "#vw is gone"), {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["src", "hidden"],
      });

      /* ---- 1. the instant copy plays, unasked ---- */
      const tOpen = performance.now();
      // What the card SHOWS once the plan has named the instant copy, sampled
      // by the poll below: a card left as it was (the same text set again is
      // no mutation, so the recorder above never sees it) shows only here.
      const cardWhileMade: string[] = [];
      await ipc.debugPushOpenPath(FILE);
      const v = await until(
        () => {
          const asked = calls.find((c) => c.repair);
          const shown = cardText();
          const made = asked !== undefined && asked.answeredAt !== null && asked.note?.quick === true;
          if (made && shown !== "" && !cardWhileMade.includes(shown)) cardWhileMade.push(shown);
          if (offers.length) throw new Error(`the viewer offered ${offers[0]} for a damaged file — ${viewerState()}`);
          if (rawRefusal(refusals.list) === undefined && performance.now() - tOpen > 3_000) {
            throw new Error(`this WebView raised no MediaError 3/4 on the raw damaged_h264.mp4 within 3 s, so nothing here exercises the repair — ${viewerState()}`);
          }
          const x = vwVideo();
          if (x && isFullCopy(urlPath(x.currentSrc))) {
            throw new Error(`the full repair played before any instant copy (${holdMissed(held)}) — ${viewerState()}`);
          }
          // Metadata, not a frame: the copy autoplays from 0, where its video
          // has no sample yet (see settledAt).
          return isDamagedFixture(dev.path()) && x && isQuickCopy(urlPath(x.currentSrc)) && x.readyState >= 1 ? x : null;
        },
        6_000,
        () => `the instant .quick.mp4 copy in #vw-video — ${viewerState()}`,
      );
      const quickMs = Math.round(performance.now() - tOpen);
      // The card's every text until the instant copy played (checked below).
      const preparingTexts = statusTexts.slice();
      const preparingAt = statusAt.slice();
      assert(dev.lastClass === "direct", `damaged_h264.mp4 classified ${String(dev.lastClass)}, not direct — the repair must come from the WebView's refusal, not the classifier`);
      const refused = must(rawRefusal(refusals.list), `the instant copy plays with no MediaError 3/4 on the raw file — media errors: ${describeRefusals(refusals.list)}`);
      const repairCall = must(calls.find((c) => c.repair), `no repair plan was asked for — ${viewerState()}`);
      assert(repairCall.at >= refused.at, `the repair was planned before the WebView refused the file — ${viewerState()}`);
      const note = repairCall.note;
      assert(
        note?.quick === true && note.dropsHeaders === true && typeof note.damagedUntil === "number" && Math.abs(note.damagedUntil - DAMAGED_UNTIL) < 0.01,
        `the repair plan answered ${describePlans([repairCall])} — expected the instant copy (quick) of a header-dropping recipe, damaged until ${DAMAGED_UNTIL} s`,
      );
      const upgrade = must(repairCall.upgrade, `the instant copy's plan names no full repair behind it — ${describePlans([repairCall])}`);
      assert(
        isHeaderFreeCopy(upgrade.output),
        `the upgrade writes ${lastName(upgrade.output)}, not the .repairh.mp4 full repair of the header-dropping recipe its note names`,
      );
      assert(held.error === "", `the full repair's job:done could not be held: ${held.error}`);
      const hold = must(held.hold, "no hold was set on the full repair");
      const stray = heldOtherThan(hold, upgrade.jobId);
      assert(stray === "", stray);
      // Until the instant copy played the card named the damage and gave no
      // number: "preparing" and nothing else, from the refusal (the plan still
      // being asked) through the copy being made - a percent there would be
      // the stream copy's own, and it ran backwards when the full repair's
      // began. No card at all is accepted — a copy already cached (see
      // clearCachedRepair), or one whose job:done beat the plan's answer.
      const answeredAt = must(repairCall.answeredAt, `the repair plan has no answer recorded — ${describePlans([repairCall])}`);
      const unnamed = preparingTexts.filter((t) => !/^Damaged video\s*·\s*preparing$/.test(t));
      assert(
        unnamed.length === 0,
        `before the instant copy played the card said ${unnamed.map((t) => `"${t}"`).join(", ")} — expected "Damaged video" and what is happening, with no percent`,
      );
      const whileMade = [...preparingTexts.filter((_, i) => (preparingAt[i] ?? 0) >= answeredAt), ...cardWhileMade].filter(
        (t, i, all) => all.indexOf(t) === i && !/^Damaged video\s*·\s*preparing$/.test(t),
      );
      assert(
        whileMade.length === 0,
        `while the instant copy was made the card said ${whileMade.map((t) => `"${t}"`).join(", ")} — expected "Damaged video · preparing"`,
      );
      const quickDims = `${v.videoWidth}x${v.videoHeight}`;
      assert(v.videoWidth === DAMAGED_W && v.videoHeight === DAMAGED_H, `the instant copy shows at ${quickDims}, not ${DAMAGED_W}x${DAMAGED_H}`);

      // The pill, beside the name: damaged, repairing, and the range.
      const p = await until(() => (paints(pill()) ? pill() : null), 1_500, () => `a rendered "Damaged video" pill in the top bar — ${viewerState()}`);
      const pillRepairing = textOf(p);
      assert(/^Damaged video\s*·\s*repairing/.test(pillRepairing), `the pill says "${pillRepairing}" while the full repair has not landed`);
      const pillTip = titleWithin(p, $("#vw"));
      assert(DAMAGED_RANGE.test(pillTip) && /couldn't be read/.test(pillTip), `the pill's tooltip says "${pillTip}" — expected the unreadable range 0:00-0:02`);

      // Paused inside the damage: the bar shades [0, 2 s] and the stage covers
      // the part the copy has no picture for.
      v.pause();
      await settledAt(v, 0.5, "the instant copy");
      const seek = must($("#vw-seek"), "no #vw-seek bar");
      assert(paints($("#vw-bar")) && paints(seek), "the seek bar is not rendered over the instant copy");
      const sr = seek.getBoundingClientRect();
      const wantW = (sr.width * DAMAGED_UNTIL) / v.duration;
      const shades = Array.from(seek.querySelectorAll<HTMLElement>("*")).filter((el) => {
        if (!paints(el)) return false;
        const r = el.getBoundingClientRect();
        return Math.abs(r.left - sr.left) <= 2 && Math.abs(r.width - wantW) <= 4 && r.height > 0;
      });
      const warn = warnRgb(seek);
      const shade = must(
        shades.find((el) => sameRgb(cssRgb(getComputedStyle(el).backgroundColor), warn)) ?? shades[0],
        `nothing on the seek bar spans the damaged ${DAMAGED_UNTIL} s of ${v.duration.toFixed(2)} s (${wantW.toFixed(1)} of ${sr.width.toFixed(1)} px from its left edge) — the bar holds ${Array.from(seek.querySelectorAll<HTMLElement>("*")).map((el) => { const r = el.getBoundingClientRect(); return `${describeHit(el)} ${(r.left - sr.left).toFixed(1)}+${r.width.toFixed(1)} px`; }).join(", ")}`,
      );
      const shadeBg = getComputedStyle(shade).backgroundColor;
      assert(sameRgb(cssRgb(shadeBg), warn), `the damaged range on the seek bar is ${shadeBg}, not a tint of the app's --warn (${String(warn)})`);
      const shadeText = `${shade.getBoundingClientRect().width.toFixed(1)} of ${sr.width.toFixed(1)} px (${DAMAGED_UNTIL} of ${v.duration.toFixed(3)} s)`;
      const label = await until(coverLabel, 1_000, () => `a "Damaged section" label over the instant copy at 0.5 s — ${viewerState()}`);
      assert(/repairing/.test(textOf(label)), `the stage says "${textOf(label)}" while the full repair has not landed`);
      for (const [fx, fy] of [[0.5, 0.5], [0.1, 0.5], [0.9, 0.9]] as const) {
        const at = pictureAt(v, fx, fy);
        assert(!at.shows, `the instant copy's held frame shows at (${fx}, ${fy}) under "${textOf(label)}" (${describeHit(at.hit)} is on top)`);
      }
      const edge = pictureAt(v, 0.1, 0.5).hit;
      let coverEl: Element | null = edge;
      while (coverEl !== null && coverEl !== stage() && (cssRgb(getComputedStyle(coverEl).backgroundColor)?.[3] ?? 0) < 0.99) coverEl = coverEl.parentElement;
      assert(coverEl !== null && coverEl !== stage(), `what covers the instant copy (${describeHit(edge)}) is not opaque: its frozen frame shows through`);

      // Past the damage: no cover, the copy is the picture.
      await settledAt(v, CLEAN_T, "the instant copy");
      assert(coverLabel() === null, `past the damage the stage still says "${textOf(coverLabel())}"`);
      const clear = pictureAt(v, 0.1, 0.5);
      assert(clear.shows, `past the damage the instant copy is still covered by ${describeHit(clear.hit)}`);
      const ref = await probeFrame(v.currentSrc, REF_T);
      assert(pictureSpread(ref.sig) > 20, `the instant copy's frame at ${REF_T.toFixed(3)} s is flat (spread ${pictureSpread(ref.sig).toFixed(1)}): nothing to compare the full repair against`);

      /* ---- 2. the full repair swaps in while it plays ---- */
      const swapFrom = 2.05;
      await settledAt(v, swapFrom, "the instant copy");
      void v.play().catch(() => {});
      await until(() => !v.paused && v.currentTime > swapFrom + 0.03, 1_500, () => `the instant copy playing from ${swapFrom} s — ${viewerState()}`);
      const textsBefore = statusTexts.length;
      const changesBefore = videoChanges.length;
      const strayAtRelease = heldOtherThan(hold, upgrade.jobId);
      assert(strayAtRelease === "", strayAtRelease);
      const heldDones = hold.held;
      const tRelease = performance.now();
      hold.release();
      const fv = await until(
        () => {
          const x = vwVideo();
          if (x?.ended) throw new Error(`the instant copy played to its end before the full repair swapped in — ${viewerState()}`);
          return x && isFullCopy(urlPath(x.currentSrc)) && x.readyState >= 2 ? x : null;
        },
        3_000,
        () => `the full repair in #vw-video — ${viewerState()}`,
      );
      await until(() => !fv.paused || null, 1_000, () => `the full repair to keep playing after the swap — ${viewerState()}`);
      const swapMs = Math.round(performance.now() - tRelease);
      const swapAt = fv.currentTime;
      assert(swapAt >= swapFrom, `the swap restarted the video: the full repair is at ${swapAt.toFixed(2)} s, the instant copy was past ${swapFrom} s`);
      const swapTexts = statusTexts.slice(textsBefore);
      assert(swapTexts.length === 0, `the swap flashed ${swapTexts.map((t) => `"${t}"`).join(", ")} over a playing video`);
      const swapChanges = videoChanges.slice(changesBefore);
      assert(
        !swapChanges.some((c) => /^src .* → none$/.test(c) || /^hidden .* → ""$/.test(c)),
        `the swap emptied or hid the <video> on the way: ${swapChanges.join(", ")}`,
      );
      await until(
        () => /^Damaged video\s*·\s*recovered/.test(paints(pill()) ? textOf(pill()) : "") || null,
        1_000,
        () => `the pill saying recovered — ${viewerState()}`,
      );
      const fullDims = `${fv.videoWidth}x${fv.videoHeight}`;
      assert(fv.videoWidth === DAMAGED_W && fv.videoHeight === DAMAGED_H, `the full repair shows at ${fullDims}, not ${DAMAGED_W}x${DAMAGED_H}`);
      const fullFrame = await probeFrame(fv.currentSrc, REF_T);
      const upright = pictureDistance(ref.sig, fullFrame.sig);
      assert(
        upright < SAME_PICTURE,
        `the full repair's frame at ${REF_T.toFixed(3)} s is not the instant copy's picture (mean luma distance ${upright.toFixed(1)}, limit ${SAME_PICTURE}): turned or distorted — the orientation SEI reached the repair's decoder`,
      );
      fv.pause();
      await settledAt(fv, CLEAN_T, "the full repair");
      void fv.play().catch(() => {});
      const reading = await playbackReading(fv, 400);
      assert(reading.ok, `the full repair does not decode in the viewer: ${reading.text}`);

      // Its recovered part is shown as it is: nothing covers it.
      fv.pause();
      await settledAt(fv, 0.5, "the full repair");
      assert(coverLabel() === null, `the recovered part is still labelled "${textOf(coverLabel())}"`);
      const shown = pictureAt(fv, 0.1, 0.5);
      assert(shown.shows, `the full repair's recovered part is covered by ${describeHit(shown.hit)}`);

      /* ---- 3. a revisit plays the cached full repair at once ---- */
      await showStill(dev);
      const callsBefore = calls.length;
      const refusedBefore = refusals.list.length;
      const tRevisit = performance.now();
      await ipc.debugPushOpenPath(FILE);
      const again = await until(
        () => {
          const x = vwVideo();
          return isDamagedFixture(dev.path()) && x && isFullCopy(urlPath(x.currentSrc)) && x.readyState >= 2 ? x : null;
        },
        4_000,
        () => `damaged_h264.mp4 straight back as its cached full repair — ${viewerState()}`,
      );
      const revisitMs = Math.round(performance.now() - tRevisit);
      assert(dev.jobId === null, `revisiting a repaired file started job ${String(dev.jobId)}`);
      const revisitCalls = calls.slice(callsBefore);
      assert(
        revisitCalls.length > 0 && revisitCalls.every((c) => c.repair && c.file !== null && isHeaderFreeCopy(c.file) && c.upgrade === undefined),
        `the revisit planned [${describePlans(revisitCalls)}] — expected the cached .repairh.mp4 full repair only`,
      );
      const rerefused = refusals.list.slice(refusedBefore).filter((x) => isDamagedFixture(x.src));
      assert(rerefused.length === 0, `the revisit handed the WebView the raw file again: ${describeRefusals(rerefused)}`);
      const revisitPill = await until(() => (paints(pill()) ? textOf(pill()) : null), 1_000, () => `the "Damaged video" pill on the revisit — ${viewerState()}`);
      assert(offers.length === 0, `the viewer offered ${offers[0] ?? ""} for a damaged file`);

      /* ---- 4. out, cleanly ---- */
      const back = must($<HTMLButtonElement>("#vw-back"), "no #vw-back");
      assert(paints(back), "#vw-back is not rendered");
      back.click();
      await until(() => $(".home") && !$("#vw"), 4_000, () => `Home after #vw-back (on screen: ${onScreen()})`);
      assert(!again.hasAttribute("src"), "the closed viewer's <video> still holds the full repair (decoder + file handle kept)");
      assert(viewerHook() === undefined, "__tarotingViewerDev survived the viewer's dispose");
      assert(currentSession.get() === null, `a project session is current after the viewer closed (${currentSession.get()?.path ?? ""})`);
      return `${cache}; photo.png → damaged_h264.mp4: class direct, WebView refused it (${refused.code}), no offer; repair plan → ${describePlans([repairCall])}; card ${preparingTexts.length ? preparingTexts.map((t) => `"${t}"`).join(" → ") : "never shown"}; instant copy (${quickDims}) up ${quickMs} ms after the open, its full repair held (${heldDones} job:done); pill "${pillRepairing}" ("${pillTip}"); seek bar shaded ${shadeText} in ${shadeBg}; "${textOf(label)}" covering it at 0.5 s, nothing at ${CLEAN_T.toFixed(2)} s; released while playing → full repair in ${swapMs} ms, still playing at ${swapAt.toFixed(2)} s, no status flash, <video> changes: ${swapChanges.join(", ") || "none"}; ${fullDims}, luma distance ${upright.toFixed(1)} from the instant copy's frame (upright); ${reading.text}; nothing over the recovered part; revisit → ${describePlans(revisitCalls)} in ${revisitMs} ms, pill "${revisitPill}", no job, raw file untouched; #vw-back → Home, src released — ${Math.round(performance.now() - t0)} ms`;
    } finally {
      observer?.disconnect();
      held.hold?.release();
      plans?.restore();
      refusals.stop();
      try {
        if (settingsStore.get().openWith !== openWithBefore) await updateSettings({ openWith: openWithBefore });
      } catch {
        // A failed settings write must not mask the block's own failure.
      }
      try {
        await toHome();
      } catch (e) {
        console.error("damaged-video autotest: cleanup did not reach Home", e);
      }
      // The next run must meet the instant phase again.
      const left = await removeCacheFiles(plannedFiles(plans?.calls ?? []));
      if (left.length) console.error("damaged-video autotest: repair copies left in the cache", left);
    }
  });
}
