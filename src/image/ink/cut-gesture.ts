// The Cut out gesture, shared by the image editor and the PDF editor so the
// four shapes (rectangle, ellipse, lasso, polygon) are made the same way in
// both. In SHARED_WITH_PDF. Two layers in one file:
//
//   CutDraft         — the pure state machine (no DOM, no listeners): every
//                      rule of how a shape is made lives here, so tests pin
//                      them once for both editors.
//   createCutGesture — the small DOM driver around it.
//
// Nothing at rest. No listener exists until a press with Cut out; from then
// until the cut ends there is ONE window keydown listener in the capture phase
// (a key the draft takes is prevented and stopped there, so the editor's own
// shortcuts never see it), and while a polygon is open between presses ONE
// hover pointermove on the host's surface and at most one queued frame. All of
// them go the moment the draft ends. The editor's own press plumbing captures
// the pointer and routes the press, as it does for every other tool, so its
// pan, palm and mode checks run first. Reached only through import() when
// Cut out is picked (directly, or from a cut module that is itself loaded that
// way), never from what an editor loads when it opens.

import type { CutShape, CutShapeKind } from "../../core/types";
import type { CutBox, CutOutline } from "../../core/cut-outline";
import { CUT_MIN_CSS, LASSO_TOLERANCE_CSS, enclosesEnough, outlineFromBox, outlineFromPoints, outlineSvgD } from "../../core/cut-outline";
import { CUT_SHAPE_MAX_POINTS } from "../../core/cut-shape";
import { collectPoints } from "./input";

/** Close radius around a polygon's first corner, CSS px (mouse, pen). */
export const CLOSE_CSS = 8;
/** The same for a finger. */
export const CLOSE_TOUCH_CSS = 16;
/** Two presses this close in time and place are a double-click. */
export const DOUBLE_MS = 500;
export const DOUBLE_CSS = 6;
export const DOUBLE_TOUCH_CSS = 12;
/** Lasso samples closer than this (CSS px) are dropped while drawing. */
export const LASSO_SPACING_CSS = 1;
/** The size of the lasso's raw sample buffer; it halves when full and the
 *  line keeps going. */
export const LASSO_RAW_MAX = 65_536;
/** The ring drawn on a polygon's first corner, radius in CSS px, and its
 *  radius while a release there would close the polygon. Both editors draw
 *  the same ring. */
export const FIRST_RING_CSS = 4;
export const FIRST_RING_HOT_CSS = 6;

export interface CutPt {
  x: number;
  y: number;
}

/** Where one cut is made: fixed for the life of a draft (a polygon stays on
 *  the page it began on). */
export interface CutTarget {
  /** a client point in the target's space (drags may leave it); null = cannot map now */
  toLocal(clientX: number, clientY: number): CutPt | null;
  /** the area a cut may cover, local units: [0, w] × [0, h] */
  readonly w: number;
  readonly h: number;
  /** draw what is being made (local units), or clear it (null) */
  paint(p: CutPreview | null): void;
  /** a finished outline: cut it. The final outline stays painted; the
   *  editor clears it (paint(null)) when the cut lands or is refused. */
  land(o: CutOutline): void;
  /** the draft ended with nothing cut (Escape, too small, cancel()); the
   *  preview is already cleared */
  dropped(): void;
}

export interface CutGestureHost {
  /** where the editor's pointer events arrive (PDF: view.el; image: its stage
   *  surface); the hover listener sits here while a polygon is open */
  surface: HTMLElement;
  /** local units per CSS px NOW (PDF: 1 / zoom; image: picture px per CSS px) */
  perCss(): number;
  /** run fn once on the next frame (coalesced) — PDF env.frame */
  frame(fn: () => void): void;
  /** this key is not the draft's, whatever it is (default: none is ignored) */
  ignoreKey?(e: KeyboardEvent): boolean;
}

