// Canvas direct-manipulation overlay (plan D3). A single .stage-overlay div over
// the preview canvas hosts a selection box (border + 4 corner handles) and the
// crop chrome (dim veil, ghost outline, 8 handles). Click selects the topmost
// clip under the playhead; drag/scale edit position and scale (auto-keyed when
// the clip already animates that prop group); double-click enters Slides-style
// crop mode whose three gestures are the closed-form ops from canvas-math.ts.
//
// Performance: children are created ONCE and toggled; per-tick work is a handful
// of style writes, gated so they only fire when the underlying values changed.
// Nothing here runs — the overlay stays display:none — unless something is
// selected or crop mode is open.

import { sourceTime } from "../../core/time";
import type { Clip, ClipTransform, MediaRef, ProjectFile } from "../../core/types";
import type { Store } from "../../core/store";
import { defaultTransform, findClip, setKeyframe, setPositionKeyframes, updateClip } from "../../core/project";
import { evalKfs } from "../../core/anim";
import { mediaUrl } from "../../core/ipc";
import { settingsStore } from "../../core/session";
import type { Scheduler } from "../playback/scheduler";
import type { PlaybackEngine } from "../playback/engine";
import type { ProjectSession } from "../../core/session";
import type { Stage } from "./preview";
import { cssFont } from "../media/generators";
import { fillTextBox } from "../media/styled-text";
import {
  type Axis,
  type PoseState,
  type WindowHandle,
  axisMatrix,
  clampCrop,
  displayRect,
  fit,
  ghostDrag,
  ghostResize,
  snapToCenter,
  windowHandleDrag,
  SCALE_MAX,
  SCALE_MIN,
} from "./canvas-math";

export interface OverlayCtx {
  stage: Stage;
  scheduler: Scheduler;
  engine: PlaybackEngine;
  session: ProjectSession;
  selection: Store<string | null>;
  refresh(): void;
  /** The URL the stage actually PLAYS for a video — the proxy or remux when
   *  the media manager made one, the original file when it plays as-is — or
   *  null while no playback plan is ready. The crop ghost decodes from this,
   *  exactly as the scheduler's urlFor does, because the original of a proxied
   *  source (ProRes, 10-bit, HEVC without the extension, AVI/xvid, GIF) is the
   *  very file the WebView cannot decode: a ghost built from it stayed blank.
   *  Absent or null falls back to the original file. */
  playbackUrl?(media: MediaRef): string | null;
  /** Called once each time a move, scale or crop drag stops being live
   *  (`CanvasOverlay.gestureActive` turns false) — committed by its pointerup,
   *  or reverted by Escape, a cancelled pointer, `cancelGesture` or dispose.
   *  It runs AFTER the drag's final project state is in place, with
   *  `gestureActive()` already false. A committed drag notifies no store
   *  subscriber on its way out (commitFrom records history only; the live
   *  edits were all replace()d), so a panel that skipped its rebuilds while
   *  the drag ran must rebuild here. */
  onGestureEnd?(): void;
}

/** What `mountCanvasOverlay` hands back. */
export interface CanvasOverlay {
  /** True while a move, scale or crop drag is editing the project: from the
   *  moment it arms (a move or scale press past the dead-zone; a crop press at
   *  once) until it is committed or reverted. A press still inside the
   *  dead-zone is a selection, not a drag, and reads false. Every live edit
   *  goes through session.replace(), one per pointermove, so a store
   *  subscriber can read this to skip per-move work and rebuild once on
   *  `OverlayCtx.onGestureEnd`. */
  gestureActive(): boolean;
  /** Drop any drag in flight — revert its uncommitted edits, release its
   *  pointer, hide the snap guides — exactly as Escape does, but WITHOUT
   *  touching the selection or leaving crop mode: the caller is taking the
   *  canvas away (entering theater), not asking to deselect. A press still
   *  inside the dead-zone is dropped too, so a later move cannot arm it.
   *  Idempotent; a no-op when nothing is in flight. */
  cancelGesture(): void;
  dispose(): void;
}

const CORNER_HANDLES: WindowHandle[] = ["nw", "ne", "se", "sw"];
const ALL_HANDLES: WindowHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);

// Center-snap catch radius, in SCREEN px. Divided by the stage scale at drag
// time to get the project-px threshold, so the snap zone is a constant on-screen
// distance regardless of how large the canvas is rendered.
const SNAP_SCREEN_PX = 8;

// Drag dead-zone, in CLIENT px (mirrors the timeline's maybe-move threshold in
// interactions.ts). A gesture stays "pending" — pure select, zero mutation and
// zero history — until the pointer travels this far from its down point; only
// then does it arm, capture the undo baseline, and start editing. Applied deltas
// still measure from the ORIGINAL down point, so crossing the zone does not shift
// the gesture's reference frame.
const MOVE_THRESHOLD_PX = 4;

/** setPointerCapture throws for synthesized/inactive pointers (autotest); the
 *  gesture still works because our listeners live on the overlay element. */
function capture(el: HTMLElement, pointerId: number): void {
  try { el.setPointerCapture(pointerId); } catch { /* synthetic pointer */ }
}

/** Whether a pointer event reports the primary button (bit 0 of `buttons`)
 *  held. */
function primaryHeld(e: PointerEvent): boolean {
  return (e.buttons & 1) !== 0;
}

/** True when a move proves the drag's button is already up. Judged only for a
 *  gesture whose pointerdown reported the button held: a real pointer always
 *  does, while a synthesized one (the in-app E2E builds its events with
 *  `button` but no `buttons`) reports 0 throughout and cannot be judged at
 *  all — so it must not read as released on its first move. */
function primaryReleased(heldAtDown: boolean, e: PointerEvent): boolean {
  return heldAtDown && !primaryHeld(e);
}

/** Resolved pose of a clip at a timeline time, honoring keyframes. Everything in
 *  project-canvas px / source px, pre stage scale. */
interface ResolvedPose {
  x: number;
  y: number;
  scale: number;
  opacity: number;
  crop: { x: number; y: number; w: number; h: number };
  axis: Axis;
  srcW: number;
  srcH: number;
}

function transformOf(clip: Clip): ClipTransform {
  return clip.transform ?? defaultTransform();
}

/** Evaluate a clip's pose at timeline time t (keyframes override statics). When
 *  `out` is supplied the result is written into it (zero-alloc, mirroring the
 *  scheduler's SCRATCH transform) instead of allocating a fresh pose; callers
 *  that keep the pose past the current frame (gesture snapshots) must NOT pass a
 *  shared scratch. */
