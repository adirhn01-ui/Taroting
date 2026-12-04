// The Cut out shape chooser (cut-shape-panel.ts) over the PDF editor's small
// fake DOM. The host is a plain object holding the shape, as each editor's
// tool store would; every pick the chooser asks for is recorded.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CutShapeKind } from "../../core/types";
import { FakeElement, installFakeDom, key, type FakeDocument } from "../../pdf/editor/fake-dom.test-util";
import { CUT_SHAPE_CHOICES, cutShapeTitle, mountCutShapeChooser, type CutShapeChooserHost } from "./cut-shape-panel";

let doc: FakeDocument;

beforeEach(() => {
  ({ doc } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const q = (root: unknown, sel: string): FakeElement => {
  const e = (root as FakeElement).querySelector(sel);
  if (!e) throw new Error(`no ${sel}`);
  return e;
};
const qa = (root: unknown, sel: string): FakeElement[] => (root as FakeElement).querySelectorAll(sel);

function chooser(start: CutShapeKind = "ellipse") {
  const st = { shape: start };
  const writes: CutShapeKind[] = [];
  const host: CutShapeChooserHost = {
    read: () => st.shape,
    write: (k) => {
      writes.push(k);
      st.shape = k;
    },
  };
  const c = mountCutShapeChooser(host);
  doc.body.appendChild(c.el as unknown as FakeElement);
  return { st, writes, c, rows: qa(c.el, "[role=radio]") };
}

const checked = (rows: FakeElement[]): (string | null)[] => rows.map((r) => r.getAttribute("aria-checked"));

describe("the Cut out shape chooser", () => {
  it("four rows in order with labels, titles and icons", () => {
    const { c, rows } = chooser();
    const group = q(c.el, ".ink-presets");
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(group.getAttribute("aria-label")).toBe("Shape");
    // the field label over the list is the word the Shapes tool uses
    expect(q(c.el, ".field").children[0]!.textContent).toBe("Shape");
    expect(rows.map((r) => q(r, ".ink-preset__name").textContent)).toEqual(["Rectangle", "Ellipse", "Lasso", "Polygon"]);
    expect(rows.map((r) => r.getAttribute("aria-label"))).toEqual(["Rectangle", "Ellipse", "Lasso", "Polygon"]);
    expect(rows.map((r) => r.getAttribute("data-shape"))).toEqual(["rect", "ellipse", "lasso", "polygon"]);
    expect(rows.map((r) => r.title)).toEqual([
      "Rectangle: drag a box. Hold Shift for a square.",
      "Ellipse: drag across what you want. Hold Shift for a circle.",
      "Lasso: draw around what you want. It closes when you let go.",
      "Polygon: click corner by corner. Click the first corner, double-click or press Enter to finish. Backspace takes back a corner.",
    ]);
    expect(rows.map((r) => (r as unknown as HTMLButtonElement).type)).toEqual(["button", "button", "button", "button"]);
    // each row has its own dashed line icon, hidden from readers
    const icons = rows.map((r) => q(r, ".cut-shape__icon").innerHTML);
    for (const ico of icons) {
      expect(ico).toMatch(/^<svg [^>]*aria-hidden="true"/);
      expect(ico).toContain("stroke-dasharray");
      expect(ico).not.toMatch(/style=/); // the packaged app's CSP refuses inline styles
    }
    expect(new Set(icons).size).toBe(4);
    expect(CUT_SHAPE_CHOICES.map((x) => cutShapeTitle(x))).toEqual(rows.map((r) => r.title));
  });

  it("the row read() names is checked and the only one in the tab order", () => {
    for (const [i, k] of (["rect", "ellipse", "lasso", "polygon"] as const).entries()) {
      const { rows } = chooser(k);
      expect(rows.map((r) => r.tabIndex)).toEqual([0, 1, 2, 3].map((j) => (j === i ? 0 : -1)));
      expect(checked(rows)).toEqual([0, 1, 2, 3].map((j) => String(j === i)));
      expect(rows.map((r) => r.classList.contains("ink-preset--on"))).toEqual([0, 1, 2, 3].map((j) => j === i));
    }
  });

  it("a click writes the pick; a mouse click blurs", () => {
    const { rows, writes, st } = chooser("ellipse");
    rows[2]!.focus();
    rows[2]!.click(1);
    expect(writes).toEqual(["lasso"]);
    expect(st.shape).toBe("lasso");
    expect(doc.activeElement).not.toBe(rows[2]); // Space stays the pan key
    expect(checked(rows)).toEqual(["false", "false", "true", "false"]);
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, -1, 0, -1]);
    // Space / Enter on a row is a click with no detail: it picks and keeps focus
    rows[3]!.focus();
    rows[3]!.click(0);
    expect(writes).toEqual(["lasso", "polygon"]);
    expect(doc.activeElement).toBe(rows[3]);
    // picking the shape already in hand writes nothing
    rows[3]!.click(1);
    expect(writes).toHaveLength(2);
  });

  it("arrows move and pick, wrapping", () => {
    const { rows, st, writes } = chooser("lasso");
    key(rows[2]!, "ArrowDown");
    expect(st.shape).toBe("polygon");
    expect(doc.activeElement).toBe(rows[3]);
    const down = key(rows[3]!, "ArrowRight"); // wraps to the top
    expect(down.defaultPrevented).toBe(true);
    expect(st.shape).toBe("rect");
    expect(doc.activeElement).toBe(rows[0]);
    key(rows[0]!, "ArrowUp"); // and back round the bottom
    expect(st.shape).toBe("polygon");
    key(rows[3]!, "ArrowLeft");
    expect(st.shape).toBe("lasso");
    expect(writes).toEqual(["polygon", "rect", "polygon", "lasso"]);
    expect(checked(rows)).toEqual(["false", "false", "true", "false"]);
    // any other key is left alone
    const tab = key(rows[2]!, "Tab");
    expect(tab.defaultPrevented).toBe(false);
    expect(writes).toHaveLength(4);
  });

  it("the note shows the chosen shape's how-to", () => {
    const { c, rows } = chooser("rect");
    const note = q(c.el, ".insp-note");
    expect(note.textContent).toBe("Drag a box. Hold Shift for a square.");
    rows[3]!.click(1);
    expect(note.textContent).toBe(
      "Click corner by corner. Click the first corner, double-click or press Enter to finish. Backspace takes back a corner.",
    );
    rows[1]!.click(1);
    expect(note.textContent).toBe("Drag across what you want. Hold Shift for a circle.");
  });

  it("sync() writes only what moved", () => {
    const { c, rows, st } = chooser("rect");
    const note = q(c.el, ".insp-note");
    // the shape changes elsewhere (the other editor, a remembered setting)
    st.shape = "polygon";
    c.sync();
    expect(checked(rows)).toEqual(["false", "false", "false", "true"]);
    expect(note.textContent).toMatch(/^Click corner by corner/);
    // nothing moved: nothing is written (a hand-set value survives)
    rows[0]!.tabIndex = 7;
    note.textContent = "kept";
    const set = vi.spyOn(FakeElement.prototype, "setAttribute");
    c.sync();
    expect(set).not.toHaveBeenCalled();
    expect(rows[0]!.tabIndex).toBe(7);
    expect(note.textContent).toBe("kept");
  });

  it("dispose() removes every listener and the element", () => {
    const { c, rows } = chooser();
    const list = q(c.el, ".ink-presets");
    expect(rows.every((r) => r.listenerCount("click") === 1)).toBe(true);
    expect(list.listenerCount("keydown")).toBe(1);
    c.dispose();
    expect(rows.every((r) => r.listenerCount("click") === 0)).toBe(true);
    expect(list.listenerCount("keydown")).toBe(0);
    expect(doc.body.contains(c.el as unknown as FakeElement)).toBe(false);
  });
});
