// The shared Brush / Eraser / Shapes panels (ink-panel.ts) over the PDF
// editor's small fake DOM. The host is a plain object holding the state, as
// each editor's store would; every write the panel asks for is recorded.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InkEraseMode, InkKind, ShapeKind } from "../../core/types";
import { FakeElement, FakeEvent, installFakeDom, key, type FakeDocument } from "../../pdf/editor/fake-dom.test-util";
import {
  mountBrushPanel,
  mountEraserPanel,
  mountShapePanel,
  PART_TITLE,
  PRESSURE_TITLE,
  SMOOTHING_TITLE,
  WHOLE_TITLE,
  presetTitle,
  type BrushPanelHost,
  type BrushPanelPatch,
  type BrushPanelState,
} from "./ink-panel";
import { inkSizeToSlider } from "./sizes";

let doc: FakeDocument;

beforeEach(() => {
  ({ doc } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  // No 2D context in node: the samples are painted by the real painters in
  // the app (the E2E reads their pixels); here the panel must build without.
  vi.spyOn(FakeElement.prototype, "getContext").mockReturnValue(null);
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
const fire = (t: FakeElement, type: string, init: Record<string, unknown> = {}): void => {
  t.dispatchEvent(new FakeEvent(type, init));
};
/** the field whose label reads `label` */
const fieldOf = (root: unknown, label: string): FakeElement => {
  const f = qa(root, ".field").find((x) => x.children[0]?.textContent === label);
  if (!f) throw new Error(`no field ${label}`);
  return f;
};

function brushHost(over: Partial<BrushPanelState> = {}, extra: Partial<BrushPanelHost> = {}) {
  const st: BrushPanelState = {
    preset: "pen",
    colors: { pen: "#000000", pencil: "#3a3a3a", marker: "#ffd400" },
    sizes: { pen: 4, pencil: 3, marker: 18 },
    opacity: { pen: 1, pencil: 1, marker: 0.4 },
    pressure: { pen: "size", pencil: "both", marker: "off" },
    smoothing: "medium",
    ...over,
  };
  const writes: BrushPanelPatch[] = [];
  const host: BrushPanelHost = {
    unit: "px",
    grain: true,
    pdf: false,
    read: () => st,
    write: (p) => {
      writes.push(p);
      const k = st.preset;
      if ("preset" in p) st.preset = p.preset;
      else if ("size" in p) st.sizes = { ...st.sizes, [k]: p.size };
      else if ("opacity" in p) st.opacity = { ...st.opacity, [k]: p.opacity };
      else if ("pressure" in p) st.pressure = { ...st.pressure, [k]: p.pressure };
      else st.smoothing = p.smoothing;
    },
    chord: (k: InkKind) => ({ pen: "P", pencil: "B", marker: "H" })[k],
    ...extra,
  };
  return { st, writes, host };
}

function mountOnPage<T extends { el: HTMLElement }>(c: T): T {
  doc.body.appendChild(c.el as unknown as FakeElement);
  return c;
}

describe("the Brush panel", () => {
  it("lists Pen, Pencil and Marker in that order with the preset in hand checked; a click picks one", () => {
    const { host, writes, st } = brushHost();
    const p = mountOnPage(mountBrushPanel(host));
    const group = q(p.el, ".ink-presets");
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(group.getAttribute("aria-label")).toBe("Brush presets");
    const rows = qa(p.el, "[role=radio]");
    expect(rows.map((r) => q(r, ".ink-preset__name").textContent)).toEqual(["Pen", "Pencil", "Marker"]);
    expect(rows.map((r) => r.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(rows.map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    expect(rows[0]!.classList.contains("ink-preset--on")).toBe(true);
    expect(rows.map((r) => q(r, ".ink-preset__size").textContent)).toEqual(["4 px", "3 px", "18 px"]);
    rows[1]!.click();
    expect(writes).toEqual([{ preset: "pencil" }]);
    expect(st.preset).toBe("pencil");
    expect(rows.map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(rows.map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    // picking the preset already in hand writes nothing
    rows[1]!.click();
    expect(writes).toHaveLength(1);
  });

  it("each row's title carries its live chord and drops it when unbound; the PDF Marker names Highlight text", () => {
    const { host } = brushHost({}, { chord: (k) => (k === "pencil" ? "" : k === "pen" ? "P" : "H") });
    const p = mountBrushPanel(host);
    const [pen, pencil, marker] = qa(p.el, "[role=radio]");
    expect(pen!.title).toBe("Pen (P): a solid line");
    expect(pencil!.title).toBe("Pencil: a soft line");
    // pressure is each preset's own choice and a mouse never varies it, so no
    // tooltip may promise a pressure effect, in either editor
    for (const kind of ["pen", "pencil", "marker"] as const) {
      for (const pdfMode of [false, true]) expect(presetTitle(kind, "X", pdfMode)).not.toMatch(/press/i);
    }
    expect(marker!.title).toBe("Marker (H): a wide see-through line you draw by hand");
    expect(presetTitle("marker", "H", true)).toBe(
      "Marker (H): a wide see-through line you draw by hand. To mark printed text, use Highlight text.",
    );
    const pdf = mountBrushPanel(brushHost({}, { pdf: true, unit: "pt" }).host);
    expect(qa(pdf.el, "[role=radio]")[2]!.title).toBe(presetTitle("marker", "H", true));
    expect(q(pdf.el, ".ink-preset__size").textContent).toBe("4 pt");
  });

  it("ArrowDown and ArrowUp move the choice and the focus", () => {
    const { host, st } = brushHost();
    const p = mountOnPage(mountBrushPanel(host));
    const rows = qa(p.el, "[role=radio]");
    key(rows[0]!, "ArrowDown");
    expect(st.preset).toBe("pencil");
    expect(doc.activeElement).toBe(rows[1]);
    key(rows[1]!, "ArrowUp");
    key(rows[0]!, "ArrowUp");
    expect(st.preset).toBe("marker");
    expect(doc.activeElement).toBe(rows[2]);
  });

  it("Size: the range at its top writes 1000, the box writes a clamped size and settles to the stored one", () => {
    const { host, writes } = brushHost();
    const p = mountOnPage(mountBrushPanel(host));
    const size = fieldOf(p.el, "Size");
    const range = q(size, "input.slider");
    const box = q(size, "input.insp-num");
    expect(range.getAttribute("aria-label")).toBe("Size in pixels");
    expect(box.getAttribute("aria-label")).toBe("Size in pixels");
    const bx = box as unknown as HTMLInputElement;
    expect([bx.min, bx.max, bx.step]).toEqual(["0.5", "1000", "any"]);
    expect(q(size, ".ink-unit").textContent).toBe("px");
    expect(box.value).toBe("4");
    range.value = "1000";
    fire(range, "input");
    expect(writes.at(-1)).toEqual({ size: 1000 });
    box.focus();
    box.value = "2.26";
    fire(box, "input");
    expect(writes.at(-1)).toEqual({ size: 2.3 });
    // the field being typed into is never overwritten by the panel
    expect(box.value).toBe("2.26");
    box.value = "5000";
    fire(box, "input");
    expect(writes.at(-1)).toEqual({ size: 1000 });
    fire(box, "change");
    expect(box.value).toBe("1000");
    // an empty or unreadable box writes nothing
    const n = writes.length;
    box.value = "";
    fire(box, "input");
    expect(writes).toHaveLength(n);
  });

  it("the PDF unit reads points", () => {
    const p = mountBrushPanel(brushHost({}, { unit: "pt" }).host);
    const size = fieldOf(p.el, "Size");
    expect(q(size, "input.slider").getAttribute("aria-label")).toBe("Size in points");
    expect(q(size, ".ink-unit").textContent).toBe("pt");
  });

  it("Opacity 40 writes 0.4 to the preset in hand", () => {
    const { host, writes, st } = brushHost({ preset: "marker" });
    const p = mountOnPage(mountBrushPanel(host));
    const op = fieldOf(p.el, "Opacity");
    const range = q(op, "input.slider");
    expect(range.getAttribute("aria-label")).toBe("Opacity");
    const rg = range as unknown as HTMLInputElement;
    expect([rg.min, rg.max]).toEqual(["1", "100"]);
    expect(range.value).toBe("40");
    range.value = "25";
    fire(range, "input");
    expect(writes.at(-1)).toEqual({ opacity: 0.25 });
    expect(st.opacity.marker).toBe(0.25);
    const box = q(op, "input.insp-num");
    box.focus();
    box.value = "40";
    fire(box, "input");
    expect(writes.at(-1)).toEqual({ opacity: 0.4 });
    box.value = "0";
    fire(box, "input");
    expect(writes.at(-1)).toEqual({ opacity: 0.01 });
  });

  it("More starts closed; a click shows Pressure and Smoothing with their titles", () => {
    const p = mountOnPage(mountBrushPanel(brushHost().host));
    const more = q(p.el, "button.ink-more");
    const body = q(p.el, ".ink-more__body");
    expect(more.textContent).toBe("More");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(body.hidden).toBe(true);
    more.click();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(body.hidden).toBe(false);
    const pressure = q(body, "select[aria-label=Pressure]");
    const smoothing = q(body, "select[aria-label=Smoothing]");
    expect(pressure.title).toBe(PRESSURE_TITLE);
    expect(smoothing.title).toBe(SMOOTHING_TITLE);
    expect(qa(pressure, "option").map((o) => o.textContent)).toEqual(["Off", "Size", "Opacity", "Size and opacity"]);
    expect(pressure.value).toBe("size");
    expect(qa(smoothing, "option").map((o) => o.textContent)).toEqual(["Off", "Low", "Medium", "High"]);
    expect(smoothing.value).toBe("medium");
    p.closeMore();
    expect(body.hidden).toBe(true);
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("the Marker's Pressure offers only Off and Opacity, and a pick writes the mode", () => {
    const { host, writes } = brushHost({ preset: "marker" });
    const p = mountBrushPanel(host);
    const pressure = q(p.el, "select[aria-label=Pressure]");
    expect(qa(pressure, "option").map((o) => o.textContent)).toEqual(["Off", "Opacity"]);
    pressure.value = "opacity";
    fire(pressure, "change");
    expect(writes.at(-1)).toEqual({ pressure: "opacity" });
    const smoothing = q(p.el, "select[aria-label=Smoothing]");
    smoothing.value = "high";
    fire(smoothing, "change");
    expect(writes.at(-1)).toEqual({ smoothing: "high" });
  });

  it("switching presets rebuilds the pressure choices and shows that preset's size", () => {
    const { host, st } = brushHost();
    const p = mountBrushPanel(host);
    st.preset = "marker";
    p.sync();
    expect(qa(p.el, "select[aria-label=Pressure] option").map((o) => o.textContent)).toEqual(["Off", "Opacity"]);
    expect(q(fieldOf(p.el, "Size"), "input.insp-num").value).toBe("18");
    st.preset = "pencil";
    p.sync();
    expect(qa(p.el, "select[aria-label=Pressure] option")).toHaveLength(4);
    expect(q(p.el, "select[aria-label=Pressure]").value).toBe("both");
  });

  it("sync() with an unchanged state writes no value", () => {
    const { host } = brushHost();
    const p = mountBrushPanel(host);
    const inputs = [...qa(p.el, "input"), ...qa(p.el, "select")];
    expect(inputs.length).toBe(6);
    let sets = 0;
    for (const i of inputs) {
      let v = i.value;
      Object.defineProperty(i, "value", {
        get: () => v,
        set: (x: string) => {
          sets++;
          v = x;
        },
      });
    }
    p.sync();
    p.sync();
    expect(sets).toBe(0);
    // …and a real change writes exactly the moved fields
    host.read().sizes.pen = 6;
    p.sync();
    expect(sets).toBe(2);
  });

  it("the Size range follows a size changed elsewhere even with focus, and is not pulled back under its own knob", () => {
    const { host, st } = brushHost({ sizes: { pen: 0.5, pencil: 3, marker: 18 } });
    const p = mountOnPage(mountBrushPanel(host));
    const size = fieldOf(p.el, "Size");
    const range = q(size, "input.slider");
    const box = q(size, "input.insp-num");
    range.focus();
    // a few steps up from the bottom still round to 0.5: the knob stays put
    range.value = "5";
    fire(range, "input");
    fire(range, "change");
    expect(st.sizes.pen).toBe(0.5);
    expect(range.value).toBe("5");
    // `]` or a preset switch while the range has focus moves it
    st.sizes = { ...st.sizes, pen: 12 };
    p.sync();
    expect(range.value).toBe(String(inkSizeToSlider(12)));
    expect(box.value).toBe("12");
    st.preset = "marker";
    p.sync();
    expect(range.value).toBe(String(inkSizeToSlider(18)));
    const op = q(fieldOf(p.el, "Opacity"), "input.slider");
    op.focus();
    st.preset = "pen";
    p.sync();
    expect(st.opacity.pen).toBe(1);
    expect(op.value).toBe("100");
  });

  it("a preset switch under a focused Pressure select still shows that preset's mode", () => {
    const { host, st } = brushHost({ preset: "marker" });
    const p = mountOnPage(mountBrushPanel(host));
    const pressure = q(p.el, "select[aria-label=Pressure]");
    pressure.focus();
    st.preset = "pencil";
    p.sync();
    expect(pressure.value).toBe("both");
  });

  it("repaints a sample only when that preset's look changes", () => {
    const ctx = vi.mocked(FakeElement.prototype.getContext);
    const { host, st } = brushHost();
    const p = mountBrushPanel(host);
    const canvases = qa(p.el, "canvas");
    const paints = (): number[] => canvases.map((c) => ctx.mock.contexts.filter((x) => x === c).length);
    expect(paints()).toEqual([1, 1, 1]);
    p.sync();
    st.preset = "marker";
    p.sync();
    expect(paints()).toEqual([1, 1, 1]);
    st.colors = { ...st.colors, pen: "#ff8800" };
    p.sync();
    expect(paints()).toEqual([2, 1, 1]);
    st.opacity = { ...st.opacity, marker: 0.6 };
    st.pressure = { ...st.pressure, pencil: "off" };
    p.sync();
    expect(paints()).toEqual([2, 2, 2]);
  });

  it("the host's rows sit between Opacity and More", () => {
    const slot = doc.createElement("div") as unknown as HTMLElement;
    const p = mountBrushPanel(brushHost({}, { slot }).host);
    const kids = (p.el as unknown as FakeElement).children;
    const at = (e: FakeElement): number => kids.indexOf(e);
    expect(at(slot as unknown as FakeElement)).toBe(at(fieldOf(p.el, "Opacity")) + 1);
    expect(at(q(p.el, ".ink-more-wrap"))).toBe(at(slot as unknown as FakeElement) + 1);
  });

  it("dispose takes every listener off, empties the samples and leaves the page", () => {
    const p = mountOnPage(mountBrushPanel(brushHost().host));
    const rows = qa(p.el, "[role=radio]");
    const canvases = qa(p.el, "canvas");
    expect(canvases).toHaveLength(3);
    expect(canvases.every((c) => c.getAttribute("aria-hidden") === "true" && c.style.width === "96px" && c.style.height === "24px")).toBe(true);
    const range = q(p.el, "input.slider");
    p.dispose();
    expect(rows.every((r) => r.listenerCount("click") === 0)).toBe(true);
    expect(range.listenerCount("input")).toBe(0);
    expect(canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    expect(doc.body.contains(p.el as unknown as FakeElement)).toBe(false);
  });
});

describe("the Eraser panel", () => {
  const host = (withMode: boolean, mode: InkEraseMode = "stroke") => {
    const st = { size: 16, mode };
    const writes: unknown[] = [];
    return {
      st,
      writes,
      h: {
        unit: "pt" as const,
        withMode,
        read: () => st,
        write: (p: { size: number } | { mode: InkEraseMode }) => {
          writes.push(p);
          Object.assign(st, p);
        },
        note: () => (st.mode === "pixel" ? "Part rubs out pen, pencil and marker lines. Other marks stay as they are." : null),
      },
    };
  };

  it("without the mode has only Size", () => {
    const p = mountEraserPanel(host(false).h);
    expect(qa(p.el, ".field").map((f) => f.children[0]!.textContent)).toEqual(["Size"]);
    expect(qa(p.el, "button")).toHaveLength(0);
  });

  it("with the mode, Part writes pixel, shows the note and presses itself", () => {
    const { h, writes } = host(true);
    const p = mountEraserPanel(h);
    const group = q(p.el, ".ink-seg");
    expect(group.getAttribute("aria-label")).toBe("Erase");
    const [whole, part] = qa(group, "button");
    expect([whole!.textContent, part!.textContent]).toEqual(["Whole", "Part"]);
    expect([whole!.title, part!.title]).toEqual([WHOLE_TITLE, PART_TITLE]);
    expect(whole!.getAttribute("aria-pressed")).toBe("true");
    const note = q(p.el, ".insp-note");
    expect(note.style.display).toBe("none");
    part!.click();
    expect(writes).toEqual([{ mode: "pixel" }]);
    expect(part!.getAttribute("aria-pressed")).toBe("true");
    expect(whole!.getAttribute("aria-pressed")).toBe("false");
    expect(note.style.display).toBe("");
    expect(note.textContent).toBe("Part rubs out pen, pencil and marker lines. Other marks stay as they are.");
    whole!.click();
    expect(writes.at(-1)).toEqual({ mode: "stroke" });
    expect(note.style.display).toBe("none");
  });
});

describe("the Shapes panel", () => {
  const host = (kind: ShapeKind) => {
    const st = { kind, size: 4, opacity: 1, dashed: false, rounded: false };
    const writes: unknown[] = [];
    return {
      st,
      writes,
      h: {
        unit: "px" as const,
        read: () => st,
        write: (p: object) => {
          writes.push(p);
          Object.assign(st, p);
        },
      },
    };
  };

  it("hides Rounded corners for a line and shows it for a rectangle", () => {
    const { h, st } = host("line");
    const p = mountShapePanel(h);
    const rounded = fieldOf(p.el, "Rounded corners");
    expect(rounded.style.display).toBe("none");
    expect(fieldOf(p.el, "Dashed line").style.display).toBe("");
    st.kind = "rect";
    p.sync();
    expect(rounded.style.display).toBe("");
    st.kind = "ellipse";
    p.sync();
    expect(rounded.style.display).toBe("none");
  });

  it("has Size, Opacity, then More with the two switches; a flip writes", () => {
    const { h, writes } = host("rect");
    const p = mountShapePanel(h);
    const labels = qa(p.el, ".field").map((f) => f.children[0]!.textContent);
    expect(labels).toEqual(["Size", "Opacity", "Dashed line", "Rounded corners"]);
    expect(q(p.el, ".ink-more__body").hidden).toBe(true);
    const dash = q(fieldOf(p.el, "Dashed line"), "input.switch");
    expect(dash.getAttribute("aria-label")).toBe("Dashed line");
    dash.checked = true;
    fire(dash, "change");
    const round = q(fieldOf(p.el, "Rounded corners"), "input.switch");
    round.checked = true;
    fire(round, "change");
    expect(writes).toEqual([{ dashed: true }, { rounded: true }]);
    const op = q(fieldOf(p.el, "Opacity"), "input.slider");
    op.value = "50";
    fire(op, "input");
    expect(writes.at(-1)).toEqual({ opacity: 0.5 });
  });
});
