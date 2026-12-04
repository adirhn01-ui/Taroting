// Cut out in the image editor (0.9.7): the tool on the stage. Draw an outline
// (Rectangle, Ellipse, Lasso or Polygon, the shared gesture in
// ink/cut-gesture.ts) and the part of the photo inside it becomes a layer of
// its own, leaving a spot on the photo (cut-model.ts). A press on a cut-out
// moves it (the Select tool's drag); a press anywhere else starts a new cut.
//
// Loaded the first time Cut out becomes the tool, never at start-up. Kept for
// the editor's life. At rest it holds three store subscriptions and nothing
// else: the surface (and its pointer listeners) exists only while Cut out is
// the tool and the stage is in no mode; the gesture adds its key listener
// from a press to the end of the draft; the preview exists only while an
// outline is drawn. Every cut is also kept on the Elements shelf (in the same
// step), which is shown at the foot of the right-hand panel only while Cut
// out is the tool.

import "./cut-tool.css";
import { ELEMENTS_FULL_NOTICE } from "../../core/elements";
import { describeError } from "../../core/ipc";
import { isTypingTarget, shortcutsBlocked } from "../../core/shortcuts";
import type { CutOutline } from "../../core/cut-outline";
import { toast } from "../../ui/toast";
import type { ImageEditorCtx } from "../context";
import { createCutGesture, FIRST_RING_CSS, FIRST_RING_HOT_CSS, type CutPress, type CutPreview, type CutTarget } from "../ink/cut-gesture";
import { PalmFilter } from "../ink/input";
import { findLayer, isPiece } from "../layers";
import { cutDrawer, loadCutDraw } from "../render/cut-slot";
import { withTool } from "../tool-state";
import { cutLayer, isRefusal, pickCutTarget, type CutRefusal } from "./cut-model";
import { keepPhotoElement, mountPhotoShelf, type PhotoShelf } from "./elements";

export const CUT_NO_PHOTO = "Cut out works on photos. There's no photo inside that outline.";
export const CUT_PIECE_AGAIN = "A cut-out can't be cut again. Draw around part of the photo instead.";
export const CUT_PHOTO_GONE = "This photo's file can't be opened, so nothing can be cut from it.";
export const CUT_PHOTO_FULL = "This photo has the most cut-outs a photo can hold.";
export const CUT_UNAVAILABLE = "Cut out can't be used right now.";

/** The Select tool's members the cut tool uses. */
export interface CutSelectHooks {
  /** the selection chrome: the surface goes directly under it */
  readonly chrome: HTMLElement;
  grab(e: PointerEvent, trackId: string): void;
  hitTest(clientX: number, clientY: number): string | null;
}