function resolvePose(
  clip: Clip,
  media: MediaRef,
  project: { width: number; height: number },
  t: number,
  out?: ResolvedPose,
): ResolvedPose {
  const tr = transformOf(clip);
  const srcW = Math.max(1, media.width ?? project.width);
  const srcH = Math.max(1, media.height ?? project.height);
  const kfs = clip.keyframes;
  let x = tr.x;
  let y = tr.y;
  let scale = tr.scale;
  let opacity = tr.opacity;
  if (kfs) {
    const s = sourceTime(clip, t - clip.timelineStart);
    // Length-based gates, NOT truthiness: schema.rs types keyframes as
    // Option<Vec<Keyframe>>, so a shared .trt can legally carry "x": [] — and
    // [] is truthy while evalKfs throws on an empty array (which, from here,
    // takes down the whole editor mount). An empty track means "not animated".
    if (kfs.x?.length) x = evalKfs(kfs.x, s);
    if (kfs.y?.length) y = evalKfs(kfs.y, s);
    if (kfs.scale?.length) scale = evalKfs(kfs.scale, s);
    if (kfs.opacity?.length) opacity = evalKfs(kfs.opacity, s);
  }
  const p = out ?? ({ crop: { x: 0, y: 0, w: 0, h: 0 }, axis: { rotate: 0, flipH: false, flipV: false } } as ResolvedPose);
  p.x = x; p.y = y; p.scale = scale; p.opacity = opacity;
  p.srcW = srcW; p.srcH = srcH;
  if (tr.crop) {
    p.crop.x = tr.crop.x; p.crop.y = tr.crop.y; p.crop.w = tr.crop.w; p.crop.h = tr.crop.h;
  } else {
    p.crop.x = 0; p.crop.y = 0; p.crop.w = srcW; p.crop.h = srcH;
  }
  p.axis.rotate = tr.rotate; p.axis.flipH = tr.flipH; p.axis.flipV = tr.flipV;
  return p;
}

// One scratch pose reused by the per-tick render() (mirrors scheduler.ts SCRATCH);
// never escapes the render() frame, so gesture snapshots keep allocating fresh.
const RENDER_POSE: ResolvedPose = {
  x: 0, y: 0, scale: 1, opacity: 1,
  crop: { x: 0, y: 0, w: 0, h: 0 },
  axis: { rotate: 0, flipH: false, flipV: false },
  srcW: 1, srcH: 1,
};
// Scratch PoseState fed into displayRect() so poseRect() allocates no input
// literal on the hot path; its crop is re-pointed at the pose's crop each call.
const POSE_IN: PoseState = { crop: RENDER_POSE.crop, scale: 1, x: 0, y: 0 };

/** The axis-aligned display rect of a resolved pose, in project px. `into`, when
 *  given, is the PoseState scratch fed to displayRect (avoids the input literal);
 *  displayRect still returns a fresh rect (canvas-math, out of our control). */
function poseRect(
  pose: ResolvedPose,
  project: { width: number; height: number },
  into?: PoseState,
): { cx: number; cy: number; w: number; h: number } {
  let src: PoseState;
  if (into) {
    into.crop = pose.crop; into.scale = pose.scale; into.x = pose.x; into.y = pose.y;
    src = into;
  } else {
    src = { crop: pose.crop, scale: pose.scale, x: pose.x, y: pose.y };
  }
  return displayRect(
    src,
    pose.srcW,
    pose.srcH,
    project.width,
    project.height,
    pose.axis.rotate,
  );
}

/* ------------------------------------------------------------------ */
/* DOM construction                                                     */
/* ------------------------------------------------------------------ */

interface Chrome {
  overlay: HTMLElement;
  // selection
  selBox: HTMLElement;
  selHandles: Record<string, HTMLElement>;
  // crop
  veil: HTMLElement;
  ghost: HTMLElement;
  ghostMedia: HTMLElement | null; // set on crop enter, cleared on exit
  window: HTMLElement;
  windowHandles: Record<WindowHandle, HTMLElement>;
  // center-snap guides (vertical + horizontal), toggled during a move drag
  guideV: HTMLElement;
  guideH: HTMLElement;
}

function buildChrome(host: HTMLElement): Chrome {
  const overlay = document.createElement("div");
  overlay.className = "stage-overlay";
  overlay.tabIndex = 0;

  const selBox = document.createElement("div");
  selBox.className = "stage-overlay__selbox";
  const selHandles: Record<string, HTMLElement> = {};
  for (const h of CORNER_HANDLES) {
    const el = document.createElement("div");
    el.className = `stage-overlay__handle stage-overlay__handle--${h}`;
    el.dataset.handle = h;
    selBox.appendChild(el);
    selHandles[h] = el;
  }

  const veil = document.createElement("div");
  veil.className = "stage-overlay__veil";

  const ghost = document.createElement("div");
  ghost.className = "stage-overlay__ghost crop-ghost";

  const win = document.createElement("div");
  win.className = "stage-overlay__window";
  const windowHandles = {} as Record<WindowHandle, HTMLElement>;
  for (const h of ALL_HANDLES) {
    const el = document.createElement("div");
    el.className = `stage-overlay__handle stage-overlay__handle--${h}`;
    el.dataset.crophandle = h;
    win.appendChild(el);
    windowHandles[h] = el;
  }

  const guideV = document.createElement("div");
  guideV.className = "stage-overlay__guide stage-overlay__guide--v";
  const guideH = document.createElement("div");
  guideH.className = "stage-overlay__guide stage-overlay__guide--h";

  // z-order inside the overlay: veil < ghost < window < selbox < guides
  overlay.append(veil, ghost, win, selBox, guideV, guideH);
  host.appendChild(overlay);

  return {
    overlay, selBox, selHandles, veil, ghost, ghostMedia: null, window: win, windowHandles,
    guideV, guideH,
  };
}

/* ------------------------------------------------------------------ */
/* Mount                                                                */
/* ------------------------------------------------------------------ */