/** What is drawn while a cut is made, local units. Both strings in the
 *  marquee look (dashed accent line, non-scaling). */
export interface CutPreview {
  /** the outline as it stands: closed for rect / ellipse / a finished lasso;
   *  the line so far for a lasso being drawn; the corners joined for a polygon */
  path: string;
  /** lasso: pointer → start; polygon: last corner → pointer → first corner; else null */
  guide: string | null;
  /** polygon: the first corner, and whether a release there closes it */
  first: { x: number; y: number; hot: boolean } | null;
}

/** One press, for the editor's press plumbing (structurally the PDF
 *  editor's `Gesture`, env.ts). After Escape or cancel() its calls do nothing. */
export interface CutPress {
  move(e: PointerEvent): void;
  up(e: PointerEvent): void;
  cancel(): void;
}

export interface CutGesture {
  /** A button-0 press with Cut out that the editor did not give to something
   *  else. While a polygon is open, `kind` and `target` are ignored and the
   *  press continues it. Null = nothing starts (no target area). */
  press(e: PointerEvent, kind: CutShapeKind, target: CutTarget): CutPress | null;
  /** a polygon is open between presses: route every press here first */
  open(): boolean;
  /** drop what is being made, nothing cut (tool, shape, mode or page changed) */
  cancel(): void;
  /** cancel() and never start again */
  dispose(): void;
}

