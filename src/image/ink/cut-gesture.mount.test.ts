// The Cut out gesture's DOM driver (cut-gesture.ts createCutGesture) over the
// PDF editor's small fake DOM: which listeners exist when, what reaches the
// target, and which keys are taken. The target maps client px to local units
// with an offset and a scale (not 1), so a skipped mapping shows.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CutOutline } from "../../core/cut-outline";
import type { CutShapeKind } from "../../core/types";
import { FakeElement, FakeEvent, installFakeDom, key, type FakeDocument, type FakeWindow } from "../../pdf/editor/fake-dom.test-util";
import { createCutGesture, type CutGesture, type CutGestureHost, type CutPress, type CutPreview, type CutTarget } from "./cut-gesture";

let win: FakeWindow;
let doc: FakeDocument;
let surface: FakeElement;
let frames: (() => void)[];
let frameCalls: number;

beforeEach(() => {
  ({ win, doc } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  surface = doc.createElement("div");
  doc.body.appendChild(surface);
  frames = [];
  frameCalls = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** run the queued frames */
const flush = (): void => {
  for (const f of frames.splice(0)) f();
};

function makeHost(extra: Partial<CutGestureHost> = {}): CutGestureHost {
  return {
    surface: surface as unknown as HTMLElement,
    perCss: () => 1,
    frame: (fn) => {
      frameCalls++;
      frames.push(fn);
    },
    ...extra,
  };
}

interface Recorded {
  target: CutTarget;
  paints: (CutPreview | null)[];
  lands: CutOutline[];
  drops: number;
}

/** local = (client - (10, 20)) / 2: a 300 × 200 target */
function makeTarget(): Recorded {
  const r: Recorded = {
    paints: [],
    lands: [],
    drops: 0,
    target: {
      toLocal: (x, y) => ({ x: (x - 10) / 2, y: (y - 20) / 2 }),
      w: 300,
      h: 200,
      paint: (p) => r.paints.push(p),
      land: (o) => r.lands.push(o),
      dropped: () => r.drops++,
    },
  };
  return r;
}

/** a client point for a local one */
const client = (x: number, y: number): { clientX: number; clientY: number } => ({ clientX: 10 + x * 2, clientY: 20 + y * 2 });

const ptr = (type: string, x: number, y: number, extra: Record<string, unknown> = {}): PointerEvent =>
  new FakeEvent(type, { ...client(x, y), pointerType: "mouse", buttons: type === "pointerup" ? 0 : 1, shiftKey: false, timeStamp: 0, ...extra }) as unknown as PointerEvent;

function press(g: CutGesture, kind: CutShapeKind, t: CutTarget, x: number, y: number, ts = 0): CutPress {
  const p = g.press(ptr("pointerdown", x, y, { timeStamp: ts }), kind, t);
  if (!p) throw new Error("no press");
  return p;
}

/** one polygon click (press and release at a local point) */
function corner(g: CutGesture, t: CutTarget, x: number, y: number, ts: number): void {
  const p = press(g, "polygon", t, x, y, ts);
  p.up(ptr("pointerup", x, y, { timeStamp: ts }));
}

const keydowns = (): number => win.listenerCount("keydown");
const hovers = (): number => surface.listenerCount("pointermove");

describe("createCutGesture", () => {
  it("no listener exists before a press", () => {
    const g = createCutGesture(makeHost());
    expect(keydowns()).toBe(0);
    expect(hovers()).toBe(0);
    expect(doc.listenerCount("keydown")).toBe(0);
    expect(g.open()).toBe(false);
    expect(frameCalls).toBe(0);
  });

  it("a press adds exactly one window keydown listener (capture); landing removes it", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    const p = press(g, "rect", r.target, 20, 30);
    expect(keydowns()).toBe(1);
    // capture phase: a window listener in the bubble phase never sees a taken key
    const bubbled = vi.fn();
    win.addEventListener("keydown", bubbled);
    expect(keydowns()).toBe(2);
    key(doc.body, "Escape");
    expect(bubbled).not.toHaveBeenCalled();
    win.removeEventListener("keydown", bubbled);
    expect(keydowns()).toBe(0); // Escape ended the draft
    // a second cut that lands
    const q = press(g, "rect", r.target, 20, 30);
    q.move(ptr("pointermove", 100, 80));
    q.up(ptr("pointerup", 120, 90));
    expect(r.lands).toEqual([{ box: [20, 30, 100, 60] }]);
    expect(keydowns()).toBe(0);
    expect(hovers()).toBe(0);
    // the press that was dropped by Escape stays dead
    p.up(ptr("pointerup", 120, 90));
    expect(r.lands.length).toBe(1);
  });

  it("an open polygon adds one hover pointermove on the surface; closing removes it", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    const p = press(g, "polygon", r.target, 10, 10, 0);
    expect(hovers()).toBe(0); // pressed, not yet open
    p.up(ptr("pointerup", 10, 10, { timeStamp: 0 }));
    expect(hovers()).toBe(1);
    corner(g, r.target, 100, 10, 1000);
    corner(g, r.target, 100, 100, 2000);
    expect(hovers()).toBe(1);
    expect(keydowns()).toBe(1);
    const e = key(doc.body, "Enter");
    expect(e.defaultPrevented).toBe(true);
    expect(hovers()).toBe(0);
    expect(keydowns()).toBe(0);
    expect(r.lands.length).toBe(1);
    expect(r.lands[0]!.box).toEqual([10, 10, 90, 90]);
    expect(r.lands[0]!.shape?.k).toBe("polygon");
  });

  it("cancel() and dispose() remove every listener and call dropped()", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    corner(g, r.target, 10, 10, 0);
    corner(g, r.target, 100, 10, 1000);
    g.cancel();
    expect([keydowns(), hovers(), r.drops]).toEqual([0, 0, 1]);
    expect(r.paints[r.paints.length - 1]).toBeNull();
    expect(g.open()).toBe(false);
    g.cancel(); // nothing to drop: no second dropped()
    expect(r.drops).toBe(1);
    // dispose mid-drag
    const p = press(g, "lasso", r.target, 10, 10);
    p.move(ptr("pointermove", 50, 50));
    g.dispose();
    expect([keydowns(), hovers(), r.drops]).toEqual([0, 0, 2]);
    p.up(ptr("pointerup", 80, 10));
    expect(r.lands.length).toBe(0);
    // and never starts again
    expect(g.press(ptr("pointerdown", 10, 10), "rect", r.target)).toBeNull();
    expect(keydowns()).toBe(0);
  });

  it("Escape is stopped in the capture phase (the editor's own Escape does not run)", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    const docEsc = vi.fn();
    const winEsc = vi.fn();
    doc.addEventListener("keydown", docEsc);
    win.addEventListener("keydown", winEsc);
    const p = press(g, "rect", r.target, 20, 30);
    p.move(ptr("pointermove", 100, 80));
    const e = key(doc.body, "Escape");
    expect(e.defaultPrevented).toBe(true);
    expect(e.stopped).toBe(true);
    expect(docEsc).not.toHaveBeenCalled();
    expect(winEsc).not.toHaveBeenCalled();
    expect(r.drops).toBe(1);
    expect(r.paints[r.paints.length - 1]).toBeNull();
    // the release that follows cuts nothing
    p.up(ptr("pointerup", 120, 90));
    expect(r.lands.length).toBe(0);
    // with no draft, Escape is the editor's again
    key(doc.body, "Escape");
    expect(docEsc).toHaveBeenCalledTimes(1);
    // a key the draft does not take passes through untouched mid-drag
    const q = press(g, "rect", r.target, 20, 30);
    const z = key(doc.body, "z", { ctrlKey: true });
    expect(z.defaultPrevented).toBe(false);
    expect(docEsc).toHaveBeenCalledTimes(2);
    q.up(ptr("pointerup", 120, 90));
    expect(r.lands.length).toBe(1);
  });

  it("a hover with a button down is ignored; a hover paints once per frame", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    corner(g, r.target, 10, 10, 0);
    corner(g, r.target, 100, 10, 1000);
    flush();
    const calls = frameCalls;
    const painted = r.paints.length;
    surface.dispatchEvent(new FakeEvent("pointermove", { ...client(50, 80), buttons: 1 }));
    expect(frameCalls).toBe(calls);
    surface.dispatchEvent(new FakeEvent("pointermove", { ...client(40, 70), buttons: 0 }));
    surface.dispatchEvent(new FakeEvent("pointermove", { ...client(45, 75), buttons: 0 }));
    surface.dispatchEvent(new FakeEvent("pointermove", { ...client(50, 80), buttons: 0 }));
    expect(frameCalls).toBe(calls + 1);
    expect(r.paints.length).toBe(painted);
    flush();
    expect(r.paints.length).toBe(painted + 1);
    expect(r.paints[r.paints.length - 1]).toEqual({ path: "M10 10L100 10", guide: "M100 10L50 80L10 10", first: { x: 10, y: 10, hot: false } });
  });

  it("open() is true only between polygon presses", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    expect(g.open()).toBe(false);
    const p = press(g, "polygon", r.target, 10, 10, 0);
    expect(g.open()).toBe(false);
    p.up(ptr("pointerup", 10, 10, { timeStamp: 0 }));
    expect(g.open()).toBe(true);
    // the next press continues the polygon, whatever kind and target it names
    const other = makeTarget();
    const q = press(g, "rect", other.target, 100, 10, 1000);
    expect(g.open()).toBe(false);
    q.up(ptr("pointerup", 100, 10, { timeStamp: 1000 }));
    expect(g.open()).toBe(true);
    flush();
    expect(other.paints.length).toBe(0);
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10L100 10");
    g.cancel();
    // a rectangle is never open
    const s = press(g, "rect", r.target, 10, 10);
    s.move(ptr("pointermove", 50, 50));
    expect(g.open()).toBe(false);
    s.up(ptr("pointerup", 50, 50));
    expect(g.open()).toBe(false);
  });

  it("land() gets the outline; the preview stays until the editor clears it", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    const p = press(g, "ellipse", r.target, 20, 30);
    p.move(ptr("pointermove", 100, 80));
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toMatch(/^M100 55C/);
    p.up(ptr("pointerup", 120, 90));
    expect(r.lands).toEqual([{ box: [20, 30, 100, 60], shape: { k: "ellipse" } }]);
    const last = r.paints[r.paints.length - 1];
    expect(last).not.toBeNull();
    expect(last!.path).toMatch(/^M120 60C.*Z$/);
    expect(r.drops).toBe(0);
    // the frame queued before the release paints nothing over it
    flush();
    expect(r.paints[r.paints.length - 1]).toBe(last);
    // a later cancel of the press (capture lost on release) does nothing
    p.cancel();
    expect(r.drops).toBe(0);
  });

  it("an ignored key is neither prevented nor stopped and leaves the draft as it was", () => {
    const field = doc.createElement("input");
    doc.body.appendChild(field);
    const g = createCutGesture(makeHost({ ignoreKey: (e) => (e.target as unknown) === field }));
    const r = makeTarget();
    corner(g, r.target, 10, 10, 0);
    corner(g, r.target, 100, 10, 1000);
    const docKey = vi.fn();
    doc.addEventListener("keydown", docKey);
    for (const k of ["Backspace", "Escape", "Enter"]) {
      const e = key(field, k);
      expect(e.defaultPrevented, k).toBe(false);
      expect(e.stopped, k).toBe(false);
    }
    expect(docKey).toHaveBeenCalledTimes(3);
    expect(g.open()).toBe(true);
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10L100 10");
    // the same key outside the field is the draft's
    const e = key(doc.body, "Backspace");
    expect(e.defaultPrevented).toBe(true);
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10");
  });

  it("Ctrl+Z takes back a corner on any layout; Ctrl+Shift+Z (Redo) is not the draft's", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    corner(g, r.target, 10, 10, 0);
    corner(g, r.target, 100, 10, 1000);
    corner(g, r.target, 100, 100, 2000);
    const docKey = vi.fn();
    doc.addEventListener("keydown", docKey);
    // Redo passes through to the editor and leaves the corners alone
    const redo = key(doc.body, "Z", { ctrlKey: true, shiftKey: true });
    expect(redo.defaultPrevented).toBe(false);
    expect(docKey).toHaveBeenCalledTimes(1);
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10L100 10L100 100");
    // a Hebrew layout's Ctrl+Z ("ז" on the Z key) is the draft's, as the
    // editor's own shortcuts read it as Undo
    const he = key(doc.body, "ז", { ctrlKey: true, code: "KeyZ" });
    expect(he.defaultPrevented).toBe(true);
    expect(docKey).toHaveBeenCalledTimes(1);
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10L100 10");
    // that layout's letter without Ctrl, or on another key, is not
    expect(key(doc.body, "ז", { code: "KeyZ" }).defaultPrevented).toBe(false);
    expect(key(doc.body, "ש", { ctrlKey: true, code: "KeyA" }).defaultPrevented).toBe(false);
    expect(g.open()).toBe(true);
  });

  it("too small cuts nothing: dropped() and the preview cleared", () => {
    const g = createCutGesture(makeHost({ perCss: () => 0.5 }));
    const r = makeTarget();
    // 1.5 units across at 0.5 units per CSS px = 3 CSS px
    const p = press(g, "rect", r.target, 20, 30);
    p.up(ptr("pointerup", 21.5, 80));
    expect(r.lands.length).toBe(0);
    expect(r.drops).toBe(1);
    expect(r.paints[r.paints.length - 1]).toBeNull();
    expect(keydowns()).toBe(0);
  });

  it("a lasso takes every coalesced sample of a move", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    const p = press(g, "lasso", r.target, 10, 10);
    const subs = [ptr("pointermove", 20, 10), ptr("pointermove", 30, 15), ptr("pointermove", 40, 25)];
    p.move(new FakeEvent("pointermove", { ...client(40, 25), buttons: 1, getCoalescedEvents: () => subs }) as unknown as PointerEvent);
    flush();
    expect(r.paints[r.paints.length - 1]?.path).toBe("M10 10L20 10L30 15L40 25");
  });

  it("a press on a target with no area or no mapping starts nothing", () => {
    const g = createCutGesture(makeHost());
    const r = makeTarget();
    expect(g.press(ptr("pointerdown", 10, 10), "rect", { ...r.target, w: 0 })).toBeNull();
    expect(g.press(ptr("pointerdown", 10, 10), "rect", { ...r.target, toLocal: () => null })).toBeNull();
    expect(keydowns()).toBe(0);
  });
});
