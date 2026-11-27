// The Add text / Add solid dialogs' colour (0.9.6): the shared colour button
// opening the shared picker over the dialog. The picker module is replaced by
// a recorder that keeps the real picker's contract (every close commits once,
// Escape commits the value it opened on, then onClose); the dialog itself runs
// over the small fake DOM of fonts-fake.test-util.ts. What is pinned: the
// dialog leaves Escape and a backdrop press to an open picker, the preview
// follows the picker live, the confirm stores the picked colour, and the
// picker goes with the dialog on every close path.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "../../core/project";
import { DEFAULT_SETTINGS } from "../../core/types";
import { fakeDocument, flush, fontsState, type FakeEl } from "./fonts-fake.test-util";

interface PickerOpts {
  anchor: unknown;
  value: string;
  defaultValue: string;
  label: string;
  presets?: readonly string[];
  onPreview(h: string): void;
  onCommit(h: string): void;
  onClose?(): void;
}
interface Rec {
  opts: PickerOpts;
  open: boolean;
  preview(h: string): void;
  commit(h: string): void;
  escape(): void;
  done(): void;
}
const pk = vi.hoisted(() => ({ list: [] as Rec[] }));
vi.mock("../../ui/color-picker", () => ({
  openColorPicker(opts: PickerOpts) {
    for (const r of pk.list) if (r.open) r.done();
    let cur = opts.value;
    const dismiss = (cancel: boolean): void => {
      if (!rec.open) return;
      rec.open = false;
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
      escape: () => dismiss(true),
      done: () => dismiss(false),
    };
    pk.list.push(rec);
    return { close: () => dismiss(false) };
  },
}));
vi.mock("../../fonts", async () => (await import("./fonts-fake.test-util")).fakeFonts);
vi.mock("../../ui/toast", () => ({ toast: { info: () => {}, error: () => {}, notice: () => {} } }));
vi.mock("../../core/session", async (orig) => {
  const real = await orig<typeof import("../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const session = await import("../../core/session");
const updateSettings = session.updateSettings as unknown as ReturnType<typeof vi.fn>;
const { openGeneratorDialog } = await import("./generators");

type Kind = "text" | "solid";

function open(kind: Kind) {
  const { doc, backdrop } = fakeDocument();
  vi.stubGlobal("document", doc);
  const onCreate = vi.fn();
  const onClose = vi.fn();
  const closer = openGeneratorDialog(kind, {
    session: { project: createProject("t") } as never,
    defaultSize: { w: 64, h: 48 },
    onCreate,
    onClose,
  });
  const b = backdrop();
  const body = b.querySelector(".gen-body");
  const btn = body.find((e) => typeof e.className === "string" && e.className.split(" ").includes("colorbtn"));
  if (!btn) throw new Error("no colour button in the dialog");
  const caption = (): unknown => btn.children[1]!.textContent;
  return { doc, backdrop: b, body, btn, caption, onCreate, onClose, closer };
}

/** Click the colour button the way a mouse does and let the picker chunk load. */
async function clickOpen(btn: FakeEl): Promise<Rec> {
  const before = pk.list.length;
  btn.fire("click", { detail: 1 });
  await flush();
  await flush();
  const rec = pk.list[before];
  if (!rec || !rec.open) throw new Error("the picker did not open");
  return rec;
}

const saved = session.settingsStore.get();
beforeEach(() => {
  pk.list = [];
  fontsState.reset();
  updateSettings.mockClear();
  session.settingsStore.set({ ...DEFAULT_SETTINGS, inkColors: ["#abcdef"] });
});
afterEach(() => {
  for (const r of pk.list) if (r.open) r.done();
  session.settingsStore.set(saved);
  vi.unstubAllGlobals();
});

describe("the generator dialogs' colour button", () => {
  for (const kind of ["text", "solid"] as const) {
    const label = kind === "text" ? "Text color" : "Solid color";
    const start = kind === "text" ? "#ffffff" : "#000000";

    it(`${kind}: the native colour input is gone; the button shows ${start} and opens the shared picker`, async () => {
      const m = open(kind);
      expect(m.body.find((e) => e.tag === "input" && e.type === "color")).toBeNull();
      expect(m.caption()).toBe(start);
      expect(m.btn.getAttribute("aria-label")).toBe(`${label}, ${start}`);
      const rec = await clickOpen(m.btn);
      expect(rec.opts.anchor).toBe(m.btn);
      expect(rec.opts.label).toBe(label);
      expect(rec.opts.value).toBe(start);
      expect(rec.opts.defaultValue).toBe(start);
      // the shared shelf: recent colours first
      expect(rec.opts.presets?.[0]).toBe("#abcdef");
    });

    it(`${kind}: Escape with the picker open leaves the dialog; without one it closes it`, async () => {
      const m = open(kind);
      const rec = await clickOpen(m.btn);
      m.doc.fire("keydown", { key: "Escape" });
      expect(m.backdrop.removed).toBe(false);
      expect(m.onClose).not.toHaveBeenCalled();
      // the picker's own Escape: a cancel, the opened value
      rec.escape();
      expect(rec.open).toBe(false);
      expect(m.caption()).toBe(start);
      m.doc.fire("keydown", { key: "Escape" });
      expect(m.backdrop.removed).toBe(true);
      expect(m.onClose).toHaveBeenCalledTimes(1);
    });

    it(`${kind}: a backdrop press that closed the picker does not close the dialog; the next one does`, async () => {
      const m = open(kind);
      const rec = await clickOpen(m.btn);
      // the press: the dialog's capture listener sees the picker open, then
      // the picker's own outside-press dismiss closes it
      m.doc.fire("pointerdown");
      rec.done();
      m.backdrop.fire("mousedown", { target: m.backdrop });
      expect(m.backdrop.removed).toBe(false);
      // a press inside the dialog (not on the backdrop) never closed it
      m.doc.fire("pointerdown");
      m.backdrop.fire("mousedown", { target: m.body });
      expect(m.backdrop.removed).toBe(false);
      m.doc.fire("pointerdown");
      m.backdrop.fire("mousedown", { target: m.backdrop });
      expect(m.backdrop.removed).toBe(true);
      expect(m.onClose).toHaveBeenCalledTimes(1);
    });

    it(`${kind}: closing the dialog with the picker open closes the picker, and no picker opens after`, async () => {
      const m = open(kind);
      const rec = await clickOpen(m.btn);
      m.backdrop.querySelector("[data-close]").fire("click");
      expect(m.backdrop.removed).toBe(true);
      expect(rec.open).toBe(false);
      expect(m.onClose).toHaveBeenCalledTimes(1);
      // the dialog's document listeners went with it
      expect(m.doc.listeners.get("keydown") ?? []).toHaveLength(0);
      expect(m.doc.listeners.get("pointerdown") ?? []).toHaveLength(0);
      m.btn.fire("click", { detail: 1 });
      await flush();
      await flush();
      expect(pk.list).toHaveLength(1);
    });

    it(`${kind}: the picked colour joins the recent colours once, on close`, async () => {
      const m = open(kind);
      const rec = await clickOpen(m.btn);
      rec.commit("#123456");
      rec.commit("#234567");
      expect(updateSettings).not.toHaveBeenCalled();
      rec.done();
      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(updateSettings.mock.calls[0]![0]).toEqual({ inkColors: ["#234567", "#abcdef"] });
      expect(m.caption()).toBe("#234567");
    });
  }

  it("solid: the preview follows the picker live and the confirm stores the picked colour", async () => {
    const m = open("solid");
    const preview = m.body.find((e) => e.className === "gen-preview gen-preview--solid")!;
    expect(preview.style.background).toBe("#000000");
    const rec = await clickOpen(m.btn);
    rec.preview("#ff0000");
    expect(preview.style.background).toBe("#ff0000");
    expect(m.caption()).toBe("#ff0000");
    rec.commit("#123456");
    expect(preview.style.background).toBe("#123456");
    rec.done();
    m.backdrop.querySelector(".gen-footer").button("Add solid").fire("click");
    expect(m.onCreate).toHaveBeenCalledTimes(1);
    expect(m.onCreate.mock.calls[0]![0]).toEqual({ type: "solid", color: "#123456" });
    expect(m.onCreate.mock.calls[0]![3]).toBe("Solid #123456");
  });

  it("solid: an Escape after a preview puts the opened colour back in the preview and the confirm", async () => {
    const m = open("solid");
    const preview = m.body.find((e) => e.className === "gen-preview gen-preview--solid")!;
    const rec = await clickOpen(m.btn);
    rec.preview("#ff0000");
    rec.escape();
    expect(preview.style.background).toBe("#000000");
    m.backdrop.querySelector(".gen-footer").button("Add solid").fire("click");
    expect(m.onCreate.mock.calls[0]![0]).toEqual({ type: "solid", color: "#000000" });
  });

  it("solid: White sets the colour, the button's caption and the preview", () => {
    const m = open("solid");
    const preview = m.body.find((e) => e.className === "gen-preview gen-preview--solid")!;
    m.body.button("White").fire("click");
    expect(m.caption()).toBe("#ffffff");
    expect(preview.style.background).toBe("#ffffff");
    m.backdrop.querySelector(".gen-footer").button("Add solid").fire("click");
    expect(m.onCreate.mock.calls[0]![0]).toEqual({ type: "solid", color: "#ffffff" });
  });

  it("text: the preview text's colour follows the picker live and the confirm stores the pick", async () => {
    const m = open("text");
    const previewText = m.body.find((e) => e.className === "gen-preview__text")!;
    expect(previewText.style.color).toBe("#ffffff");
    const rec = await clickOpen(m.btn);
    rec.preview("#00ff00");
    expect(previewText.style.color).toBe("#00ff00");
    rec.commit("#0a0b0c");
    rec.done();
    expect(previewText.style.color).toBe("#0a0b0c");
    m.backdrop.querySelector(".gen-footer").button("Add text").fire("click");
    expect(m.onCreate).toHaveBeenCalledTimes(1);
    expect((m.onCreate.mock.calls[0]![0] as { color: string }).color).toBe("#0a0b0c");
  });
});
