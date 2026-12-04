import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { DEFAULT_SETTINGS } from "../../../core/types";
import { encodePoints } from "../../../image/strokes";
import { pageAnnots } from "../../model";
import type { PdfTextEditing, PdfToolId } from "../../types";
import { FakeElement, FakeEvent, makeKit, project, type Kit } from "./testkit.test-util";

// the font runtime as a plain <select> of the six (these tests are about the inspector)
vi.mock("../../../fonts", async () => (await import("./fonts-stand-in.test-util")).fontsStandIn());
vi.mock("../../../ui/toast", () => ({ toast: { error: () => {}, refuse: () => {}, info: () => {} } }));
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});
// the preset samples paint on a real canvas; the fake one has no 2D context
vi.mock("../../../image/ink/brush-sample", async (orig) => ({
  ...(await orig<typeof import("../../../image/ink/brush-sample")>()),
  paintBrushSample: () => {},
}));
// The colour picker, replaced by a recorder that keeps the real one's
// contract: its element is in the document while it is open and removed
// BEFORE its closing commit; Escape commits the value it opened on.
interface PickerOpts {
  value: string;
  label: string;
  onPreview(h: string): void;
  onCommit(h: string): void;
  onCancel?(): void;
  onClose?(): void;
}
interface Rec {
  opts: PickerOpts;
  open: boolean;
  preview(h: string): void;
  commit(h: string): void;
  done(): void;
  escape(): void;
}
const pk = vi.hoisted(() => ({ list: [] as Rec[] }));
vi.mock("../../../ui/color-picker", () => ({
  openColorPicker(opts: PickerOpts) {
    for (const r of pk.list) if (r.open) r.done();
    const el = document.createElement("div");
    el.className = "cp";
    document.body.appendChild(el);
    let cur = opts.value;
    const dismiss = (cancel: boolean): void => {
      if (!rec.open) return;
      rec.open = false;
      el.remove();
      if (cancel) opts.onCancel?.();
      opts.onCommit(cancel ? opts.value : cur);
      opts.onClose?.();
    };
    const rec: Rec = {
      opts,
      open: true,
      preview(h) {
        cur = h;
        opts.onPreview(h);
      },
      commit(h) {
        cur = h;
        opts.onCommit(h);
      },
      done: () => dismiss(false),
      escape: () => dismiss(true),
    };
    pk.list.push(rec);
    return { close: () => dismiss(false) };
  },
}));

// the window's close: what the panel asks to run before it decides anything
const closing = vi.hoisted(() => new Set<() => void>());
vi.mock("../../../core/app-close", async (orig) => ({
  ...(await orig<typeof import("../../../core/app-close")>()),
  registerBeforeClose: (task: () => void) => {
    const entry = (): void => task();
    closing.add(entry);
    return () => {
      closing.delete(entry);
    };
  },
}));
const runBeforeClose = (): void => {
  for (const t of [...closing]) t();
};

const { settingsStore } = await import("../../../core/session");
const { inspectorPart, inkPresets, withRecent, patchFor, HIGHLIGHT_NOTE, PART_ERASE_NOTE, CUT_NOTE, CUT_TIP } = await import("../inspector");

type Ink = Extract<PdfAnnot, { t: "ink" }>;
type Text = Extract<PdfAnnot, { t: "text" }>;
const pts = encodePoints(new Float32Array([0, 0, 1, 50, 50, 1]));
const ink: PdfAnnot = { id: "i", t: "ink", kind: "pen", c: "#000000", w: 4, o: 1, p: pts };
const text: PdfAnnot = { id: "t", t: "text", x: 10, y: 10, w: 60, h: 15, text: "hello world", font: "Arial", size: 12, c: "#000000", bold: false, italic: false, align: "left" };
const pencil: PdfAnnot = { id: "pc", t: "ink", kind: "pencil", c: "#000000", w: 2, o: 1, p: pts };
const rect: PdfAnnot = { id: "r", t: "rect", c: "#e5484d", w: 4, a: [300, 300], b: [400, 380] };
const line: PdfAnnot = { id: "l", t: "line", c: "#000000", w: 2, a: [10, 10], b: [90, 90] };
const white: PdfAnnot = { id: "w", t: "whiteout", x: 10, y: 10, w: 40, h: 40, c: "#ffffff" };
const picture: PdfAnnot = { id: "p", t: "image", x: 100, y: 100, w: 50, h: 50, media: "m1" };

let kit: Kit;
let part: { dispose(): void };
const host = (): FakeElement => kit.hosts.inspector as unknown as FakeElement;