export function createCutGesture(host: CutGestureHost): CutGesture {
  let draft: CutDraft | null = null;
  let target: CutTarget | null = null;
  let step: CutStep = "dropped";
  /** the press now in progress: a CutPress for any other one does nothing */
  let live: object | null = null;
  let keyOn = false;
  let hoverOn = false;
  let queued = false;
  let disposed = false;

  const local = (t: CutTarget, x: number, y: number): CutPt | null => {
    const p = t.toLocal(x, y);
    return p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : null;
  };

  // One stable function, so a host that coalesces by function (the PDF
  // editor's frame queue) runs it once however often it is asked for.
  const paintNow = (): void => {
    queued = false;
    if (draft && target) target.paint(draft.preview(host.perCss()));
  };
  const schedule = (): void => {
    if (queued) return;
    queued = true;
    host.frame(paintNow);
  };

  const onKey = (e: KeyboardEvent): void => {
    if (!draft) return;
    // A key typed into a field or pressed in a dialog goes where it always
    // goes; the draft stays as it is.
    if (host.ignoreKey?.(e)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    let k = e.key;
    if (ctrl && k.length === 1 && k.codePointAt(0)! > 127 && e.code === "KeyZ") {
      // A Hebrew or Russian layout types a letter of its own on the Z key;
      // the editor's shortcuts read that key by its place as Undo
      // (physicalChordOf), so the draft must read it the same way or Undo
      // would act on the page behind an open polygon.
      k = "z";
    }
    // Ctrl+Shift+Z is Redo, not Undo: it is never the draft's (like Ctrl+Y).
    if (ctrl && e.shiftKey && (k === "z" || k === "Z")) return;
    const s = draft.key(k, ctrl);
    if (s === null) return;
    e.preventDefault();
    e.stopPropagation();
    if (s === "dropped" || s === "done") live = null;
    after(s);
  };

  const onHover = (e: PointerEvent): void => {
    if (!draft || !target || step !== "open" || e.buttons !== 0) return;
    const p = local(target, e.clientX, e.clientY);
    if (!p) return;
    draft.hover(p.x, p.y, host.perCss());
    schedule();
  };

  /** Listeners off, state forgotten. The caller paints and tells the target. */
  const end = (): void => {
    if (keyOn) window.removeEventListener("keydown", onKey, true);
    if (hoverOn) host.surface.removeEventListener("pointermove", onHover);
    keyOn = false;
    hoverOn = false;
    draft = null;
    target = null;
    live = null;
    step = "dropped";
    queued = false;
  };

  const drop = (): void => {
    const t = target;
    end();
    t?.paint(null);
    t?.dropped();
  };

  const finish = (): void => {
    const d = draft!;
    const t = target!;
    const per = host.perCss();
    const o = d.result(per);
    if (!o) {
      drop();
      return;
    }
    const shown = d.preview(per);
    end();
    // the final outline stays where it was let go until the cut lands
    t.paint(shown);
    t.land(o);
  };

  const after = (s: CutStep): void => {
    step = s;
    if (s === "done") finish();
    else if (s === "dropped") drop();
    else {
      if (s === "open" && !hoverOn) {
        host.surface.addEventListener("pointermove", onHover);
        hoverOn = true;
      }
      schedule();
    }
  };

  return {
    press(e, kind, t): CutPress | null {
      if (disposed) return null;
      const touch = e.pointerType === "touch";
      if (draft) {
        // only an open polygon takes another press; it stays on its own target
        if (step !== "open" || !target) return null;
        const p = local(target, e.clientX, e.clientY);
        if (!p) return null;
        step = draft.down(p.x, p.y, e.timeStamp, host.perCss(), touch);
      } else {
        if (!(t.w > 0 && t.h > 0)) return null;
        const p = local(t, e.clientX, e.clientY);
        if (!p) return null;
        draft = new CutDraft(kind, t.w, t.h);
        target = t;
        step = draft.down(p.x, p.y, e.timeStamp, host.perCss(), touch);
        window.addEventListener("keydown", onKey, true);
        keyOn = true;
      }
      schedule();
      const me = {};
      live = me;
      const mine = (): boolean => live === me && draft !== null && target !== null;
      return {
        move(ev: PointerEvent): void {
          if (!mine()) return;
          const d = draft!;
          const tg = target!;
          const per = host.perCss();
          // a lasso takes every sample the browser coalesced; the others only
          // need where the pointer is now
          const samples = d.kind === "lasso" ? collectPoints(ev) : [ev];
          for (const s of samples) {
            const p = local(tg, s.clientX, s.clientY);
            if (p) d.move(p.x, p.y, ev.shiftKey, per);
          }
          schedule();
        },
        up(ev: PointerEvent): void {
          if (!mine()) return;
          live = null;
          const d = draft!;
          const p = local(target!, ev.clientX, ev.clientY);
          after(p ? d.up(p.x, p.y, ev.timeStamp, ev.shiftKey, host.perCss()) : d.pressCancelled());
        },
        cancel(): void {
          if (!mine()) return;
          live = null;
          after(draft!.pressCancelled());
        },
      };
    },
    open: (): boolean => draft !== null && step === "open",
    cancel(): void {
      if (draft) drop();
    },
    dispose(): void {
      if (draft) drop();
      disposed = true;
    },
  };
}

export type CutStep = "drawing" | "open" | "done" | "dropped";

/** A release this close (CSS px) to the last corner adds no corner. */
const SAME_CORNER_CSS = 0.5;
/** Decimals of the preview's path data (page points, picture px). */
const PREVIEW_DIGITS = 2;
const ELLIPSE: CutShape = { k: "ellipse" };

const fmt = (v: number): string => String(Number(v.toFixed(PREVIEW_DIGITS)) + 0);
const clampTo = (v: number, hi: number): number => (v > 0 ? (v < hi ? v : hi) : 0);

/** The pure machine, for tests and for anyone who needs it without the DOM.
 *  Every point is clamped into the target's area [0, w] × [0, h] as it
 *  arrives, so a drag that leaves the target follows its edge. */
export class CutDraft {
  readonly kind: CutShapeKind;
  private readonly w: number;
  private readonly h: number;
  /** null until the first press */
  private step: CutStep | null = null;
  /** what result() worked out, once the draft is done */
  private final: CutOutline | null | undefined = undefined;

  // rectangle and ellipse: the press corner and the pointer
  private ax = 0;
  private ay = 0;
  private bx = 0;
  private by = 0;
  private shift = false;

  // lasso: the kept samples, their minimum spacing (a multiple of
  // LASSO_SPACING_CSS, doubled each time the buffer halves), the preview line
  // and where the pointer is now
  private raw = new Float64Array(512);
  private n = 0;
  private spacing = 1;
  private line = "";
  private px = 0;
  private py = 0;

  // polygon: the corners taken, a press in progress, the pointer (the coming
  // corner while pressed, the hover between presses) and the last release
  private corners: number[] = [];
  private cornerPath: string | null = null;
  private pressing = false;
  private touch = false;
  private hasPt = false;
  private ptX = 0;
  private ptY = 0;
  private lastUp: { x: number; y: number; t: number } | null = null;

  constructor(kind: CutShapeKind, w: number, h: number) {
    this.kind = kind;
    this.w = w > 0 ? w : 0;
    this.h = h > 0 ? h : 0;
  }

  private get now(): CutStep {
    return this.step ?? "dropped";
  }

  /** a press at local (x, y); t = event timeStamp ms; touch widens the radii */
  down(x: number, y: number, _t: number, _perCss: number, touch: boolean): CutStep {
    if (this.step === "done" || this.step === "dropped") return this.step;
    const cx = clampTo(x, this.w);
    const cy = clampTo(y, this.h);
    if (this.kind === "polygon") {
      if (this.pressing) return this.now;
      this.pressing = true;
      this.touch = touch;
      this.setPt(cx, cy);
      return (this.step = "drawing");
    }
    if (this.step !== null) return this.step;
    this.step = "drawing";
    if (this.kind === "lasso") {
      this.px = cx;
      this.py = cy;
      this.addSample(cx, cy, 0);
    } else {
      this.ax = this.bx = cx;
      this.ay = this.by = cy;
    }
    return this.step;
  }

  /** a move while pressed; shift as on the event */
  move(x: number, y: number, shift: boolean, perCss: number): void {
    if (this.step !== "drawing") return;
    const cx = clampTo(x, this.w);
    const cy = clampTo(y, this.h);
    if (this.kind === "lasso") {
      this.px = cx;
      this.py = cy;
      this.addSample(cx, cy, perCss);
    } else if (this.kind === "polygon") {
      if (this.pressing) this.setPt(cx, cy);
    } else {
      this.bx = cx;
      this.by = cy;
      this.shift = shift;
    }
  }

  /** a hover move between polygon presses */
  hover(x: number, y: number, _perCss: number): void {
    if (this.kind !== "polygon" || this.step !== "open" || this.pressing) return;
    this.touch = false; // a finger has no hover
    this.setPt(clampTo(x, this.w), clampTo(y, this.h));
  }

  up(x: number, y: number, t: number, shift: boolean, perCss: number): CutStep {
    if (this.step !== "drawing") return this.now;
    const cx = clampTo(x, this.w);
    const cy = clampTo(y, this.h);
    if (this.kind === "polygon") return this.corner(cx, cy, t, perCss);
    if (this.kind === "lasso") {
      this.px = cx;
      this.py = cy;
      this.addSample(cx, cy, perCss);
    } else {
      this.bx = cx;
      this.by = cy;
      this.shift = shift;
    }
    return (this.step = "done");
  }

  /** the press was cancelled by the pointer (not the person) */
  pressCancelled(): CutStep {
    if (this.step !== "drawing") return this.now;
    if (this.kind === "polygon") {
      // only the coming corner goes; the corners already taken stay open
      this.pressing = false;
      this.hasPt = false;
      return (this.step = this.corners.length > 0 ? "open" : "dropped");
    }
    return (this.step = "dropped");
  }

  /** a key; null = not the draft's key (let it through) */
  key(key: string, ctrl: boolean): CutStep | null {
    if (this.step !== "drawing" && this.step !== "open") return null;
    if (key === "Escape") return (this.step = "dropped");
    if (this.kind !== "polygon") return null;
    if (key === "Enter") {
      if (this.corners.length / 2 >= 3) return this.close();
      return this.step; // fewer than 3 corners: taken, nothing happens
    }
    if (key === "Backspace" || key === "Delete" || (ctrl && (key === "z" || key === "Z"))) {
      this.corners.length = Math.max(0, this.corners.length - 2);
      this.cornerPath = null;
      if (this.corners.length === 0) return (this.step = "dropped");
      return this.step;
    }
    return null;
  }

  preview(perCss: number): CutPreview {
    const none: CutPreview = { path: "", guide: null, first: null };
    if (this.step === "done") {
      const o = this.result(perCss);
      return o ? { path: outlineSvgD(o.shape, o.box[0], o.box[1], o.box[2], o.box[3], PREVIEW_DIGITS), guide: null, first: null } : none;
    }
    if (this.step !== "drawing" && this.step !== "open") return none;
    if (this.kind === "lasso") {
      return { path: this.line, guide: `M${fmt(this.px)} ${fmt(this.py)}L${fmt(this.raw[0]!)} ${fmt(this.raw[1]!)}`, first: null };
    }
    if (this.kind === "polygon") return this.polygonPreview(perCss);
    const [x, y, w, h] = this.box();
    return { path: outlineSvgD(this.kind === "ellipse" ? ELLIPSE : undefined, x, y, w, h, PREVIEW_DIGITS), guide: null, first: null };
  }

  /** after "done": the outline, or null when it does not enclose enough */
  result(perCss: number): CutOutline | null {
    if (this.step !== "done") return null;
    if (this.final !== undefined) return this.final;
    let o: CutOutline | null;
    if (this.kind === "lasso") o = outlineFromPoints("lasso", this.raw, this.n, LASSO_TOLERANCE_CSS * perCss);
    else if (this.kind === "polygon") o = outlineFromPoints("polygon", this.corners, this.corners.length / 2, 0);
    else o = outlineFromBox(this.kind, this.box());
    if (o && !enclosesEnough(o, CUT_MIN_CSS * perCss)) o = null;
    return (this.final = o);
  }

  /* ---- rectangle and ellipse ---- */

  /** The dragged box; with Shift a square from the press corner, shortened
   *  on both sides when the target's edge would cut it. */
  private box(): CutBox {
    let bx = this.bx;
    let by = this.by;
    if (this.shift) {
      const dx = bx - this.ax;
      const dy = by - this.ay;
      const sx = dx < 0 ? -1 : 1;
      const sy = dy < 0 ? -1 : 1;
      const room = Math.min(sx < 0 ? this.ax : this.w - this.ax, sy < 0 ? this.ay : this.h - this.ay);
      const side = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), room);
      bx = this.ax + sx * side;
      by = this.ay + sy * side;
    }
    return [Math.min(this.ax, bx), Math.min(this.ay, by), Math.abs(bx - this.ax), Math.abs(by - this.ay)];
  }

  /* ---- lasso ---- */

  private addSample(x: number, y: number, perCss: number): void {
    if (this.n > 0) {
      const lx = this.raw[this.n * 2 - 2]!;
      const ly = this.raw[this.n * 2 - 1]!;
      if (Math.hypot(x - lx, y - ly) < LASSO_SPACING_CSS * this.spacing * perCss) return;
      if (this.n >= LASSO_RAW_MAX) {
        this.halve();
        const kx = this.raw[this.n * 2 - 2]!;
        const ky = this.raw[this.n * 2 - 1]!;
        if (Math.hypot(x - kx, y - ky) < LASSO_SPACING_CSS * this.spacing * perCss) return;
      }
    }
    if (this.n * 2 >= this.raw.length) {
      const grown = new Float64Array(Math.min(this.raw.length * 2, LASSO_RAW_MAX * 2));
      grown.set(this.raw);
      this.raw = grown;
    }
    this.raw[this.n * 2] = x;
    this.raw[this.n * 2 + 1] = y;
    this.n++;
    // only the new piece is appended: the line is never rebuilt while drawing
    this.line += `${this.n === 1 ? "M" : "L"}${fmt(x)} ${fmt(y)}`;
  }

  /** The buffer is full: every other sample goes and the spacing doubles. A
   *  few times at most, in a minutes-long drag. */
  private halve(): void {
    const m = Math.ceil(this.n / 2);
    for (let i = 1; i < m; i++) {
      this.raw[i * 2] = this.raw[i * 4]!;
      this.raw[i * 2 + 1] = this.raw[i * 4 + 1]!;
    }
    this.n = m;
    this.spacing *= 2;
    let line = "";
    for (let i = 0; i < m; i++) line += `${i === 0 ? "M" : "L"}${fmt(this.raw[i * 2]!)} ${fmt(this.raw[i * 2 + 1]!)}`;
    this.line = line;
  }

  /* ---- polygon ---- */

  private setPt(x: number, y: number): void {
    this.hasPt = true;
    this.ptX = x;
    this.ptY = y;
  }

  private close(): CutStep {
    this.pressing = false;
    return (this.step = "done");
  }

  /** A release: a corner, or closing, or nothing (see each rule). */
  private corner(x: number, y: number, t: number, perCss: number): CutStep {
    this.pressing = false;
    this.setPt(x, y);
    const c = this.corners;
    const n = c.length / 2;
    const near = (ax: number, ay: number, css: number): boolean => Math.hypot(x - ax, y - ay) <= css * perCss;
    const prev = this.lastUp;
    this.lastUp = { x, y, t };
    const onFirst = n > 0 && near(c[0]!, c[1]!, this.touch ? CLOSE_TOUCH_CSS : CLOSE_CSS);
    if (onFirst && n >= 3) return this.close();
    // the second click of a double-click finishes; it is never a corner
    if (prev !== null && t - prev.t <= DOUBLE_MS && near(prev.x, prev.y, this.touch ? DOUBLE_TOUCH_CSS : DOUBLE_CSS)) {
      return n >= 3 ? this.close() : (this.step = "open");
    }
    if (onFirst || (n > 0 && near(c[c.length - 2]!, c[c.length - 1]!, SAME_CORNER_CSS))) return (this.step = "open");
    c.push(x, y);
    this.cornerPath = null;
    if (c.length / 2 >= CUT_SHAPE_MAX_POINTS) return this.close();
    return (this.step = "open");
  }

  private polygonPreview(perCss: number): CutPreview {
    const c = this.corners;
    const n = c.length / 2;
    if (n === 0) return { path: "", guide: null, first: this.hasPt ? { x: this.ptX, y: this.ptY, hot: false } : null };
    if (this.cornerPath === null) {
      let d = "";
      for (let i = 0; i < n; i++) d += `${i === 0 ? "M" : "L"}${fmt(c[i * 2]!)} ${fmt(c[i * 2 + 1]!)}`;
      this.cornerPath = d;
    }
    const fx = c[0]!;
    const fy = c[1]!;
    const last = `M${fmt(c[c.length - 2]!)} ${fmt(c[c.length - 1]!)}`;
    const back = `L${fmt(fx)} ${fmt(fy)}`;
    const guide = this.hasPt ? `${last}L${fmt(this.ptX)} ${fmt(this.ptY)}${back}` : n >= 2 ? `${last}${back}` : null;
    const r = (this.touch ? CLOSE_TOUCH_CSS : CLOSE_CSS) * perCss;
    const hot = n >= 3 && this.hasPt && Math.hypot(this.ptX - fx, this.ptY - fy) <= r;
    return { path: this.cornerPath, guide, first: { x: fx, y: fy, hot } };
  }
}