export function mountCanvasOverlay(ctx: OverlayCtx): CanvasOverlay {
  const { stage, scheduler, engine, session, selection } = ctx;
  const chrome = buildChrome(stage.canvas);
  const { overlay } = chrome;

  let mode: "idle" | "crop" = "idle";
  let cropClipId: string | null = null;

  // cached style state for cheap dirty-checking (avoid style writes when nothing
  // moved). Keyed by a compact string signature per element group.
  let lastSelSig = "";
  let lastCropSig = "";

  // Recompute gate for the selection branch: skip selectedVisible()/resolvePose()/
  // poseRect() entirely when nothing that can change the box changed. Key inputs:
  // playhead time, selected id, stage scale, and the project REFERENCE (every
  // mutation — edit, replace, undo, redo — swaps it via store.set, so this covers
  // a same-time pose change like undo of a transform edit). During keyframed
  // playback engine.time advances every frame so the key busts every frame (by
  // design). `keyed` guards the first call (all-null key is a legal state).
  let keyed = false;
  let kTime = 0;
  let kSelId: string | null = null;
  let kScale = 0;
  let kProject: ProjectFile | null = null;

  function invalidateRenderKey(): void {
    keyed = false;
  }

  /* ---------------- geometry helpers ---------------- */

  const project = (): { width: number; height: number } => session.project.timeline;
  const S = (): number => stage.scale;

  /** Selected clip that is actually visible at the playhead, with its media. */
  function selectedVisible(): { clip: Clip; media: MediaRef } | null {
    const id = selection.get();
    if (!id) return null;
    const vis = scheduler.visibleClipsAt(engine.time);
    for (const v of vis) if (v.clip.id === id) return { clip: v.clip, media: v.media };
    return null;
  }

  /** Convert a client (px) point to project-canvas px. */
  function clientToProject(clientX: number, clientY: number): { x: number; y: number } {
    const box = stage.canvas.getBoundingClientRect();
    return { x: (clientX - box.left) / S(), y: (clientY - box.top) / S() };
  }

  /* ---------------- center-snap guides ---------------- */

  // last shown state, so pointermove only writes display when it actually flips.
  let guideVShown = false;
  let guideHShown = false;

  function showGuides(v: boolean, h: boolean): void {
    if (v !== guideVShown) {
      chrome.guideV.style.display = v ? "block" : "none";
      guideVShown = v;
    }
    if (h !== guideHShown) {
      chrome.guideH.style.display = h ? "block" : "none";
      guideHShown = h;
    }
  }

  function hideGuides(): void {
    showGuides(false, false);
  }

  /* ---------------- rendering (per tick + on change) ---------------- */

  function render(): void {
    if (mode === "crop") {
      renderCrop();
      return;
    }
    // Recompute gate: bail before any allocation/compute when the key inputs are
    // unchanged. The box's shown/hidden state and geometry are a pure function of
    // these four inputs, so an unchanged key means an identical frame.
    const time = engine.time;
    const selId = selection.get();
    const s = S();
    const proj = session.project;
    if (keyed && time === kTime && selId === kSelId && s === kScale && proj === kProject) return;
    keyed = true;
    kTime = time; kSelId = selId; kScale = s; kProject = proj;

    const sel = selectedVisible();
    if (!sel) {
      if (lastSelSig !== "") {
        chrome.selBox.style.display = "none";
        lastSelSig = "";
      }
      return;
    }
    const pose = resolvePose(sel.clip, sel.media, project(), engine.time, RENDER_POSE);
    const r = poseRect(pose, project(), POSE_IN);
    const sig = `${r.cx}|${r.cy}|${r.w}|${r.h}|${s}`;
    if (sig === lastSelSig) return;
    lastSelSig = sig;
    const left = (r.cx - r.w / 2) * s;
    const top = (r.cy - r.h / 2) * s;
    chrome.selBox.style.display = "block";
    chrome.selBox.style.left = `${left}px`;
    chrome.selBox.style.top = `${top}px`;
    chrome.selBox.style.width = `${r.w * s}px`;
    chrome.selBox.style.height = `${r.h * s}px`;
  }

  function renderCrop(): void {
    if (!cropClipId) return;
    const found = findClip(session.project, cropClipId);
    if (!found) {
      exitCrop();
      return;
    }
    const media = session.project.media.find((m) => m.id === found.clip.mediaId);
    if (!media) {
      exitCrop();
      return;
    }
    // crop mode pauses playback, so engine.time is fixed; still recompute in case
    // the stage refit changed scale.
    const pose = resolvePose(found.clip, media, project(), engine.time);
    const s = S();
    const proj = project();
    // window rect (the crop region on screen)
    const win = displayRect(
      { crop: pose.crop, scale: pose.scale, x: pose.x, y: pose.y },
      pose.srcW, pose.srcH, proj.width, proj.height, pose.axis.rotate,
    );
    const k = fit(pose.crop.w, pose.crop.h, pose.axis.rotate, proj.width, proj.height) * pose.scale;
    // ghost rect: full frame at the same k, centered so the crop offset matches.
    const m = axisMatrix(pose.axis);
    const winCx = win.cx;
    const winCy = win.cy;
    const offx = pose.srcW / 2 - (pose.crop.x + pose.crop.w / 2);
    const offy = pose.srcH / 2 - (pose.crop.y + pose.crop.h / 2);
    const ghostCx = winCx + (m.a * offx + m.b * offy) * k;
    const ghostCy = winCy + (m.c * offx + m.d * offy) * k;
    const rotated = pose.axis.rotate === 90 || pose.axis.rotate === 270;
    const ghostW = (rotated ? pose.srcH : pose.srcW) * k;
    const ghostH = (rotated ? pose.srcW : pose.srcH) * k;

    const sig = `${win.cx}|${win.cy}|${win.w}|${win.h}|${ghostCx}|${ghostCy}|${ghostW}|${ghostH}|${s}`;
    if (sig === lastCropSig) return;
    lastCropSig = sig;

    place(chrome.window, win.cx, win.cy, win.w, win.h, s);
    place(chrome.ghost, ghostCx, ghostCy, ghostW, ghostH, s);
    // Generated media renders at intrinsic px in the ghost too, so it must be
    // SCALED like the live layer (applyIntrinsicScale) rather than stretched by
    // a 100%-sized box around unscaled glyphs. Same k * stageScale factor; k
    // moves with the ghostzoom gesture, so this belongs in the render pass (the
    // sig above already busts whenever ghostW/s change).
    if (media.generator && chrome.ghostMedia) {
      chrome.ghostMedia.style.transform = `scale(${k * s})`;
    }
    // veil covers the whole overlay; the window "hole" is faked with a box-shadow
    // on the window element (see CSS). Nothing to size on the veil.
  }

  function place(el: HTMLElement, cx: number, cy: number, w: number, h: number, s: number): void {
    el.style.left = `${(cx - w / 2) * s}px`;
    el.style.top = `${(cy - h / 2) * s}px`;
    el.style.width = `${w * s}px`;
    el.style.height = `${h * s}px`;
  }

  /* ---------------- selection + drag + scale ---------------- */

  function hitTest(px: number, py: number): string | null {
    const proj = project();
    for (const v of scheduler.visibleClipsAt(engine.time)) {
      const pose = resolvePose(v.clip, v.media, proj, engine.time);
      const r = poseRect(pose, proj);
      if (
        px >= r.cx - r.w / 2 && px <= r.cx + r.w / 2 &&
        py >= r.cy - r.h / 2 && py <= r.cy + r.h / 2
      ) {
        return v.clip.id;
      }
    }
    return null;
  }

  // active pointer gesture (drag or scale)
  interface Gesture {
    kind: "move" | "scale";
    clipId: string;
    // Undo baseline, captured only when the gesture arms (crosses the dead-zone),
    // so a release inside the zone leaves zero history entries.
    before: ProjectFile | null;
    // Dead-zone gate: false until the pointer travels > MOVE_THRESHOLD_PX client
    // px from startClient. While false the gesture is a pure selection.
    armed: boolean;
    startClient: { x: number; y: number };
    startProj: { x: number; y: number };
    startPose: ResolvedPose;
    // Keyframe source time frozen at gesture start. Reused for every auto-key
    // upsert during the gesture so a moving playhead (engine playing) edits one
    // keyframe instead of scattering a new one per pointermove.
    keySrcTime: number;
    /** The pointer that owns the gesture. Kept so an end that is NOT a pointerup
     *  (Escape, dispose) can still release the capture the pointerdown took. */
    pointerId: number;
    /** Whether the pointerdown reported the primary button held (see
     *  primaryReleased). */
    heldAtDown: boolean;
    // scale
    downDist?: number;
    centerProj?: { x: number; y: number };
  }
  let gesture: Gesture | null = null;

  function onPointerDown(e: PointerEvent): void {
    if (mode === "crop") return onCropPointerDown(e);
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    const handle = target.dataset.handle as WindowHandle | undefined;
    const sel = selectedVisible();

    // corner-handle scale
    if (handle && sel && CORNER_HANDLES.includes(handle)) {
      const proj = project();
      const pose = resolvePose(sel.clip, sel.media, proj, engine.time);
      const r = poseRect(pose, proj);
      const center = { x: r.cx, y: r.cy };
      const p = clientToProject(e.clientX, e.clientY);
      gesture = {
        kind: "scale",
        clipId: sel.clip.id,
        before: null,
        armed: false,
        startClient: { x: e.clientX, y: e.clientY },
        startProj: p,
        startPose: pose,
        keySrcTime: sourceTime(sel.clip, engine.time - sel.clip.timelineStart),
        pointerId: e.pointerId,
        heldAtDown: primaryHeld(e),
        downDist: Math.hypot(p.x - center.x, p.y - center.y),
        centerProj: center,
      };
      capture(overlay, e.pointerId);
      e.preventDefault();
      return;
    }

    // hit-test for selection / move
    const p = clientToProject(e.clientX, e.clientY);
    const hit = hitTest(p.x, p.y);
    if (hit !== selection.get()) selection.set(hit);
    if (!hit) return;
    const found = findClip(session.project, hit);
    const media = found && session.project.media.find((mm) => mm.id === found.clip.mediaId);
    if (!found || !media) return;
    const pose = resolvePose(found.clip, media, project(), engine.time);
    gesture = {
      kind: "move",
      clipId: hit,
      before: null,
      armed: false,
      startClient: { x: e.clientX, y: e.clientY },
      startProj: p,
      startPose: pose,
      keySrcTime: sourceTime(found.clip, engine.time - found.clip.timelineStart),
      pointerId: e.pointerId,
      heldAtDown: primaryHeld(e),
    };
    capture(overlay, e.pointerId);
    // do NOT preventDefault: dblclick needs the native pointer sequence
  }

  function onPointerMove(e: PointerEvent): void {
    if (mode === "crop") return onCropPointerMove(e);
    if (!gesture) return;
    // The button came up somewhere this overlay never heard about — the
    // pointerup went to a surface that took the canvas away (theater), or was
    // swallowed by the OS. A move with nothing held is not a drag: revert, as
    // a lost pointer always is, instead of editing on with no button down.
    if (primaryReleased(gesture.heldAtDown, e)) { cancelGesture(); return; }
    // Dead-zone: stay a pure selection until the pointer leaves the threshold.
    // Distance is measured in CLIENT px from the down point; deltas applied below
    // still reference startProj, so arming does not move the gesture's origin.
    if (!gesture.armed) {
      const cdx = e.clientX - gesture.startClient.x;
      const cdy = e.clientY - gesture.startClient.y;
      if (Math.abs(cdx) + Math.abs(cdy) <= MOVE_THRESHOLD_PX) return;
      gesture.armed = true;
      gesture.before = session.project; // undo baseline captured at arm time
    }
    const p = clientToProject(e.clientX, e.clientY);
    if (gesture.kind === "move") {
      const dx = p.x - gesture.startProj.x;
      const dy = p.y - gesture.startProj.y;
      let nx = gesture.startPose.x + dx;
      let ny = gesture.startPose.y + dy;
      // Snap the clip center to the project center (0,0), each axis independent.
      // x/y are already center-relative offsets, so snapping toward 0 IS snapping
      // to the canvas center. Zero cost when disabled: no compute, guides stay off.
      if (settingsStore.get().snapCenterGuides) {
        const threshold = SNAP_SCREEN_PX / S();
        const snap = snapToCenter(nx, ny, threshold);
        nx = snap.x;
        ny = snap.y;
        showGuides(snap.snappedX, snap.snappedY);
      }
      applyPosition(gesture.clipId, nx, ny, gesture.keySrcTime);
    } else {
      const center = gesture.centerProj!;
      const dist = Math.hypot(p.x - center.x, p.y - center.y);
      const ratio = gesture.downDist! > 1e-3 ? dist / gesture.downDist! : 1;
      const nextScale = clamp(gesture.startPose.scale * ratio, SCALE_MIN, SCALE_MAX);
      applyScale(gesture.clipId, nextScale, gesture.keySrcTime);
    }
  }

  function onPointerUp(e: PointerEvent): void {
    if (mode === "crop") return onCropPointerUp(e);
    if (!gesture) return;
    const g = gesture;
    gesture = null;
    hideGuides(); // drag over → drop the center-snap guides
    try { overlay.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    // Release inside the dead-zone: never armed, nothing mutated → pure select,
    // no history entry. Only commit when the gesture actually edited the project.
    if (g.armed && g.before) session.commitFrom(g.before);
    // Only a drag that was live has anything to end (see OverlayCtx).
    if (g.armed) ctx.onGestureEnd?.();
  }

  /**
   * End a move/scale drag that is NOT ending in a pointerup — today that is
   * Escape on the focused overlay, or the overlay being torn down under a live
   * gesture (the project closed, a navigation, an OS open-path arriving
   * mid-drag).
   *
   * REVERT, rather than commit — the same reading cancelCropGesture takes, and
   * the reason the two must agree: the user cannot aim Escape at one kind of
   * canvas drag and not the other, so it has to mean the same thing on both.
   * The drag's live edits went through session.replace(), which writes no
   * history at all, so keeping them would park a change in the project (and in
   * the next autosave) that Ctrl+Z cannot reach. replace() back to `before` is
   * likewise history-free, so history comes out exactly as it was before the
   * pointer went down.
   *
   * `gesture` is dropped FIRST, which is what makes this idempotent: a dispose
   * that follows an Escape — or an Escape after the pointerup already committed
   * — finds nothing and cannot revert a second time. Everything the gesture
   * owns goes with it: the capture the pointerdown took, so a later pointermove
   * cannot resume a dead drag from its stale startClient, and the center-snap
   * guides, which would otherwise stay lit over a canvas nobody is dragging on.
   */
  function cancelGesture(): void {
    const g = gesture;
    if (!g) return;
    gesture = null;
    hideGuides();
    try { overlay.releasePointerCapture(g.pointerId); } catch { /* not captured */ }
    // Never armed: the pointer stayed inside the dead-zone, so nothing was
    // written and no baseline was captured. That is a pure selection, and a
    // selection is not what Escape is cancelling here.
    if (!g.armed || !g.before) return;
    // The guard cancelCropGesture carries, for the same reason: only roll back
    // while the dragged clip is still there. Outside crop mode this handler
    // swallows nothing but Escape and the arrows, so a global shortcut CAN
    // delete the clip mid-drag — and restoring the whole snapshot would
    // resurrect what that delete just removed.
    if (findClip(session.project, g.clipId)) {
      session.replace(g.before);
      ctx.refresh();
    }
    // Last, so the listener sees the reverted project. Also when the revert was
    // skipped: the drag is over all the same, and the delete that removed its
    // clip landed while a panel may have been skipping its rebuilds.
    ctx.onGestureEnd?.();
  }

  /** Auto-key or static position write, then live-replace (no history). The
   *  keyframe source time is frozen at gesture start (keySrcTime) so a moving
   *  playhead edits one keyframe instead of scattering one per pointermove. */
  function applyPosition(clipId: string, x: number, y: number, keySrcTime: number): void {
    const found = findClip(session.project, clipId);
    if (!found) return;
    const clip = found.clip;
    // length-based, matching resolvePose: an empty track is NOT animated, so a
    // drag must edit the static transform rather than convert [] into a keyframe.
    const hasPosKf = !!(clip.keyframes?.x?.length || clip.keyframes?.y?.length);
    let next: ProjectFile;
    if (hasPosKf) {
      next = setPositionKeyframes(session.project, clipId, keySrcTime, x, y);
    } else {
      const tr = transformOf(clip);
      next = updateClip(session.project, clipId, { transform: { ...tr, x, y } });
    }
    session.replace(next);
    ctx.refresh();
  }

  /** Auto-key or static scale write. When the clip has scale keyframes we upsert
   *  at the gesture-start source time (keySrcTime, frozen so a moving playhead
   *  edits one keyframe); otherwise edit the static scale. */
  function applyScale(clipId: string, scale: number, keySrcTime: number): void {
    const found = findClip(session.project, clipId);
    if (!found) return;
    const clip = found.clip;
    const hasScaleKf = !!clip.keyframes?.scale?.length; // length-based, see applyPosition
    let next: ProjectFile;
    if (hasScaleKf) {
      next = setKeyframe(session.project, clipId, "scale", keySrcTime, scale);
    } else {
      const tr = transformOf(clip);
      next = updateClip(session.project, clipId, { transform: { ...tr, scale } });
    }
    session.replace(next);
    ctx.refresh();
  }

  /* ---------------- keyboard ---------------- */

  let nudgeBefore: ProjectFile | null = null;
  let nudgeIdle: number | undefined;
  // Keyframe source time frozen when a nudge run begins; reused for every upsert
  // in the run so a moving playhead edits one keyframe (mirrors the drag gesture).
  let nudgeSrcTime = 0;

  function commitNudge(): void {
    if (nudgeBefore) {
      session.commitFrom(nudgeBefore);
      nudgeBefore = null;
    }
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (mode === "crop") {
      // crop mode is modal: swallow ALL keys so the global shortcuts (Space =
      // play, S = split, arrows = frame step, etc.) don't fire while crop mode
      // owns the focused overlay. Escape exits crop first.
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") exitCrop();
      return;
    }
    if (e.key === "Escape") {
      // A drag in flight is the innermost thing this key can cancel, so it takes
      // the Escape — and the SELECTION SURVIVES it. That is what crop mode
      // already does (exitCrop reverts the drag, leaves crop, and never touches
      // selection.set) and what the timeline's own cancelGesture does; the clip
      // stays selected because retrying the drag is the normal next move, and
      // the pointer is usually still down when the key arrives. A second Escape,
      // with no gesture left, is the one that clears the selection.
      if (gesture) { e.preventDefault(); e.stopPropagation(); cancelGesture(); return; }
      if (selection.get()) { e.preventDefault(); e.stopPropagation(); selection.set(null); }
      return;
    }
    const arrow =
      e.key === "ArrowLeft" ? [-1, 0] :
      e.key === "ArrowRight" ? [1, 0] :
      e.key === "ArrowUp" ? [0, -1] :
      e.key === "ArrowDown" ? [0, 1] : null;
    if (!arrow) return;
    const sel = selectedVisible();
    if (!sel) return;
    // nudge instead of the global frame-step shortcut
    e.preventDefault();
    e.stopPropagation();
    const step = e.shiftKey ? 10 : 1;
    if (!nudgeBefore) {
      nudgeBefore = session.project;
      nudgeSrcTime = sourceTime(sel.clip, engine.time - sel.clip.timelineStart);
    }
    const pose = resolvePose(sel.clip, sel.media, project(), engine.time);
    applyPosition(sel.clip.id, pose.x + arrow[0]! * step, pose.y + arrow[1]! * step, nudgeSrcTime);
    window.clearTimeout(nudgeIdle);
    nudgeIdle = window.setTimeout(commitNudge, 400);
  }

  function onKeyUp(e: KeyboardEvent): void {
    if (e.key.startsWith("Arrow")) commitNudge();
  }

  /* ---------------- crop mode ---------------- */

  function onDblClick(e: PointerEvent | MouseEvent): void {
    if (mode === "crop") { exitCrop(); return; }
    const p = clientToProject(e.clientX, e.clientY);
    const hit = hitTest(p.x, p.y);
    if (!hit) return;
    if (selection.get() !== hit) selection.set(hit);
    enterCrop(hit);
  }

  function enterCrop(clipId: string): void {
    const found = findClip(session.project, clipId);
    if (!found) return;
    const media = session.project.media.find((mm) => mm.id === found.clip.mediaId);
    if (!media) return;
    engine.pause();
    mode = "crop";
    cropClipId = clipId;
    lastCropSig = "";
    lastSelSig = "";
    hideGuides(); // never leave a snap guide up when crop chrome takes over
    chrome.selBox.style.display = "none";
    chrome.veil.style.display = "block";
    chrome.ghost.style.display = "block";
    chrome.window.style.display = "block";
    buildGhostMedia(found.clip, media);
    render();
  }

  function exitCrop(): void {
    if (mode !== "crop") return;
    // A crop drag can still be in flight — Escape is delivered by keydown, not
    // by pointerup (see cancelCropGesture for what that used to leave behind).
    cancelCropGesture();
    mode = "idle";
    cropClipId = null;
    lastCropSig = "";
    lastSelSig = "";
    invalidateRenderKey(); // mode isn't in the key; force the idle path to recompute
    chrome.veil.style.display = "none";
    chrome.ghost.style.display = "none";
    chrome.window.style.display = "none";
    destroyGhostMedia();
    render();
  }

  /** Ghost media: a transient decoder (video) or cloned node (image/gen) showing
   *  the FULL uncropped frame, filling the ghost box. Only alive during crop. */
  function buildGhostMedia(clip: Clip, media: MediaRef): void {
    destroyGhostMedia();
    let el: HTMLElement;
    if (media.generator) {
      // A box at the generator's INTRINSIC size, scaled by renderCrop — the same
      // treatment the live gen layer gets (styleGen + applyIntrinsicScale), so
      // ghost and layer show identically-sized glyphs. A 100%-sized flex-centred
      // box did neither: it stretched around text that never scaled.
      el = document.createElement("div");
      el.style.width = `${media.width ?? 0}px`;
      el.style.height = `${media.height ?? 0}px`;
      el.style.transformOrigin = "0 0";
      // A drawing (image projects only, never on this stage) leaves the box empty.
      if (media.generator.type === "solid") {
        el.style.background = media.generator.color;
      } else if (media.generator.type === "text") {
        const g = media.generator;
        el.style.color = g.color;
        el.style.whiteSpace = "pre";
        // ONE write, line height inside the shorthand. `font` resets
        // line-height to `normal`, so the separate lineHeight written before it
        // used to be wiped — Segoe UI then spaced its lines ~6% wider than the
        // 1.25 the media box and the export are measured at.
        el.style.font = cssFont(g);
        fillTextBox(el, g);
      }
    } else if (media.kind === "image") {
      const img = document.createElement("img");
      img.src = mediaUrl(media.path);
      img.style.width = "100%";
      img.style.height = "100%";
      img.draggable = false;
      el = img;
    } else {
      // video: one transient extra decoder, seeked to the current source time.
      // It decodes what the stage plays (see OverlayCtx.playbackUrl), never
      // simply the original: for a proxied source the original is the file the
      // WebView cannot decode at all, and for a forced 4K proxy it would open a
      // full-resolution decoder just to show one paused frame. Only while no
      // plan is ready does it fall back to the original file.
      const v = document.createElement("video");
      v.src = ctx.playbackUrl?.(media) ?? mediaUrl(media.path);
      v.muted = true;
      v.playsInline = true;
      v.preload = "auto";
      v.style.width = "100%";
      v.style.height = "100%";
      const srcT = sourceTime(clip, engine.time - clip.timelineStart);
      const seek = (): void => { try { v.currentTime = srcT; } catch { /* not seekable yet */ } };
      if (v.readyState >= 1) seek();
      else v.addEventListener("loadedmetadata", seek, { once: true });
      el = v;
    }
    el.className = "stage-overlay__ghost-media";
    chrome.ghost.appendChild(el);
    chrome.ghostMedia = el;
  }

  function destroyGhostMedia(): void {
    if (chrome.ghostMedia) {
      if (chrome.ghostMedia instanceof HTMLVideoElement) chrome.ghostMedia.src = "";
      chrome.ghostMedia.remove();
      chrome.ghostMedia = null;
    }
  }

  // crop gesture
  interface CropGesture {
    kind: "window" | "ghostpan" | "ghostzoom";
    handle?: WindowHandle;
    before: ProjectFile;
    startPose: PoseState;
    startClient: { x: number; y: number };
    k: number;
    axis: Axis;
    srcW: number;
    srcH: number;
    ghostDiag?: number; // start diagonal for zoom
    ghostCenterClient?: { x: number; y: number };
    /** gesture-start scale keyframes (frozen) + the effective scale at t, so a
     *  multi-move scale-keyframed crop scales from the original values, not from
     *  values already mutated earlier in the same gesture. */
    startScaleKfs: { t: number; v: number }[] | null;
    startEffScale: number;
    /** Keyframe source time frozen at gesture start, mirroring the move/scale
     *  gesture's keySrcTime: every position upsert during the gesture edits ONE
     *  keyframe instead of scattering a new one per pointermove. */
    keySrcTime: number;
    /** The pointer that owns the gesture. Kept so an exit that is NOT a
     *  pointerup (Escape) can still release the capture the pointerdown took. */
    pointerId: number;
    /** Whether the pointerdown reported the primary button held (see
     *  primaryReleased). */
    heldAtDown: boolean;
  }
  let cropGesture: CropGesture | null = null;

  /**
   * End a crop drag that is not ending in a pointerup — today that is Escape,
   * either pressed on the focused overlay or synthesized at `.stage-overlay` by
   * theater.ts when it leaves crop mode on entry.
   *
   * REVERT, rather than commit. Escape mid-gesture means "cancel" everywhere
   * else in the app, and it is the only reading that stays honest when the same
   * key ALSO leaves crop mode: the user cannot aim Escape at one and not the
   * other, so it has to mean the same thing either way. Reverting is also the
   * only option that leaves history in a consistent state without inventing an
   * entry — the drag's live edits went through session.replace(), which writes
   * no history at all, so keeping them would park a change in the project (and
   * in the next autosave) that Ctrl+Z cannot reach. replace() back to `before`
   * is likewise history-free, so history comes out exactly as it was before the
   * pointer went down.
   *
   * Clearing `cropGesture` is the other half, and the more damaging one when it
   * is missed: a surviving gesture leaked into the NEXT crop session, where a
   * bare pointermove (no button held) resumed the dead drag from its stale
   * startClient — the crop jumped, then collapsed to the clamp — and the
   * eventual pointerup committed against its stale baseline, undoing everything
   * done in between.
   */
  function cancelCropGesture(): void {
    const g = cropGesture;
    if (!g) return;
    cropGesture = null;
    try { overlay.releasePointerCapture(g.pointerId); } catch { /* not captured */ }
    // Revert only while the crop target is still there. renderCrop() also calls
    // exitCrop() when the clip (or its media) has vanished from the project
    // underneath crop mode; rolling the whole project back to `before` in that
    // case would resurrect what was just deleted.
    if (cropClipId && findClip(session.project, cropClipId)) {
      session.replace(g.before);
      ctx.refresh();
    }
    ctx.onGestureEnd?.(); // as in cancelGesture: after the revert, either way
  }

  function cropContext(): {
    pose: PoseState; axis: Axis; srcW: number; srcH: number; k: number;
    startScaleKfs: { t: number; v: number }[] | null; startEffScale: number;
    keySrcTime: number;
  } | null {
    if (!cropClipId) return null;
    const found = findClip(session.project, cropClipId);
    if (!found) return null;
    const media = session.project.media.find((mm) => mm.id === found.clip.mediaId);
    if (!media) return null;
    const rp = resolvePose(found.clip, media, project(), engine.time);
    const proj = project();
    const k = fit(rp.crop.w, rp.crop.h, rp.axis.rotate, proj.width, proj.height) * rp.scale;
    // length-based: an empty scale track is static, so writeCropPose must take
    // its static branch (the truthy [] otherwise swallowed the crop-zoom scale).
    const scaleKfs = found.clip.keyframes?.scale?.length ? found.clip.keyframes.scale : null;
    return {
      pose: { crop: rp.crop, scale: rp.scale, x: rp.x, y: rp.y },
      axis: rp.axis, srcW: rp.srcW, srcH: rp.srcH, k,
      startScaleKfs: scaleKfs ? scaleKfs.map((k2) => ({ t: k2.t, v: k2.v })) : null,
      startEffScale: rp.scale,
      keySrcTime: sourceTime(found.clip, engine.time - found.clip.timelineStart),
    };
  }

  function onCropPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    const cropHandle = target.dataset.crophandle as WindowHandle | undefined;
    const cc = cropContext();
    if (!cc) return;

    // 1) window handle → re-crop (crop the frame, ghost pinned).
    if (cropHandle) {
      cropGesture = {
        kind: "window",
        handle: cropHandle,
        before: session.project,
        startPose: cc.pose,
        startClient: { x: e.clientX, y: e.clientY },
        k: cc.k, axis: cc.axis, srcW: cc.srcW, srcH: cc.srcH,
        startScaleKfs: cc.startScaleKfs, startEffScale: cc.startEffScale,
        keySrcTime: cc.keySrcTime,
        pointerId: e.pointerId,
        heldAtDown: primaryHeld(e),
      };
      capture(overlay, e.pointerId);
      e.preventDefault();
      return;
    }

    // Decide the rest by geometry (the window's box-shadow dims the area but
    // isn't a hit target, and the window sits above the ghost — so e.target
    // identity is unreliable; use bounding rects).
    const wbox = chrome.window.getBoundingClientRect();
    const gbox = chrome.ghost.getBoundingClientRect();
    const inside = (b: DOMRect): boolean =>
      e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;

    // 2) inside the window (but not a handle) → no-op (keeps the crop steady).
    if (inside(wbox)) {
      e.preventDefault();
      return;
    }

    // 3) over the ghost (outside the window) → pan or zoom the source.
    if (inside(gbox)) {
      const gcx = gbox.left + gbox.width / 2;
      const gcy = gbox.top + gbox.height / 2;
      const diag = Math.hypot(e.clientX - gcx, e.clientY - gcy);
      const nearCorner = isNearGhostCorner(e.clientX, e.clientY, gbox);
      cropGesture = {
        kind: nearCorner ? "ghostzoom" : "ghostpan",
        before: session.project,
        startPose: cc.pose,
        startClient: { x: e.clientX, y: e.clientY },
        k: cc.k, axis: cc.axis, srcW: cc.srcW, srcH: cc.srcH,
        ghostDiag: diag,
        ghostCenterClient: { x: gcx, y: gcy },
        startScaleKfs: cc.startScaleKfs, startEffScale: cc.startEffScale,
        keySrcTime: cc.keySrcTime,
        pointerId: e.pointerId,
        heldAtDown: primaryHeld(e),
      };
      capture(overlay, e.pointerId);
      e.preventDefault();
      return;
    }

    // 4) click outside the ghost entirely → exit crop mode.
    exitCrop();
  }

  function isNearGhostCorner(cx: number, cy: number, box: DOMRect): boolean {
    const margin = Math.min(28, box.width / 4, box.height / 4);
    const nearX = cx - box.left < margin || box.right - cx < margin;
    const nearY = cy - box.top < margin || box.bottom - cy < margin;
    return nearX && nearY;
  }

  function onCropPointerMove(e: PointerEvent): void {
    if (!cropGesture) return;
    const g = cropGesture;
    // As in onPointerMove: a released button means the drag already ended.
    if (primaryReleased(g.heldAtDown, e)) { cancelCropGesture(); return; }
    const s = S();
    const screenDelta = {
      x: (e.clientX - g.startClient.x) / s,
      y: (e.clientY - g.startClient.y) / s,
    };
    let next: PoseState;
    if (g.kind === "window") {
      next = windowHandleDrag(
        g.startPose, g.srcW, g.srcH, project().width, project().height,
        g.axis, screenDelta, g.handle!, g.k,
      );
    } else if (g.kind === "ghostpan") {
      next = ghostDrag(g.startPose, g.srcW, g.srcH, g.axis, screenDelta, g.k);
    } else {
      // zoom factor from the ghost diagonal
      const gcx = g.ghostCenterClient!.x;
      const gcy = g.ghostCenterClient!.y;
      const nowDiag = Math.hypot(e.clientX - gcx, e.clientY - gcy);
      const factor = g.ghostDiag! > 1 ? nowDiag / g.ghostDiag! : 1;
      next = ghostResize(
        g.startPose, g.srcW, g.srcH, project().width, project().height, g.axis, factor, g.k,
      );
    }
    writeCropPose(cropClipId!, next, g);
  }

  function onCropPointerUp(e: PointerEvent): void {
    if (!cropGesture) return;
    const g = cropGesture;
    cropGesture = null;
    try { overlay.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    session.commitFrom(g.before);
    ctx.onGestureEnd?.();
  }

  /** Apply a new crop pose (crop + scale + x/y). When the clip has SCALE
   *  keyframes, multiply every scale keyframe value by scale'/scale (relative to
   *  the FROZEN gesture-start values, so multi-move gestures don't compound) and
   *  write transform+keyframes atomically (per plan). Otherwise write the static
   *  transform. Crop is always a static field on the transform; position follows
   *  whichever channel actually drives the clip (see below). */
  function writeCropPose(clipId: string, pose: PoseState, g: CropGesture): void {
    const found = findClip(session.project, clipId);
    if (!found) return;
    const clip = found.clip;
    const tr = transformOf(clip);
    const crop = clampCrop(pose.crop, media_srcW(clip), media_srcH(clip));

    // Position write target. resolvePose IGNORES transform.x/y whenever the clip
    // has x/y keyframes, so a new position written there is silently dropped and
    // the media slides out from under the crop window while a window handle is
    // dragged. Route it through setPositionKeyframes at the frozen gesture time
    // instead — exactly what applyPosition already does for a plain drag. Only
    // op 1 (window handle) moves the position at all; ghostpan/ghostzoom return
    // the start x/y unchanged, so they must not upsert a keyframe.
    const hasPosKf = !!(clip.keyframes?.x?.length || clip.keyframes?.y?.length);
    const nextTr = hasPosKf ? { ...tr, crop } : { ...tr, crop, x: pose.x, y: pose.y };

    let next: ProjectFile;
    if (g.startScaleKfs && g.startEffScale > 1e-6) {
      const factor = pose.scale / g.startEffScale;
      // Clamp EVERY scaled value, not just the pose. canvas-math clamps
      // pose.scale to [SCALE_MIN, SCALE_MAX], but the factor it implies is
      // unbounded: animate 0.2 → 4, park the playhead on the 0.2 keyframe and
      // zoom the ghost to the clamp and factor = 20, i.e. [4, 80] — correct at
      // the playhead, 20x oversized everywhere else. checkInvariants only
      // rejects v <= 0, so nothing downstream catches it.
      const scaledKfs = g.startScaleKfs.map((k) => ({
        t: k.t,
        v: clamp(k.v * factor, SCALE_MIN, SCALE_MAX),
      }));
      next = updateClip(session.project, clipId, (c) => ({
        ...c,
        transform: nextTr,
        keyframes: { ...c.keyframes, scale: scaledKfs },
      }));
    } else {
      next = updateClip(session.project, clipId, {
        transform: { ...nextTr, scale: pose.scale },
      });
    }
    if (hasPosKf && g.kind === "window") {
      next = setPositionKeyframes(next, clipId, g.keySrcTime, pose.x, pose.y);
    }
    session.replace(next);
    ctx.refresh();
  }

  function media_srcW(clip: Clip): number {
    const m = session.project.media.find((mm) => mm.id === clip.mediaId);
    return Math.max(1, m?.width ?? project().width);
  }
  function media_srcH(clip: Clip): number {
    const m = session.project.media.find((mm) => mm.id === clip.mediaId);
    return Math.max(1, m?.height ?? project().height);
  }

  /* ---------------- wiring ---------------- */

  overlay.addEventListener("pointerdown", onPointerDown);
  overlay.addEventListener("pointermove", onPointerMove);
  overlay.addEventListener("pointerup", onPointerUp);
  // A cancelled pointer is the OS withdrawing the gesture, not the user
  // finishing it — routing it to the commit path landed the clip wherever the
  // interruption happened to leave it. Same ruling as the timeline's
  // cancelGesture; the user re-does the drag they lost, they do not discover a
  // half-drag committed behind an alt-tab.
  // Losing the capture mid-drag is the same withdrawal: the pointer's later
  // events, its release included, now go elsewhere, so the gesture could only
  // ever end by the released-button check on some stray move. Revert now.
  // Every end path drops its gesture BEFORE releasing the capture, so the
  // lostpointercapture that release (and the implicit one after a pointerup)
  // fires finds nothing left to cancel.
  overlay.addEventListener("pointercancel", () => {
    if (mode === "crop") cancelCropGesture();
    else cancelGesture();
  });
  overlay.addEventListener("lostpointercapture", (e: PointerEvent) => {
    // Only the pointer that owns the drag: a capture some other pointer held
    // ending says nothing about this gesture.
    if (mode === "crop") {
      if (cropGesture?.pointerId === e.pointerId) cancelCropGesture();
    } else if (gesture?.pointerId === e.pointerId) {
      cancelGesture();
    }
  });
  overlay.addEventListener("dblclick", onDblClick);
  overlay.addEventListener("keydown", onKeyDown);
  overlay.addEventListener("keyup", onKeyUp);
  // focus on interaction so Esc/arrows work
  overlay.addEventListener("pointerdown", () => overlay.focus());

  const unTick = engine.onTick(() => render());
  const unSel = selection.subscribe(() => {
    // selection change exits crop mode (plan) and repositions the box
    if (mode === "crop" && selection.get() !== cropClipId) exitCrop();
    lastSelSig = "";
    render();
  });
  const unStore = session.store.subscribe(() => {
    lastSelSig = "";
    lastCropSig = "";
    render();
  });

  render();

  return {
    // A move/scale gesture is a drag only once armed; a crop gesture edits
    // from its first move and has no dead-zone, so it counts from the press.
    gestureActive: (): boolean => (gesture !== null && gesture.armed) || cropGesture !== null,
    cancelGesture: (): void => {
      // The mount's own two cancels, as dispose calls them: only one can be
      // live, the other is a no-op. Neither touches the selection, and neither
      // leaves crop mode.
      cancelGesture();
      cancelCropGesture();
    },
    dispose(): void {
      // A gesture can still be in flight when the overlay goes away — the
      // project closed, a navigation, an OS open-path arriving mid-drag. Its
      // live edits went through replace(), so they carry NO history entry:
      // leaving them parks a half-finished drag in the project and in the save
      // that editor.ts's own dispose is about to await, with nothing for Ctrl+Z
      // to reach. Revert exactly as Escape does.
      //
      // Two calls, not one: the move/scale gesture and the crop gesture are
      // separate state, and only one of them can be live at a time (crop mode
      // routes every pointer event to its own handlers), so the other is always
      // a no-op. Both drop their gesture before doing anything else, which is
      // why a dispose that FOLLOWS an Escape cannot revert a second time.
      //
      // Before the unsubscribes, deliberately: the revert calls ctx.refresh(),
      // and editor.ts disposes this overlay ahead of the engine and the
      // timeline, so both are still alive to receive it.
      cancelGesture();
      cancelCropGesture();
      window.clearTimeout(nudgeIdle);
      unTick();
      unSel();
      unStore();
      destroyGhostMedia();
      overlay.remove();
    },
  };
}