async function mount(annots: PdfAnnot[] = [ink, text]): Promise<void> {
  kit = makeKit(project({ P1: annots }));
  part = inspectorPart(kit.ctx, kit.hosts);
  await kit.flush();
}
const marks = (): readonly PdfAnnot[] => pageAnnots(kit.session.project, "P1");
const markOf = (id: string): PdfAnnot => marks().find((a) => a.id === id)!;
const title = (): string => host().querySelector(".insp-header__name")?.textContent ?? "";
const byLabel = (tag: string, label: string): FakeElement => host().querySelectorAll(tag).find((e) => e.getAttribute("aria-label") === label)!;
/** the number box of a twin slider (the range comes first under the same name) */
const numBox = (label: string): FakeElement => host().querySelectorAll("input").find((e) => e.getAttribute("aria-label") === label && e.type === "number")!;
const fire = (el: FakeElement, type: string): void => {
  el.dispatchEvent(new FakeEvent(type, { detail: 1 }));
};
const type = (el: FakeElement, v: string): void => {
  el.value = v;
  fire(el, "input");
  fire(el, "change");
};
const select = async (...ids: string[]): Promise<void> => {
  kit.ctx.selection.set(ids.map((id) => ({ key: "P1", id })));
  await kit.flush();
};
const setTool = async (tool: PdfToolId): Promise<void> => {
  kit.ctx.tools.update((s) => ({ ...s, tool }));
  await kit.flush();
};
const fieldLabels = (root: FakeElement): string[] => root.querySelectorAll(".insp-field").map((f) => f.children[0]!.textContent);
const group = (label: string): FakeElement | undefined => host().querySelectorAll(".pdfmk-swatches").find((g) => g.getAttribute("aria-label") === label);
const swatchIn = (label: string, t: string): FakeElement => group(label)!.querySelectorAll("button").find((b) => b.title === t)!;
const colorBtn = (label: string): FakeElement => host().querySelectorAll(".colorbtn").find((b) => (b.getAttribute("aria-label") ?? "").startsWith(`${label}, `))!;
async function openPicker(b: FakeElement): Promise<Rec> {
  b.click();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  const r = pk.list[pk.list.length - 1];
  if (!r?.open) throw new Error("no picker");
  return r;
}
const moreBtn = (): FakeElement => host().querySelector(".ink-more")!;
const moreBody = (): FakeElement => host().querySelector(".ink-more__body")!;

beforeEach(() => {
  pk.list = [];
  closing.clear();
  settingsStore.set({ ...DEFAULT_SETTINGS, inkColors: [] });
});
afterEach(() => {
  part?.dispose();
  vi.unstubAllGlobals();
});

describe("pure rules", () => {
  it("presets: recents first, then the base shelf, twelve", () => {
    const p = inkPresets(["#123456", "#000000"]);
    expect(p[0]).toBe("#123456");
    expect(p[1]).toBe("#000000");
    expect(p).toHaveLength(12);
    expect(withRecent(["#000000"], "#000000")).toBeNull();
    expect(withRecent(["#000000"], "#ABCDEF")).toEqual(["#abcdef", "#000000"]);
  });
  it("a text box grows to keep its lines when its size grows", async () => {
    await mount();
    const patch = patchFor(text, { size: 24 }) as { h?: number };
    expect(patch.h).toBeGreaterThan(15);
  });
  it("a Size write is each mark's own width: a pencil stores less, a text box none", () => {
    expect(patchFor(pencil, { strokeSize: 6 })).toEqual({ w: 4 });
    expect(patchFor(ink, { strokeSize: 6 })).toEqual({ w: 6 });
    expect(patchFor(rect, { strokeSize: 6 })).toEqual({ w: 6 });
    expect(patchFor(white, { strokeSize: 6 })).toEqual({});
  });
});

