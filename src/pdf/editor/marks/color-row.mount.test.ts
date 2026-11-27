// The PDF inspector's colour rows (0.9.6): the swatches end with the shared
// colour button (src/ui/color-button.ts) showing the colour's hex, in place
// of the face-only "More colors" button. The picker module is replaced by a
// recorder that keeps the real one's contract: its element is in the
// document while it is open and removed BEFORE its closing commit.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { DEFAULT_SETTINGS } from "../../../core/types";
import { pageAnnots } from "../../model";
import type { PdfTextEditing } from "../../types";
import { FakeElement, makeKit, project, type Kit } from "./testkit.test-util";

interface PickerOpts {
  value: string;
  label: string;
  onPreview(h: string): void;
  onCommit(h: string): void;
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
vi.mock("../../../fonts", async () => (await import("./fonts-stand-in.test-util")).fontsStandIn());
vi.mock("../../../ui/toast", () => ({ toast: { error: () => {}, refuse: () => {}, info: () => {} } }));
// the Brush panel's preset samples paint on a real canvas; the fake one has no setTransform
vi.mock("../../../image/ink/brush-sample", async (orig) => ({
  ...(await orig<typeof import("../../../image/ink/brush-sample")>()),
  paintBrushSample: () => {},
}));
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const session = await import("../../../core/session");
const { settingsStore } = session;
const updateSettings = session.updateSettings as unknown as ReturnType<typeof vi.fn>;
const inspector = await import("../inspector");
const colorButton = await import("../../../ui/color-button");

type Text = Extract<PdfAnnot, { t: "text" }>;
const text: Text = { id: "t", t: "text", x: 10, y: 10, w: 200, h: 15, text: "hello world", font: "Arial", size: 12, c: "#e5484d", bold: false, italic: false, align: "left" };

let kit: Kit;
let part: { dispose(): void };
let refocus: number;
const host = (): FakeElement => kit.hosts.inspector as unknown as FakeElement;
const mark = (): Text => pageAnnots(kit.session.project, "P1").find((a) => a.id === "t") as Text;

async function mount(annots: PdfAnnot[] = [text]): Promise<void> {
  kit = makeKit(project({ P1: annots }));
  part = inspectorPart();
  await kit.flush();
}
const inspectorPart = (): { dispose(): void } => inspector.inspectorPart(kit.ctx, kit.hosts);
async function select(): Promise<void> {
  kit.ctx.selection.set([{ key: "P1", id: "t" }]);
  await kit.flush();
}
/** the colour button of the row named `label` */
const colorBtn = (label: string): FakeElement => {
  const hit = host()
    .querySelectorAll(".colorbtn")
    .find((b) => (b.getAttribute("aria-label") ?? "").startsWith(`${label}, `));
  if (!hit) throw new Error(`no colour button for ${label}`);
  return hit;
};
const caption = (b: FakeElement): string => b.querySelector(".colorbtn__hex")!.textContent;
async function openPicker(b: FakeElement): Promise<Rec> {
  b.click();
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  const r = pk.list[pk.list.length - 1];
  if (!r?.open) throw new Error("no picker");
  return r;
}
const pickerUp = (): boolean => kit.doc.querySelector(".cp") !== null;

beforeEach(() => {
  pk.list = [];
  refocus = 0;
  updateSettings.mockClear();
  settingsStore.set({ ...DEFAULT_SETTINGS, inkColors: [] });
});
afterEach(() => {
  part?.dispose();
  vi.unstubAllGlobals();
});

describe("the colour row's button", () => {
  it("a selected mark's Color row ends with the button showing the mark's hex; no More colors", async () => {
    await mount();
    await select();
    const b = colorBtn("Mark color");
    const row = b.parentNode as FakeElement;
    expect(row.className).toBe("pdfmk-swatches");
    expect(row.children[row.children.length - 1]).toBe(b);
    expect(caption(b)).toBe("#e5484d");
    expect(b.title).toBe(colorButton.COLOR_BUTTON_TITLE);
    expect(host().querySelectorAll("button").some((x) => x.title === "More colors" || x.getAttribute("aria-label") === "More colors")).toBe(false);
    expect(host().querySelector(".pdfmk-swatch-more")).toBeNull();
  });

  it("a preview writes the mark live with no step, the commit is one step, the close adds none", async () => {
    await mount();
    await select();
    const r = await openPicker(colorBtn("Mark color"));
    expect(r.opts.value).toBe("#e5484d");
    expect(r.opts.label).toBe("Mark color");
    r.preview("#0000ff");
    expect(mark().c).toBe("#0000ff");
    expect(kit.session.steps).toBe(0);
    r.commit("#0000ff");
    expect(kit.session.steps).toBe(1);
    expect(kit.session.history[0]!.pdf!.annots.P1![0]).toBe(text);
    r.done();
    await kit.flush();
    expect(kit.session.steps).toBe(1);
    expect(mark().c).toBe("#0000ff");
    expect(caption(colorBtn("Mark color"))).toBe("#0000ff");
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(settingsStore.get().inkColors[0]).toBe("#0000ff");
  });

  it("Escape after a preview puts the opened colour back and lands no step", async () => {
    await mount();
    await select();
    const r = await openPicker(colorBtn("Mark color"));
    r.preview("#00ff00");
    r.escape();
    await kit.flush();
    expect(mark().c).toBe("#e5484d");
    expect(kit.session.steps).toBe(0);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("a text box Fill at None says None", async () => {
    await mount();
    await select();
    const fill = colorBtn("Text box fill");
    expect(caption(fill)).toBe("None");
    expect(fill.querySelector(".colorbtn__face")!.className).toBe("colorbtn__face colorbtn__face--none");
    // a swatch moves the button off None, with the caption following
    host().querySelectorAll(".pdfmk-swatch").filter((s) => s.title === "#ffd400")[1]!.click();
    await kit.flush();
    expect(mark().bg).toBe("#ffd400");
    expect(caption(colorBtn("Text box fill"))).toBe("#ffd400");
  });

  it("a picker opened on a None fill and closed untouched leaves it None, with no step", async () => {
    await mount();
    await select();
    let r = await openPicker(colorBtn("Text box fill"));
    expect(r.opts.value).toBe("#ffffff");
    r.escape();
    await kit.flush();
    expect(mark().bg ?? null).toBeNull();
    expect(kit.session.steps).toBe(0);
    expect(caption(colorBtn("Text box fill"))).toBe("None");
    r = await openPicker(colorBtn("Text box fill"));
    r.done();
    await kit.flush();
    expect(mark().bg ?? null).toBeNull();
    expect(kit.session.steps).toBe(0);
    // a real pick from None still lands
    r = await openPicker(colorBtn("Text box fill"));
    r.commit("#ffffff");
    r.done();
    await kit.flush();
    expect(mark().bg).toBe("#ffffff");
    expect(kit.session.steps).toBe(1);
  });

  it("a tool's colour: picks write the tool state only and push the recent once, on close", async () => {
    await mount();
    kit.ctx.tools.update((s) => ({ ...s, tool: "pen" }));
    await kit.flush();
    const b = colorBtn("Pen color");
    expect(caption(b)).toBe("#000000");
    const r = await openPicker(b);
    r.preview("#123456");
    expect(kit.ctx.tools.get().colors.pen).toBe("#123456");
    r.commit("#123456");
    r.preview("#654321");
    r.commit("#654321");
    expect(updateSettings).not.toHaveBeenCalled();
    r.done();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(settingsStore.get().inkColors).toEqual(["#654321"]);
    expect(kit.ctx.tools.get().colors.pen).toBe("#654321");
    expect(kit.session.steps).toBe(0);
  });

  it("with a text box open for typing, the caret goes back to it only once the picker is gone", async () => {
    await mount();
    await select();
    const e: PdfTextEditing = {
      key: "P1",
      id: "t",
      draft: null,
      commit: () => {},
      discard: () => {},
      refocus: () => {
        refocus++;
      },
      range: null,
      applyRange: () => {},
      clearFields: () => {},
      styleOf: () => ({ font: "Arial", size: 12, c: mark().c, bold: false, italic: false }),
    };
    kit.ctx.textEdit.set(e);
    await kit.flush();
    const r = await openPicker(colorBtn("Mark color"));
    expect(pickerUp()).toBe(true);
    r.preview("#0000ff");
    r.commit("#0000ff");
    // the picker's hex field still has the keyboard: a second code typed
    // there must not land in the box
    expect(refocus).toBe(0);
    expect(mark().c).toBe("#0000ff");
    r.done();
    expect(pickerUp()).toBe(false);
    expect(refocus).toBeGreaterThanOrEqual(1);
  });

  it("the PDF inspector's shelf is the shared one", () => {
    expect(inspector.inkPresets).toBe(colorButton.inkPresets);
    expect(inspector.withRecent).toBe(colorButton.withRecent);
    expect(inspector.BASE_INK_COLORS).toBe(colorButton.BASE_INK_COLORS);
  });
});