export interface CutTool {
  /** a cut is being drawn (a press is down, or a polygon is open): the
   *  shell's Escape steps aside */
  busy(): boolean;
  dispose(): void;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const DRAFTING = "imged-cut-drafting";

/** What each refusal says; a too-small cut says nothing. */
function refusalText(r: CutRefusal["refused"]): string | null {
  switch (r) {
    case "nothing":
      return CUT_NO_PHOTO;
    case "piece":
      return CUT_PIECE_AGAIN;
    case "full":
      return CUT_PHOTO_FULL;
    default:
      return null;
  }
}

export interface CutToolDeps {
  select: CutSelectHooks;
  /** Put a node at the foot of the right-hand panel and keep it there (null
   *  takes it away): where the Elements shelf goes. Absent = no shelf. */
  footer?(node: HTMLElement | null): void;
}

export function mountCutTool(ctx: ImageEditorCtx, deps: CutToolDeps): CutTool {
  let disposed = false;
  /** the Elements shelf, while Cut out is the tool */
  let shelf: PhotoShelf | null = null;
  /** "the oldest element was removed" is said once per editor */
  let noticeShown = false;
  /** the drawer is loaded: presses may start */
  let ready = cutDrawer() !== null;
  let loading = false;
  let surface: HTMLElement | null = null;
  const palm = new PalmFilter();
  const now = (): number => performance.now();

  /* ---------- the frame queue (one rAF, coalesced) ---------- */

  const frameFns = new Set<() => void>();
  let raf = 0;
  const runFrame = (): void => {
    raf = 0;
    const fns = [...frameFns];
    frameFns.clear();
    for (const f of fns) f();
  };
  const frame = (fn: () => void): void => {
    frameFns.add(fn);
    if (raf === 0) raf = requestAnimationFrame(runFrame);
  };

  const modalOpen = (): boolean => document.querySelector(".modal-backdrop") !== null;

  const gesture = createCutGesture({
    // read at each use: the surface comes and goes with the tool
    get surface(): HTMLElement {
      return surface ?? ctx.stage;
    },
    perCss: () => {
      const v = ctx.view.store.get();
      return v.zoom > 0 ? (v.dpr || 1) / v.zoom : 1;
    },
    frame,
    // the guards the shell's own Escape applies
    ignoreKey: (e) => isTypingTarget(e.target) || shortcutsBlocked() || modalOpen(),
  });

  /* ---------- the preview ---------- */

  let svg: SVGSVGElement | null = null;
  let group: SVGGElement | null = null;
  let pathEl: SVGPathElement | null = null;
  let guideEl: SVGPathElement | null = null;
  let ringEl: SVGCircleElement | null = null;
  const shown = { place: "", path: "", guide: "", ring: "", hot: false };

  const svgEl = <K extends keyof SVGElementTagNameMap>(tag: K, cls: string): SVGElementTagNameMap[K] => {
    const e = document.createElementNS(SVG_NS, tag);
    e.setAttribute("class", cls);
    return e;
  };

  /** Place the preview's group: canvas px → the surface's CSS px. */
  const placePreview = (): void => {
    if (!group || !surface) return;
    const v = ctx.view.store.get();
    const s = v.zoom / (v.dpr || 1);
    const o = ctx.view.canvasToClient(0, 0);
    const r = surface.getBoundingClientRect();
    const place = `matrix(${s} 0 0 ${s} ${o.x - r.left} ${o.y - r.top})`;
    if (place === shown.place) return;
    shown.place = place;
    group.setAttribute("transform", place);
  };

  const clearPreview = (): void => {
    svg?.remove();
    svg = group = pathEl = guideEl = ringEl = null;
    shown.place = shown.path = shown.guide = shown.ring = "";
    shown.hot = false;
  };

  const paint = (p: CutPreview | null): void => {
    syncDrafting();
    if (p === null || !surface) {
      clearPreview();
      return;
    }
    if (!svg) {
      svg = svgEl("svg", "imged-cut__svg");
      svg.setAttribute("aria-hidden", "true");
      group = svgEl("g", "imged-cut__g");
      pathEl = svgEl("path", "imged-cut__path");
      guideEl = svgEl("path", "imged-cut__guide");
      group.append(pathEl, guideEl);
      svg.appendChild(group);
      surface.appendChild(svg);
    }
    placePreview();
    if (shown.path !== p.path) {
      shown.path = p.path;
      pathEl!.setAttribute("d", p.path);
    }
    const guide = p.guide ?? "";
    if (shown.guide !== guide) {
      shown.guide = guide;
      guideEl!.setAttribute("d", guide);
    }
    if (p.first) {
      const v = ctx.view.store.get();
      const per = v.zoom > 0 ? (v.dpr || 1) / v.zoom : 1;
      const r = (p.first.hot ? FIRST_RING_HOT_CSS : FIRST_RING_CSS) * per;
      const ring = `${p.first.x} ${p.first.y} ${r}`;
      if (!ringEl) {
        ringEl = svgEl("circle", "imged-cut__first");
        group!.appendChild(ringEl);
      }
      if (shown.ring !== ring) {
        shown.ring = ring;
        ringEl.setAttribute("cx", String(p.first.x));
        ringEl.setAttribute("cy", String(p.first.y));
        ringEl.setAttribute("r", String(r));
      }
      if (shown.hot !== p.first.hot) {
        shown.hot = p.first.hot;
        ringEl.classList.toggle("imged-cut__first--hot", p.first.hot);
      }
    } else if (ringEl) {
      ringEl.remove();
      ringEl = null;
      shown.ring = "";
      shown.hot = false;
    }
  };

  /* ---------- drafting state ---------- */

  /** a draft exists: from a press until it lands or is dropped */
  let drafting = false;
  let draftingClass = false;
  /** the stage class that lets a polygon corner land on a piece's handle */
  const syncDrafting = (): void => {
    const want = drafting && gesture.open();
    if (want === draftingClass) return;
    draftingClass = want;
    ctx.stage.classList.toggle(DRAFTING, want);
  };

  const refuse = (r: CutRefusal["refused"]): void => {
    const text = refusalText(r);
    if (text !== null) toast.refuse(text);
  };

  /** A finished outline: cut it, or say why not. One commit; the piece is
   *  selected and the tool stays Cut out. */
  const land = (o: CutOutline): void => {
    drafting = false;
    syncDrafting();
    try {
      const p = ctx.session.project;
      const pick = pickCutTarget(p, ctx.selection.get(), o);
      if (typeof pick !== "string") {
        refuse(pick.refused);
        return;
      }
      if (ctx.res.status(pick).state === "failed") {
        toast.refuse(CUT_PHOTO_GONE);
        return;
      }
      const made = cutLayer(p, pick, o);
      if (isRefusal(made)) {
        refuse(made.refused);
        return;
      }
      // The piece, its spot and its element: one step, one Undo.
      let pushed = 0;
      ctx.session.commit(() => {
        const k = keepPhotoElement(made.project, made.trackId);
        pushed = k.pushedOut;
        return k.project;
      });
      ctx.selection.set(made.trackId);
      if (pushed > 0 && !noticeShown) {
        noticeShown = true;
        toast.info(ELEMENTS_FULL_NOTICE);
      }
    } finally {
      clearPreview();
    }
  };

  const target = (): CutTarget => {
    const tl = ctx.session.project.timeline;
    return {
      toLocal: (x, y) => ctx.view.clientToCanvas(x, y),
      w: tl.width,
      h: tl.height,
      paint,
      land,
      dropped: () => {
        drafting = false;
        syncDrafting();
        clearPreview();
      },
    };
  };

  /* ---------- presses ---------- */

  let press: CutPress | null = null;
  let pressId = -1;
  let pressType = "";
  let release: (() => void) | null = null;

  /** The press is over: let go of the autosave hold. */
  const endPress = (): void => {
    press = null;
    pressId = -1;
    const r = release;
    release = null;
    r?.();
  };

  const onDown = (e: PointerEvent): void => {
    palm.note(e.pointerType, now());
    if (e.button !== 0 || press !== null) return;
    if (!palm.mayDraw(e.pointerType, now())) return;
    // Not before the drawing code is there (a few ms after the first pick).
    if (!ready || disposed || ctx.view.panning || ctx.mode.get() !== "idle") return;
    let p: CutPress | null;
    if (gesture.open()) {
      // an open polygon takes every press: a corner may sit on a piece
      p = gesture.press(e, ctx.tools.get().cutShape, target());
    } else {
      const hit = deps.select.hitTest(e.clientX, e.clientY);
      const l = hit === null ? undefined : findLayer(ctx.session.project, hit);
      if (l && isPiece(l)) {
        e.preventDefault();
        deps.select.grab(e, l.trackId);
        return;
      }
      p = gesture.press(e, ctx.tools.get().cutShape, target());
    }
    if (!p) return;
    e.preventDefault();
    drafting = true;
    press = p;
    pressId = e.pointerId;
    pressType = e.pointerType;
    try {
      surface?.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer ids throw */
    }
    release = ctx.holdAutosave();
  };
  const onMove = (e: PointerEvent): void => {
    palm.note(e.pointerType, now());
    if (press !== null && e.pointerId === pressId) press.move(e);
  };
  const onUp = (e: PointerEvent): void => {
    palm.note(e.pointerType, now());
    if (press === null || e.pointerId !== pressId) return;
    const p = press;
    press = null;
    try {
      p.up(e);
    } finally {
      endPress();
    }
  };
  /** pointercancel, or the capture taken away (the system, a window blur):
   *  nothing is cut from this press */
  const onLost = (e: PointerEvent): void => {
    if (press === null || e.pointerId !== pressId) return;
    const p = press;
    press = null;
    try {
      p.cancel();
    } finally {
      endPress();
    }
  };

  /* ---------- the surface ---------- */

  const mountSurface = (): void => {
    if (surface) return;
    const s = document.createElement("div");
    s.className = "imged-cut";
    s.addEventListener("pointerdown", onDown);
    s.addEventListener("pointermove", onMove);
    s.addEventListener("pointerup", onUp);
    s.addEventListener("pointercancel", onLost);
    s.addEventListener("lostpointercapture", onLost);
    // directly under the selection chrome: a piece's handles stay on top
    const chrome = deps.select.chrome;
    if (chrome.parentNode === ctx.stage) ctx.stage.insertBefore(s, chrome);
    else ctx.stage.appendChild(s);
    surface = s;
  };
  const unmountSurface = (): void => {
    const s = surface;
    if (!s) return;
    s.removeEventListener("pointerdown", onDown);
    s.removeEventListener("pointermove", onMove);
    s.removeEventListener("pointerup", onUp);
    s.removeEventListener("pointercancel", onLost);
    s.removeEventListener("lostpointercapture", onLost);
    clearPreview();
    s.remove();
    surface = null;
  };

  /** Drop what is being drawn, nothing cut. */
  const cancel = (): void => {
    const p = press;
    if (p !== null) {
      press = null;
      p.cancel();
      endPress();
    }
    gesture.cancel();
    drafting = false;
    syncDrafting();
    clearPreview();
  };

  const load = (): void => {
    if (ready || loading) return;
    loading = true;
    loadCutDraw().then(
      () => {
        loading = false;
        if (disposed) return;
        ready = true;
        // cut layers drawn the plain way meanwhile are drawn again
        ctx.requestRender();
      },
      (e: unknown) => {
        loading = false;
        if (disposed) return;
        toast.error(CUT_UNAVAILABLE, { detail: describeError(e), op: "Image editor" });
        // the next pick tries again
        if (ctx.tools.get().tool === "cutout") ctx.tools.update((s) => withTool(s, "select"));
      },
    );
  };

  let lastTool = ctx.tools.get().tool;
  let lastShape = ctx.tools.get().cutShape;
  let lastMode = ctx.mode.get();
  const sync = (): void => {
    if (disposed) return;
    const s = ctx.tools.get();
    const m = ctx.mode.get();
    // a tool, shape or mode change drops a cut being drawn
    if (s.tool !== lastTool || s.cutShape !== lastShape || m !== lastMode) {
      if (s.tool !== lastTool && s.tool === "cutout") load();
      lastTool = s.tool;
      lastShape = s.cutShape;
      lastMode = m;
      cancel();
    }
    if (s.tool === "cutout" && m === "idle") mountSurface();
    else unmountSurface();
    // The shelf goes with the tool, not the mode: a crop makes the panel inert.
    const footer = deps.footer;
    if (s.tool === "cutout" && footer) shelf ??= mountPhotoShelf(ctx, { footer, cancelDraft: cancel });
    else if (shelf) {
      shelf.dispose();
      shelf = null;
    }
  };

  const unTools = ctx.tools.subscribe(sync);
  const unMode = ctx.mode.subscribe(sync);
  const unView = ctx.view.store.subscribe(() => {
    // a zoom or pan moves the outline with the picture (one write)
    if (svg) placePreview();
    // a second finger turns a touch press into a pinch: the view takes it
    if (press !== null && pressType === "touch" && ctx.view.panning) cancel();
  });
  if (ctx.tools.get().tool === "cutout") load();
  sync();

  return {
    // a tile dragged from the shelf takes Escape too
    busy: () => drafting || press !== null || gesture.open() || (shelf?.dragging() ?? false),
    dispose(): void {
      if (disposed) return;
      cancel();
      disposed = true;
      shelf?.dispose();
      shelf = null;
      gesture.dispose();
      unTools();
      unMode();
      unView();
      unmountSurface();
      if (raf !== 0) cancelAnimationFrame(raf);
      raf = 0;
      frameFns.clear();
      if (draftingClass) {
        draftingClass = false;
        ctx.stage.classList.remove(DRAFTING);
      }
    },
  };
}