describe("panels", () => {
  it("nothing selected: the active tool's style (tool state only, no history)", async () => {
    await mount();
    expect(title()).toBe("Select");
    await setTool("pen");
    expect(title()).toBe("Brush");
    const box = numBox("Size in points");
    expect(box.parentNode!.children.map((c) => c.textContent).at(-1)).toBe("pt");
    type(box, "12");
    expect(kit.ctx.tools.get().sizes.pen).toBe(12);
    swatchIn("Pen color", "#e5484d").click();
    expect(kit.ctx.tools.get().colors.pen).toBe("#e5484d");
    await kit.flush();
    expect(settingsStore.get().inkColors[0]).toBe("#e5484d");
    expect(kit.session.steps).toBe(0);
  });

  it("text tool: font and size", async () => {
    await mount();
    await setTool("text");
    const font = byLabel("select", "Font");
    font.value = "Georgia";
    fire(font, "change");
    expect(kit.ctx.tools.get().font).toBe("Georgia");
  });

  it("a selected mark: a Size drag is ONE history step, autosave held while dragging", async () => {
    await mount();
    await select("i");
    expect(title()).toBe("Pen");
    const range = byLabel("input", "Size in points");
    fire(range, "pointerdown");
    // the range is log-mapped: walk the knob up and read the size it gives
    for (const v of ["600", "650", "700"]) {
      range.value = v;
      fire(range, "input");
    }
    expect(kit.session.steps).toBe(0);
    const w = (markOf("i") as Ink).w;
    expect(w).toBeGreaterThan(4);
    expect(numBox("Size in points").value).toBe(String(w));
    fire(range, "pointerup");
    fire(range, "change");
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]!.pdf!.annots.P1![0]).toBe(ink);
    expect(kit.session.holds).toBe(1);
    expect(kit.session.released).toBe(1);
  });

  it("a colour swatch on selected marks is one step", async () => {
    await mount();
    await select("i", "t");
    expect(title()).toBe("2 marks");
    host().querySelectorAll(".pdfmk-swatch").find((b) => b.title === "#0090ff")!.click();
    expect(kit.session.steps).toBe(1);
    expect(marks().map((a) => ("c" in a ? a.c : null))).toEqual(["#0090ff", "#0090ff"]);
  });

  it("text style toggles and Delete are one step each", async () => {
    await mount();
    await select("t");
    host().querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "Bold")!.click();
    expect(kit.session.steps).toBe(1);
    expect((marks()[1] as Text).bold).toBe(true);
    host().querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "Align center")!.click();
    expect((marks()[1] as Text).align).toBe("center");
    host().querySelectorAll("button").find((b) => b.innerHTML === "Delete")!.click();
    expect(kit.session.steps).toBe(3);
    expect(marks().map((a) => a.id)).toEqual(["i"]);
    expect(kit.ctx.selection.get()).toEqual([]);
  });

  it("only pages selected: turn and delete them", async () => {
    await mount();
    kit.ctx.pageSelection.set([1]);
    await kit.flush();
    expect(title()).toBe("1 page selected");
    host().querySelectorAll("button").find((b) => b.getAttribute("aria-label") === "Rotate right")!.click();
    expect(kit.session.steps).toBe(1);
    expect(kit.session.project.pdf!.pages[1]!.rotate).toBe(90);
    host().querySelectorAll("button").find((b) => b.innerHTML === "Delete pages")!.click();
    expect(kit.session.project.pdf!.pages.map((p) => p.id)).toEqual(["P1"]);
  });

  it("Fill forms mode shows a note", async () => {
    await mount();
    kit.ctx.mode.set("forms");
    await kit.flush();
    // the Document section, whatever the tool (no fields here: disabled, says why)
    expect(title()).toBe("Fill forms");
    expect(host().querySelector(".insp-note")!.textContent).toBe("This PDF has no fillable fields.");
  });

  it("dispose removes the panel", async () => {
    await mount();
    part.dispose();
    expect(host().children).toHaveLength(0);
    kit.ctx.tools.update((s) => ({ ...s, tool: "pen" }));
    await kit.flush();
    expect(host().children).toHaveLength(0);
  });
});

