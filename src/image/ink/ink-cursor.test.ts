// The shared brush-size circle: what it lays out and, as much, what it does
// NOT write (it is placed on every pointer move).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeElement, installFakeDom, type FakeDocument } from "../../pdf/editor/fake-dom.test-util";
import { createInkCursor, type InkCursor } from "./ink-cursor";
import { CURSOR_MAX_CSS, CURSOR_TINY_CSS } from "./sizes";

let doc: FakeDocument;

beforeEach(() => {
  ({ doc } = installFakeDom((k, v) => vi.stubGlobal(k, v)));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Counts every style property and `hidden` write on the circle's element. */
function spyWrites(cur: InkCursor): { style: Record<string, number>; hidden: number } {
  const el = cur.el as unknown as FakeElement;
  const counts = { style: {} as Record<string, number>, hidden: 0 };
  const style = el.style;
  el.style = new Proxy(style, {
    set(t, k, v) {
      counts.style[String(k)] = (counts.style[String(k)] ?? 0) + 1;
      (t as Record<string, unknown>)[k as string] = v;
      return true;
    },
  });
  let hidden = el.hidden;
  Object.defineProperty(el, "hidden", {
    get: () => hidden,
    set: (v: boolean) => {
      counts.hidden++;
      hidden = v;
    },
  });
  return counts;
}

const make = (fixed = false): { cur: InkCursor; parent: FakeElement } => {
  const parent = doc.createElement("div");
  doc.body.appendChild(parent);
  return { cur: createInkCursor(parent as unknown as HTMLElement, fixed), parent };
};
const elOf = (cur: InkCursor): FakeElement => cur.el as unknown as FakeElement;

describe("createInkCursor", () => {
  it("is a hidden child of its parent until placed, and leaves with dispose", () => {
    const { cur, parent } = make();
    const el = elOf(cur);
    expect(el.parentNode).toBe(parent);
    expect(el.classList.contains("ink-cursor")).toBe(true);
    expect(el.classList.contains("ink-cursor--fixed")).toBe(false);
    expect(el.hidden).toBe(true);
    expect(cur.shown).toBe(false);
    cur.place(50, 60, 20);
    expect(el.hidden).toBe(false);
    expect(cur.shown).toBe(true);
    cur.dispose();
    expect(el.parentNode).toBeNull();
    expect(cur.shown).toBe(false);
    // a late move after the editor went away writes nothing and does not throw
    const w = spyWrites(cur);
    cur.place(1, 2, 30);
    cur.hide();
    expect(w.style).toEqual({});
    expect(w.hidden).toBe(0);
  });

  it("lays out the diameter around the centre", () => {
    const { cur } = make();
    cur.place(100, 80, 20);
    const el = elOf(cur);
    expect(el.style.width).toBe("20px");
    expect(el.style.height).toBe("20px");
    expect(el.style.transform).toBe("translate(90px, 70px)");
    expect(el.classList.contains("ink-cursor--tiny")).toBe(false);
    // a fractional diameter is laid out as it is (13.33 px at zoom 2, dpr 1.5)
    cur.place(0, 0, 40 / 3);
    expect(el.style.width).toBe(`${40 / 3}px`);
  });

  it("writes width and height only when the laid-out diameter changes", () => {
    const { cur } = make();
    const w = spyWrites(cur);
    cur.place(10, 10, 20);
    cur.place(30, 40, 20);
    cur.place(50, 60, 20);
    expect(w.style.width).toBe(1);
    expect(w.style.height).toBe(1);
    // the one write per move
    expect(w.style.transform).toBe(3);
    cur.place(50, 60, 24);
    expect(w.style.width).toBe(2);
    expect(w.style.height).toBe(2);
    expect(elOf(cur).style.width).toBe("24px");
    // two different tiny sizes are the same 9 px box: one write, not two
    cur.place(0, 0, 4);
    cur.place(0, 0, 2);
    expect(w.style.width).toBe(3);
    // two sizes past the cap are the same box too
    cur.place(0, 0, 5000);
    cur.place(0, 0, 9000);
    expect(w.style.width).toBe(4);
    expect(Object.keys(w.style).sort()).toEqual(["height", "transform", "width"]);
  });

  it("under the tiny threshold shows the dot alone in a 9 px box; above the cap it stops at 4096", () => {
    const { cur } = make();
    const el = elOf(cur);
    cur.place(100, 100, 4);
    expect(el.classList.contains("ink-cursor--tiny")).toBe(true);
    expect(el.style.width).toBe("9px");
    expect(el.style.height).toBe("9px");
    // still centred on the pointer
    expect(el.style.transform).toBe("translate(95.5px, 95.5px)");
    // exactly the threshold is a real circle
    cur.place(100, 100, CURSOR_TINY_CSS);
    expect(el.classList.contains("ink-cursor--tiny")).toBe(false);
    expect(el.style.width).toBe(`${CURSOR_TINY_CSS}px`);
    cur.place(0, 0, 5000);
    expect(el.style.width).toBe("4096px");
    expect(CURSOR_MAX_CSS).toBe(4096);
    expect(el.style.transform).toBe("translate(-2048px, -2048px)");
  });

  it("flips the tiny class only when the tiny state changes", () => {
    const { cur } = make();
    const el = elOf(cur);
    let toggles = 0;
    const cl = el.classList;
    Object.defineProperty(el, "classList", {
      get: () => ({
        ...cl,
        contains: cl.contains,
        toggle: (c: string, f?: boolean) => {
          toggles++;
          return cl.toggle(c, f);
        },
      }),
    });
    cur.place(0, 0, 20);
    cur.place(0, 0, 30);
    expect(toggles).toBe(0);
    cur.place(0, 0, 3);
    cur.place(0, 0, 4);
    expect(toggles).toBe(1);
    cur.place(0, 0, 12);
    expect(toggles).toBe(2);
  });

  it("writes hidden only when it flips", () => {
    const { cur } = make();
    const w = spyWrites(cur);
    cur.place(1, 1, 20);
    cur.place(2, 2, 20);
    expect(w.hidden).toBe(1);
    cur.hide();
    expect(w.hidden).toBe(2);
    expect(elOf(cur).hidden).toBe(true);
    expect(cur.shown).toBe(false);
    cur.hide();
    cur.hide();
    expect(w.hidden).toBe(2);
    cur.place(3, 3, 20);
    expect(w.hidden).toBe(3);
    expect(elOf(cur).hidden).toBe(false);
  });

  it("a diameter of 0 or not a number hides it (Shapes have no brush circle)", () => {
    const { cur } = make();
    const el = elOf(cur);
    cur.place(10, 10, 20);
    cur.place(10, 10, 0);
    expect(el.hidden).toBe(true);
    expect(cur.shown).toBe(false);
    cur.place(10, 10, 20);
    cur.place(10, 10, Number.NaN);
    expect(el.hidden).toBe(true);
    cur.place(Number.NaN, 10, 20);
    expect(el.hidden).toBe(true);
    // nothing laid out from a bad value
    expect(el.style.width).toBe("20px");
    expect(el.style.transform).toBe("translate(0px, 0px)");
  });

  it("the fixed variant has ink-cursor--fixed and takes client px", () => {
    const cur = createInkCursor(doc.body as unknown as HTMLElement, true);
    const el = elOf(cur);
    expect(el.parentNode).toBe(doc.body);
    expect(el.classList.contains("ink-cursor")).toBe(true);
    expect(el.classList.contains("ink-cursor--fixed")).toBe(true);
    cur.place(100, 100, 8);
    expect(el.style.width).toBe("8px");
    expect(el.style.transform).toBe("translate(96px, 96px)");
    cur.dispose();
    expect(doc.body.querySelector(".ink-cursor")).toBeNull();
  });
});