describe("the Brush panel", () => {
  it("the presets, Size, Opacity, then Color, then More (closed) with Pressure and Smoothing", async () => {
    await mount();
    await setTool("pen");
    expect(title()).toBe("Brush");
    const panel = host().querySelector(".ink-panel--brush")!;
    expect(panel.querySelectorAll(".ink-preset").map((b) => b.getAttribute("data-preset"))).toEqual(["pen", "pencil", "marker"]);
    expect(panel.querySelector(".ink-preset--on")!.getAttribute("data-preset")).toBe("pen");
    // the fields in the order shown; More's own come last
    expect(fieldLabels(panel)).toEqual(["Size", "Opacity", "Color", "Pressure", "Smoothing"]);
    const kids = panel.children;
    expect(kids.indexOf(moreBtn().parentNode as FakeElement)).toBe(kids.length - 1);
    expect(moreBody().hidden).toBe(true);
    expect(moreBtn().getAttribute("aria-expanded")).toBe("false");
    expect(group("Pen color")).toBeDefined();
  });

  it("picking Marker keeps the same panel; the Color row, Size and Opacity then act on the Marker", async () => {
    await mount();
    await setTool("pen");
    const body = moreBody();
    host().querySelectorAll(".ink-preset").find((b) => b.getAttribute("data-preset") === "marker")!.click();
    await kit.flush();
    expect(kit.ctx.tools.get()).toMatchObject({ tool: "marker", brush: "marker" });
    // no rebuild: the More body is the very node it was
    expect(moreBody()).toBe(body);
    expect(title()).toBe("Brush");
    expect(group("Marker color")).toBeDefined();
    expect(group("Pen color")).toBeUndefined();
    expect(colorBtn("Marker color").getAttribute("aria-label")).toBe("Marker color, #ffd400");
    swatchIn("Marker color", "#30a46c").click();
    expect(kit.ctx.tools.get().colors).toMatchObject({ marker: "#30a46c", pen: "#000000" });
    type(numBox("Size in points"), "30");
    type(numBox("Opacity"), "60");
    expect(kit.ctx.tools.get().sizes).toMatchObject({ marker: 30, pen: 4 });
    expect(kit.ctx.tools.get().opacity).toMatchObject({ marker: 0.6, pen: 1 });
    // the marker is one constant-width tip: its pressure is Off or Opacity
    const pressure = byLabel("select", "Pressure");
    expect(pressure.children.map((o) => o.value)).toEqual(["off", "opacity"]);
    pressure.value = "opacity";
    fire(pressure, "change");
    const smoothing = byLabel("select", "Smoothing");
    smoothing.value = "high";
    fire(smoothing, "change");
    expect(kit.ctx.tools.get()).toMatchObject({ pressure: { marker: "opacity", pen: "size" }, smoothing: "high" });
    expect(kit.session.steps).toBe(0);
  });

  it("an open colour picker closes on a preset switch, its colour kept on the preset it was opened on", async () => {
    await mount();
    await setTool("pen");
    const r = await openPicker(colorBtn("Pen color"));
    expect(r.opts.label).toBe("Pen color");
    r.preview("#123456");
    kit.ctx.tools.update((s) => ({ ...s, tool: "marker", brush: "marker" }));
    await kit.flush();
    expect(r.open).toBe(false);
    expect(kit.ctx.tools.get().colors).toMatchObject({ pen: "#123456", marker: "#ffd400" });
    expect(group("Marker color")).toBeDefined();
  });

  it("the colour button takes the preset's name even when both presets wear the same colour", async () => {
    await mount();
    kit.ctx.tools.update((s) => ({ ...s, colors: { ...s.colors, pencil: s.colors.pen } }));
    await setTool("pen");
    expect(colorBtn("Pen color").getAttribute("aria-label")).toBe("Pen color, #000000");
    kit.ctx.tools.update((s) => ({ ...s, tool: "pencil", brush: "pencil" }));
    await kit.flush();
    expect(group("Pencil color")).toBeDefined();
    expect(colorBtn("Pencil color").getAttribute("aria-label")).toBe("Pencil color, #000000");
  });

  it("a shortcut's preset shows in the open panel at once", async () => {
    await mount();
    await setTool("pen");
    kit.ctx.tools.update((s) => ({ ...s, tool: "pencil", brush: "pencil" }));
    await kit.flush();
    expect(host().querySelector(".ink-preset--on")!.getAttribute("data-preset")).toBe("pencil");
    expect(numBox("Size in points").value).toBe("2");
    expect(group("Pencil color")).toBeDefined();
  });
});

describe("the Eraser, Shapes and Highlight text panels", () => {
  it("Eraser: Size in points, Whole / Part, and Part's note", async () => {
    await mount();
    await setTool("eraser");
    expect(title()).toBe("Eraser");
    const note = host().querySelector(".ink-panel--eraser .insp-note")!;
    expect(note.style.display).toBe("none");
    host().querySelectorAll("button").find((b) => b.textContent === "Part")!.click();
    await kit.flush();
    expect(kit.ctx.tools.get().eraserMode).toBe("pixel");
    expect(note.textContent).toBe(PART_ERASE_NOTE);
    expect(note.style.display).toBe("");
    type(numBox("Size in points"), "24");
    expect(kit.ctx.tools.get().sizes.eraser).toBe(24);
  });

  it("Shapes: the shape, Size, Opacity, Line color, a Fill only for rectangles and ellipses, More", async () => {
    await mount();
    kit.ctx.tools.update((s) => ({ ...s, tool: "shape", shape: "line" }));
    await kit.flush();
    expect(title()).toBe("Shapes");
    expect(fieldLabels(host())).toEqual(["Shape", "Size", "Opacity", "Color", "Fill", "Dashed line", "Rounded corners"]);
    expect(group("Line color")).toBeDefined();
    const fillRow = group("Fill color")!.parentNode as FakeElement;
    expect(fillRow.style.display).toBe("none");
    const shape = byLabel("select", "Shape");
    shape.value = "rect";
    fire(shape, "change");
    await kit.flush();
    expect(fillRow.style.display).toBe("");
    swatchIn("Fill color", "#ffd400").click();
    expect(kit.ctx.tools.get().shapeFill).toBe("#ffd400");
    swatchIn("Fill color", "None").click();
    expect(kit.ctx.tools.get().shapeFill).toBeNull();
    type(numBox("Opacity"), "50");
    expect(kit.ctx.tools.get().opacity.shape).toBe(0.5);
    const dashed = byLabel("input", "Dashed line");
    dashed.checked = true;
    fire(dashed, "change");
    expect(kit.ctx.tools.get().shapeDashed).toBe(true);
    expect(kit.session.steps).toBe(0);
  });

  it("Highlight text: its header and the note that sends freehand marking to the Brush's Marker", async () => {
    await mount();
    await setTool("highlight");
    expect(title()).toBe("Highlight text");
    expect(host().querySelectorAll(".insp-note").map((n) => n.textContent)).toContain(HIGHLIGHT_NOTE);
    expect(group("Highlight color")).toBeDefined();
  });

  it("Text: an Opacity for the next box, tool state only", async () => {
    await mount();
    await setTool("text");
    type(numBox("Opacity"), "70");
    expect(kit.ctx.tools.get().opacity.text).toBe(0.7);
    expect(kit.session.steps).toBe(0);
  });

  it("the Text and Shapes Opacity stop at 1 %, as the Brush's: a next mark is never invisible", async () => {
    await mount();
    await setTool("text");
    expect((byLabel("input", "Opacity") as unknown as { min: string }).min).toBe("1");
    type(numBox("Opacity"), "0");
    expect(kit.ctx.tools.get().opacity.text).toBe(0.01);
    await setTool("shape");
    type(numBox("Opacity"), "0");
    expect(kit.ctx.tools.get().opacity.shape).toBe(0.01);
  });
});

describe("selected marks: Size, Fill, More, the header", () => {
  it("a single ink mark's header is its preset", async () => {
    await mount([ink, pencil]);
    await select("i");
    expect(title()).toBe("Pen");
    await select("pc");
    expect(title()).toBe("Pencil");
  });

  it("a pencil mark shows its widest line; Size 6 on a pencil and a rect is one step: w 4 and w 6", async () => {
    await mount([pencil, rect]);
    await select("pc", "r");
    const box = numBox("Size in points");
    expect(box.value).toBe("3");
    expect(host().querySelectorAll("input").some((e) => e.getAttribute("aria-label") === "Width in points")).toBe(false);
    type(box, "6");
    expect((markOf("pc") as Ink).w).toBe(4);
    expect((markOf("r") as { w: number }).w).toBe(6);
    expect(kit.session.steps).toBe(1);
  });

  it("a rect: Fill (None takes it off), Dashed line and Rounded corners, one step each", async () => {
    await mount([rect]);
    await select("r");
    expect(group("Fill color")).toBeDefined();
    swatchIn("Fill color", "#ffd400").click();
    expect(markOf("r")).toMatchObject({ f: "#ffd400" });
    expect(kit.session.steps).toBe(1);
    await kit.flush();
    expect(swatchIn("Fill color", "None").getAttribute("aria-pressed")).toBe("false");
    swatchIn("Fill color", "None").click();
    expect("f" in markOf("r")).toBe(false);
    expect(kit.session.steps).toBe(2);
    moreBtn().click();
    expect(moreBody().hidden).toBe(false);
    const dashed = byLabel("input", "Dashed line");
    dashed.checked = true;
    fire(dashed, "change");
    expect(markOf("r")).toMatchObject({ d: true });
    const round = byLabel("input", "Rounded corners");
    round.checked = true;
    fire(round, "change");
    expect(markOf("r")).toMatchObject({ r: 0.15 });
    expect(kit.session.steps).toBe(4);
    round.checked = false;
    fire(round, "change");
    expect("r" in markOf("r")).toBe(false);
    // the first step undoes to the mark without any look field
    expect(kit.session.history[0]!.pdf!.annots.P1![0]).toBe(rect);
  });

  it("a selected ink or shape mark: Size, Opacity, Color (and Fill), as the Brush and Shapes panels; a text box keeps Color first", async () => {
    await mount([ink, rect, text]);
    await select("i");
    expect(fieldLabels(host())).toEqual(["Size", "Opacity", "Color"]);
    await select("r");
    // the Shapes panel's order without its Shape choice
    expect(fieldLabels(host())).toEqual(["Size", "Opacity", "Color", "Fill", "Dashed line", "Rounded corners"]);
    await select("t");
    const style = host().querySelectorAll(".insp-section").find((x) => x.children[0]!.textContent === "Style")!;
    expect(fieldLabels(style)).toEqual(["Color", "Opacity"]);
  });

  it("a line: no Fill and no Rounded corners, but Dashed line", async () => {
    await mount([line]);
    await select("l");
    expect(group("Fill color")).toBeUndefined();
    expect(byLabel("input", "Rounded corners")).toBeUndefined();
    expect(byLabel("input", "Dashed line")).toBeDefined();
  });
});

describe("opacity on every mark", () => {
  it("a text box: an Opacity range; 40 is one step, undo gives the mark without `o`; 100 takes it off", async () => {
    await mount([text]);
    await select("t");
    const range = byLabel("input", "Opacity");
    expect(range).toBeDefined();
    range.value = "40";
    fire(range, "input");
    fire(range, "change");
    expect((markOf("t") as { o?: number }).o).toBe(0.4);
    expect(kit.session.steps).toBe(1);
    const before = kit.session.history[0]!.pdf!.annots.P1![0]!;
    expect(before).toBe(text);
    expect("o" in before).toBe(false);
    range.value = "100";
    fire(range, "input");
    fire(range, "change");
    expect("o" in markOf("t")).toBe(false);
  });

  it("a selected mark's Opacity stops at 1 %: dragged fully left, the box keeps 0.01", async () => {
    await mount([text]);
    await select("t");
    const range = byLabel("input", "Opacity");
    expect((range as unknown as { min: string }).min).toBe("1");
    range.value = "0";
    fire(range, "input");
    fire(range, "change");
    expect((markOf("t") as { o?: number }).o).toBe(0.01);
  });

  it("whiteout alone shows no Opacity; ink + text at 30 both get 0.3", async () => {
    await mount([ink, text, white]);
    await select("w");
    expect(byLabel("input", "Opacity")).toBeUndefined();
    await select("i", "t");
    const range = byLabel("input", "Opacity");
    range.value = "30";
    fire(range, "input");
    fire(range, "change");
    expect((markOf("i") as Ink).o).toBe(0.3);
    expect((markOf("t") as { o?: number }).o).toBe(0.3);
    expect(kit.session.steps).toBe(1);
  });

  it("a picture alone has a Style section with Opacity", async () => {
    await mount([picture]);
    await select("p");
    expect(host().querySelectorAll(".insp-section__title").map((t) => t.textContent)).toContain("Style");
    expect(byLabel("input", "Opacity")).toBeDefined();
  });

  it("a new box being typed: Opacity 50 is its draft's and the Text tool's; 100 leaves the draft without `o`", async () => {
    await mount([]);
    const draft = { ...(text as Text) };
    const e: PdfTextEditing = {
      key: "P1",
      id: "t",
      draft,
      commit: () => {},
      discard: () => {},
      refocus: () => {},
      range: null,
      applyRange: () => {},
      clearFields: () => {},
      styleOf: () => ({ font: "Arial", size: 12, c: "#000000", bold: false, italic: false }),
    };
    kit.ctx.textEdit.set(e);
    await kit.flush();
    const range = byLabel("input", "Opacity");
    range.value = "50";
    fire(range, "input");
    fire(range, "change");
    expect(kit.ctx.textEdit.get()!.draft!.o).toBe(0.5);
    expect(kit.ctx.tools.get().opacity.text).toBe(0.5);
    range.value = "100";
    fire(range, "input");
    fire(range, "change");
    expect("o" in kit.ctx.textEdit.get()!.draft!).toBe(false);
    expect(kit.session.steps).toBe(0);
  });
});

describe("colour pickers on a row at None, and on a selected part", () => {
  it("a text box Fill at None: previews then Escape go back to None with no step", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.preview("#ff0000");
    r.preview("#00ff00");
    expect((markOf("t") as Text).bg).toBe("#00ff00");
    r.escape();
    await kit.flush();
    expect(markOf("t")).toBe(text);
    expect(kit.session.steps).toBe(0);
    expect(colorBtn("Text box fill").querySelector(".colorbtn__hex")!.textContent).toBe("None");
  });

  it("Done after a preview keeps that colour, one step", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.preview("#00ff00");
    r.done();
    await kit.flush();
    expect((markOf("t") as Text).bg).toBe("#00ff00");
    expect(kit.session.steps).toBe(1);
  });

  it("a pick that landed, then Escape: back to None (the value it opened on)", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.commit("#00ff00");
    expect(kit.session.steps).toBe(1);
    r.escape();
    await kit.flush();
    expect("bg" in markOf("t")).toBe(false);
  });

  it("a text box Fill at None: previews that end on the fallback white, then Escape: None again, no step", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.preview("#ff0000");
    r.preview("#ffffff");
    expect((markOf("t") as Text).bg).toBe("#ffffff");
    r.escape();
    await kit.flush();
    expect(markOf("t")).toBe(text);
    expect(kit.session.steps).toBe(0);
    expect(colorBtn("Text box fill").querySelector(".colorbtn__hex")!.textContent).toBe("None");
  });

  it("a pick of the fallback white that landed, then Escape: back to None", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.commit("#ffffff");
    expect((markOf("t") as Text).bg).toBe("#ffffff");
    r.escape();
    await kit.flush();
    expect("bg" in markOf("t")).toBe(false);
  });

  it("Done on the fallback white after previews keeps white, one step", async () => {
    await mount([text]);
    await select("t");
    const r = await openPicker(colorBtn("Text box fill"));
    r.preview("#ff0000");
    r.preview("#ffffff");
    r.done();
    await kit.flush();
    expect((markOf("t") as Text).bg).toBe("#ffffff");
    expect(kit.session.steps).toBe(1);
  });

  it("the window's close drops a Fill preview: the colour it had, the picker shut, no step, nothing left registered", async () => {
    const filled: PdfAnnot = { ...(rect as object), f: "#112233" } as PdfAnnot;
    await mount([filled]);
    await select("r");
    expect(closing.size).toBe(0);
    const r = await openPicker(colorBtn("Fill color"));
    expect(closing.size).toBe(1);
    r.preview("#ff0000");
    expect((markOf("r") as { f?: string }).f).toBe("#ff0000");
    runBeforeClose();
    expect(r.open).toBe(false);
    expect((markOf("r") as { f?: string }).f).toBe("#112233");
    expect(kit.session.steps).toBe(0);
    expect(closing.size).toBe(0);
  });

  it("the window's close drops a Fill preview opened on None: no fill again; a colour picked first is kept", async () => {
    await mount([rect]);
    await select("r");
    let r = await openPicker(colorBtn("Fill color"));
    r.preview("#ff0000");
    runBeforeClose();
    expect(r.open).toBe(false);
    expect(markOf("r")).toBe(rect);
    expect(kit.session.steps).toBe(0);
    r = await openPicker(colorBtn("Fill color"));
    r.commit("#00ff00");
    r.preview("#0000ff");
    runBeforeClose();
    expect((markOf("r") as { f?: string }).f).toBe("#00ff00");
    expect(kit.session.steps).toBe(1);
    expect(closing.size).toBe(0);
  });

  it("a Mark color preview is dropped by the window's close too; a disposed panel leaves no close task", async () => {
    await mount([ink]);
    await select("i");
    const r = await openPicker(colorBtn("Mark color"));
    r.preview("#ff0000");
    expect((markOf("i") as Ink).c).toBe("#ff0000");
    runBeforeClose();
    expect((markOf("i") as Ink).c).toBe("#000000");
    expect(kit.session.steps).toBe(0);
    await openPicker(colorBtn("Mark color"));
    expect(closing.size).toBe(1);
    part.dispose();
    expect(closing.size).toBe(0);
  });

  it("a shape's Fill and the Text tool's Fill at None: Escape after previews is None again", async () => {
    await mount([rect]);
    await select("r");
    let r = await openPicker(colorBtn("Fill color"));
    r.preview("#123456");
    expect((markOf("r") as { f?: string }).f).toBe("#123456");
    r.escape();
    await kit.flush();
    expect(markOf("r")).toBe(rect);
    expect(kit.session.steps).toBe(0);
    kit.ctx.selection.set([]);
    await setTool("text");
    r = await openPicker(colorBtn("Text box border"));
    r.preview("#123456");
    expect(kit.ctx.tools.get().textBorder).toBe("#123456");
    r.escape();
    expect(kit.ctx.tools.get().textBorder).toBeNull();
  });

  it("a picker opened on a selected part: the box closing under it never recolours the whole mark", async () => {
    await mount([text]);
    await select("t");
    const calls: unknown[] = [];
    const e: PdfTextEditing = {
      key: "P1",
      id: "t",
      draft: null,
      commit: () => {},
      discard: () => {},
      refocus: () => {},
      range: { s: 0, e: 5 },
      applyRange: (p) => {
        calls.push(p);
      },
      clearFields: () => {},
      styleOf: () => ({ font: "Arial", size: 12, c: "#000000", bold: false, italic: false }),
    };
    kit.ctx.textEdit.set(e);
    await kit.flush();
    const r = await openPicker(colorBtn("Mark color"));
    r.preview("#ff0000");
    expect(calls).toEqual([{ c: "#ff0000" }]);
    // the box closes while the picker is still up; its closing commit follows
    kit.ctx.textEdit.set(null);
    await kit.flush();
    r.done();
    await kit.flush();
    expect(markOf("t")).toBe(text);
    expect(kit.session.steps).toBe(0);
    expect(kit.ctx.tools.get().colors.text).toBe("#000000");
  });
});

describe("cut-outs (0.9.6)", () => {
  const cut: PdfAnnot = { id: "c", t: "cutout", x: 100, y: 400, w: 200, h: 50, src: "src", page: 0, cut: [50, 40, 200, 50] };
  const copy: PdfAnnot = { id: "c2", t: "cutout", x: 110, y: 410, w: 200, h: 50, src: "src", page: 0, cut: [50, 40, 200, 50] };
  const spot: PdfAnnot = { id: "f", t: "cutfill", x: 50, y: 40, w: 200, h: 50, of: "c", c: "#f0f0f0" };
  const fillOf = (): Extract<PdfAnnot, { t: "cutfill" }> => markOf("f") as Extract<PdfAnnot, { t: "cutfill" }>;
  const fillRow = (): FakeElement | undefined => host().querySelectorAll(".insp-field").find((f) => f.children[0]!.textContent === "Fill behind");

  it("a selected piece: the header, Fill behind with None first, no Color row, the export note", async () => {
    await mount([spot, cut]);
    await select("c");
    expect(title()).toBe("Cut-out");
    const labels = fieldLabels(host());
    expect(labels).toContain("Fill behind");
    expect(labels).not.toContain("Color");
    expect(labels).not.toContain("Opacity");
    const buttons = group("Fill behind")!.querySelectorAll("button");
    expect(buttons[0]!.title).toBe("None");
    expect(buttons[0]!.getAttribute("aria-pressed")).toBe("false");
    expect(swatchIn("Fill behind", "#000000")).toBeDefined();
    expect(host().querySelectorAll(".insp-note").map((n) => n.textContent)).toContain(CUT_NOTE);
    expect(fillRow()!.style.display).toBe("");
  });

  it("None is one step that takes the colour off; a swatch is one step that sets it", async () => {
    await mount([spot, cut]);
    await select("c");
    swatchIn("Fill behind", "None").click();
    await kit.flush();
    expect(kit.session.steps).toBe(1);
    expect("c" in fillOf()).toBe(false);
    expect(swatchIn("Fill behind", "None").getAttribute("aria-pressed")).toBe("true");
    swatchIn("Fill behind", "#000000").click();
    await kit.flush();
    expect(kit.session.steps).toBe(2);
    expect(fillOf().c).toBe("#000000");
    // the piece itself is untouched
    expect(markOf("c")).toBe(cut);
  });

  it("selecting a pasted copy hides the row in place (the panel is not rebuilt)", async () => {
    await mount([spot, cut, copy]);
    await select("c");
    const row = fillRow()!;
    await select("c2");
    expect(fillRow()).toBe(row);
    expect(row.style.display).toBe("none");
    expect(title()).toBe("Cut-out");
    await select("c");
    expect(row.style.display).toBe("");
  });

  /** the chooser is loaded the first time the Cut out panel is built */
  const loaded = async (): Promise<void> => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
    await kit.flush();
  };
  const shapeRows = (): FakeElement[] => host().querySelectorAll(".ink-preset");
  const RECT_HOW = "Drag a box. Hold Shift for a square.";

  it("the Cut out tool panel shows the shape chooser, its how-to, the tip and the export note", async () => {
    await mount([]);
    await setTool("cutout");
    await loaded();
    expect(title()).toBe("Cut out");
    expect(host().querySelectorAll(".insp-section__title").map((n) => n.textContent)).toEqual(["Style"]);
    expect(fieldLabels(host())).toEqual(["Shape"]);
    expect(shapeRows().map((b) => b.getAttribute("aria-label"))).toEqual(["Rectangle", "Ellipse", "Lasso", "Polygon"]);
    expect(shapeRows().map((b) => b.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    expect(host().querySelectorAll(".insp-note").map((n) => n.textContent)).toEqual([RECT_HOW, CUT_TIP, CUT_NOTE]);
    expect(CUT_TIP).toBe("Then move the piece, resize or squish it, or copy it to another page.");
  });

  it("a shape picked in the panel is the tool's and is written to Settings.cutShape", async () => {
    await mount([]);
    await setTool("cutout");
    await loaded();
    const lasso = shapeRows().find((b) => b.getAttribute("aria-label") === "Lasso")!;
    lasso.click();
    await kit.flush();
    expect(kit.ctx.tools.get().cutShape).toBe("lasso");
    expect(settingsStore.get().cutShape).toBe("lasso");
    expect(shapeRows().map((b) => b.getAttribute("aria-checked"))).toEqual(["false", "false", "true", "false"]);
    expect(host().querySelectorAll(".insp-note")[0]!.textContent).toBe("Draw around what you want. It closes when you let go.");
    kit.ctx.tools.update((st) => ({ ...st, cutShape: "polygon" }));
    await kit.flush();
    // a shape changed elsewhere (the image editor shares it) shows here
    expect(shapeRows().map((b) => b.getAttribute("aria-checked"))).toEqual(["false", "false", "false", "true"]);
  });

  it("a second build of the Cut out panel is synchronous", async () => {
    await mount([]);
    await setTool("cutout");
    await loaded();
    await setTool("select");
    expect(shapeRows()).toHaveLength(0);
    kit.ctx.tools.update((s) => ({ ...s, tool: "cutout" }));
    await kit.flush();
    expect(shapeRows()).toHaveLength(4);
    expect(host().querySelectorAll(".insp-note").map((n) => n.textContent)).toEqual([RECT_HOW, CUT_TIP, CUT_NOTE]);
  });

  it("the export note names the command the way the pages menu and the export dialog do (Export pages as images)", () => {
    expect(CUT_NOTE).toBe(
      "An exported PDF still holds the whole page a cut-out came from, hidden, and what is under its fill. To share only what shows, export the pages as images.",
    );
    expect(CUT_NOTE).not.toMatch(/pictures/);
  });
});
