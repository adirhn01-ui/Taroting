// The one colour button (color-button.ts) over the PDF editor's small fake
// DOM, with the picker module replaced by a recorder that keeps the real
// picker's contract: one open at a time, Escape commits the value it opened
// on, every close commits once and then calls onClose.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../core/types";
import { installFakeDom, type FakeDocument, type FakeElement } from "../pdf/editor/fake-dom.test-util";

interface PickerOpts {
  anchor: unknown;
  value: string;
  defaultValue: string;
  label: string;
  presets?: readonly string[];
  onPreview(h: string): void;
  onCommit(h: string, closing?: "done" | "cancel"): void;
  onCancel?(): void;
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
const pk = vi.hoisted(() => ({ list: [] as Rec[], throwNext: false }));
vi.mock("./color-picker", () => ({
  openColorPicker(opts: PickerOpts) {
    if (pk.throwNext) {
      pk.throwNext = false;
      throw new Error("no picker");
    }
    for (const r of pk.list) if (r.open) r.done();
    let cur = opts.value;
    const dismiss = (cancel: boolean): void => {
      if (!rec.open) return;
      rec.open = false;
      if (cancel) opts.onCancel?.();
      // as the real picker: only the closing commit says how it closed
      opts.onCommit(cancel ? opts.value : cur, cancel ? "cancel" : "done");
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
const toasts = vi.hoisted(() => [] as string[]);
vi.mock("./toast", () => ({ toast: { error: (m: string) => toasts.push(m), refuse: () => {}, info: () => {} } }));
vi.mock("../core/session", async (orig) => {
  const real = await orig<typeof import("../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const session = await import("../core/session");
const { settingsStore } = session;
const updateSettings = session.updateSettings as unknown as ReturnType<typeof vi.fn>;
const { mountColorButton, COLOR_BUTTON_TITLE, inkPresets, withRecent, BASE_INK_COLORS } = await import("./color-button");
type Opts = Parameters<typeof mountColorButton>[0];

let doc: FakeDocument;
const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  ({ doc } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  pk.list = [];
  pk.throwNext = false;
  toasts.length = 0;
  updateSettings.mockClear();
  settingsStore.set({ ...DEFAULT_SETTINGS, inkColors: [] });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A button on the page reading `value` (a box, so tests can change it). */
function mount(over: Partial<Opts> = {}, value: { v: string | null } = { v: "#12ab34" }) {
  const log: string[] = [];
  const opts: Opts = {
    label: "Fill",
    read: () => value.v,
    defaultValue: "#000000",
    onPreview: (h) => log.push(`preview ${h}`),
    onCommit: (h) => log.push(`commit ${h}`),
    op: "Test",
  };
  // descriptors, not a spread: a getter must stay a getter
  Object.defineProperties(opts, Object.getOwnPropertyDescriptors(over));
  const b = mountColorButton(opts);
  doc.body.appendChild(b.el as unknown as FakeElement);
  return { b, el: b.el as unknown as FakeElement, log, value };
}
const face = (el: FakeElement): FakeElement => el.querySelector(".colorbtn__face")!;
const caption = (el: FakeElement): string => el.querySelector(".colorbtn__hex")!.textContent;
async function openIt(el: FakeElement): Promise<Rec> {
  el.click();
  await flush();
  const r = pk.list[pk.list.length - 1];
  if (!r || !r.open) throw new Error("no picker opened");
  return r;
}

describe("the colour button", () => {
  it("shows the read colour as its caption and accessible name; null is None; garbage paints the default", () => {
    const { el, b, value } = mount();
    expect(caption(el)).toBe("#12ab34");
    expect(el.getAttribute("aria-label")).toBe("Fill, #12ab34");
    expect(face(el).style.background).toBe("#12ab34");
    expect(face(el).className).toBe("colorbtn__face");
    expect(el.title).toBe(COLOR_BUTTON_TITLE);
    expect(el.getAttribute("aria-haspopup")).toBe("dialog");
    value.v = null;
    b.refresh();
    expect(caption(el)).toBe("None");
    expect(el.getAttribute("aria-label")).toBe("Fill, None");
    expect(face(el).className).toBe("colorbtn__face colorbtn__face--none");
    expect(face(el).style.background).toBe("");
    value.v = "red";
    b.refresh();
    expect(caption(el)).toBe("#000000");
    expect(face(el).style.background).toBe("#000000");
  });

  it("reads its label at every paint, so a getter can follow the caller's state", async () => {
    let name = "Pen color";
    const { el, b } = mount({
      get label() {
        return name;
      },
    } as Partial<Opts>);
    expect(el.getAttribute("aria-label")).toBe("Pen color, #12ab34");
    name = "Marker color";
    b.refresh();
    expect(el.getAttribute("aria-label")).toBe("Marker color, #12ab34");
    const r = await openIt(el);
    expect(r.opts.label).toBe("Marker color");
  });

  it("the first click opens one picker on the button; a second click closes it", async () => {
    const { el } = mount({ presets: () => ["#111111", "#222222"] });
    const r = await openIt(el);
    expect(pk.list).toHaveLength(1);
    expect(r.opts.anchor).toBe(el);
    expect(r.opts.value).toBe("#12ab34");
    expect(r.opts.label).toBe("Fill");
    expect(r.opts.presets).toEqual(["#111111", "#222222"]);
    expect(el.getAttribute("aria-expanded")).toBe("true");
    el.click();
    await flush();
    expect(r.open).toBe(false);
    expect(pk.list).toHaveLength(1);
    expect(el.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens no picker once disposed, even when the picker module arrives later", async () => {
    const { el, b } = mount();
    el.click();
    b.dispose();
    b.dispose();
    await flush();
    expect(pk.list).toHaveLength(0);
  });

  it("refresh() leaves the face alone while the picker is open, then repaints from read()", async () => {
    const { el, b, value } = mount({}, { v: "#000000" });
    const r = await openIt(el);
    r.preview("#ff0000");
    expect(caption(el)).toBe("#ff0000");
    b.refresh();
    expect(caption(el)).toBe("#ff0000");
    r.done();
    // nobody wrote the colour back: the button shows what read() says
    expect(caption(el)).toBe("#000000");
    value.v = "#00ff00";
    b.refresh();
    expect(caption(el)).toBe("#00ff00");
  });

  it("pushes a new final colour to the recents once per open; an Escape pushes nothing", async () => {
    const { el } = mount({ recent: true });
    let r = await openIt(el);
    r.commit("#111111");
    r.commit("#222222");
    expect(updateSettings).not.toHaveBeenCalled();
    r.done();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings.mock.calls[0]![0]).toEqual({ inkColors: ["#222222"] });
    updateSettings.mockClear();
    r = await openIt(el);
    r.preview("#333333");
    r.escape();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("does not touch the recents without `recent`", async () => {
    const { el } = mount();
    const r = await openIt(el);
    r.commit("#111111");
    r.done();
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("onOpen runs before the picker opens and onClose after it is gone, also when opening throws", async () => {
    const order: string[] = [];
    const { el } = mount({
      onOpen: () => order.push(`open (${pk.list.length} pickers)`),
      onClose: () => order.push("close"),
      onCommit: (h) => order.push(`commit ${h}`),
    });
    const r = await openIt(el);
    r.done();
    expect(order).toEqual(["open (0 pickers)", "commit #12ab34", "close"]);
    order.length = 0;
    pk.throwNext = true;
    el.click();
    await flush();
    expect(order).toEqual(["open (1 pickers)", "close"]);
    expect(toasts).toEqual(["Couldn't open the color picker."]);
    expect(el.getAttribute("aria-expanded")).toBe("false");
  });

  it("returnFocus: a close that left focus on <body> puts it back on the button", async () => {
    const a = mount({ returnFocus: true });
    let r = await openIt(a.el);
    expect(doc.activeElement).toBe(doc.body);
    r.done();
    expect(doc.activeElement).toBe(a.el);
    a.el.blur();
    const b = mount();
    r = await openIt(b.el);
    r.done();
    expect(doc.activeElement).toBe(doc.body);
  });

  it("an open from the keyboard puts focus back on the button even without returnFocus; a pointer open does not", async () => {
    const { el } = mount();
    // the real picker moves focus into its hex field and takes it away with itself
    const intoPicker = (): void => {
      doc.activeElement = doc.body;
    };
    el.focus();
    el.click(0);
    await flush();
    let r = pk.list[pk.list.length - 1]!;
    intoPicker();
    r.done();
    expect(doc.activeElement).toBe(el);
    el.click(0);
    await flush();
    r = pk.list[pk.list.length - 1]!;
    intoPicker();
    r.escape();
    expect(doc.activeElement).toBe(el);
    // a close that already moved focus somewhere real is left alone
    const other = doc.createElement("button");
    doc.body.appendChild(other);
    el.click(0);
    await flush();
    r = pk.list[pk.list.length - 1]!;
    other.focus();
    r.done();
    expect(doc.activeElement).toBe(other);
    // the pointer: the button is blurred and stays so (Space pans the canvas)
    el.focus();
    r = await openIt(el);
    r.done();
    expect(doc.activeElement).toBe(doc.body);
  });

  it("onCancel runs on Escape only, before its closing commit; never on Done, close or dropPreview", async () => {
    const order: string[] = [];
    const { el, b } = mount({ onCancel: () => order.push("cancel"), onCommit: (h) => order.push(`commit ${h}`) });
    let r = await openIt(el);
    r.preview("#ff0000");
    r.escape();
    expect(order).toEqual(["cancel", "commit #12ab34"]);
    order.length = 0;
    r = await openIt(el);
    r.done();
    r = await openIt(el);
    b.close();
    r = await openIt(el);
    b.dropPreview();
    expect(order).not.toContain("cancel");
  });

  it("the closing flag reaches onCommit for Done, Escape and dropPreview(); a pick passes one argument", async () => {
    const calls: unknown[][] = [];
    const { el, b } = mount({ onCommit: (...args: unknown[]) => void calls.push(args) } as Partial<Opts>);
    let r = await openIt(el);
    r.commit("#111111");
    r.done();
    expect(calls).toEqual([["#111111"], ["#111111", "done"]]);
    calls.length = 0;
    r = await openIt(el);
    r.commit("#222222");
    r.escape();
    expect(calls).toEqual([["#222222"], ["#12ab34", "cancel"]]);
    calls.length = 0;
    r = await openIt(el);
    r.commit("#333333");
    r.preview("#444444");
    b.dropPreview();
    expect(calls).toEqual([["#333333"], ["#333333", "done"]]);
  });

  it("setDisabled greys it out with a reason and closes an open picker; enabling restores the title", async () => {
    const { el, b } = mount();
    const r = await openIt(el);
    b.setDisabled(true, "why");
    expect(el.disabled).toBe(true);
    expect(el.title).toBe("why");
    expect(r.open).toBe(false);
    el.click();
    await flush();
    expect(pk.list).toHaveLength(1);
    b.setDisabled(false);
    expect(el.disabled).toBe(false);
    expect(el.title).toBe(COLOR_BUTTON_TITLE);
  });

  it("dropPreview() closes on the last finished pick, never on a preview", async () => {
    const { el, b, log } = mount();
    let r = await openIt(el);
    r.commit("#111111");
    r.preview("#222222");
    log.length = 0;
    b.dropPreview();
    expect(r.open).toBe(false);
    expect(log).toEqual(["commit #111111"]);
    r = await openIt(el);
    r.preview("#333333");
    log.length = 0;
    b.dropPreview();
    expect(log).toEqual(["commit #12ab34"]);
    // and a later ordinary close is an ordinary commit again
    r = await openIt(el);
    r.preview("#444444");
    log.length = 0;
    b.close();
    expect(log).toEqual(["commit #444444"]);
  });

  it("registers its close with the editor's overlay registry while open", async () => {
    const closers: (() => void)[] = [];
    let unregistered = 0;
    const { el } = mount({
      registerOverlay: (c) => {
        closers.push(c);
        return () => unregistered++;
      },
    });
    const r = await openIt(el);
    expect(closers).toHaveLength(1);
    closers[0]!();
    expect(r.open).toBe(false);
    expect(unregistered).toBe(1);
  });
});

describe("the shared ink shelf", () => {
  it("recents first, then the base shelf, twelve; withRecent dedupes and refuses a no-op", () => {
    const p = inkPresets(["#123456", "#000000", "nope"]);
    expect(p.slice(0, 3)).toEqual(["#123456", "#000000", "#ffffff"]);
    expect(p).toHaveLength(12);
    expect(BASE_INK_COLORS).toHaveLength(12);
    expect(withRecent(["#000000"], "#000000")).toBeNull();
    expect(withRecent(["#000000"], "nope")).toBeNull();
    expect(withRecent(["#000000", "#abcdef"], "#ABCDEF")).toEqual(["#abcdef", "#000000"]);
  });
});

describe("the picker it opens", () => {
  // The picker builds its markup through innerHTML, which these fakes do not
  // parse, so the focus on open is read from the source.
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "color-picker.ts"), "utf8");
  const code = src
    .split(/\r?\n/)
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
  it("opens with the hex field focused and its text selected, not the square", () => {
    const tail = code.slice(code.indexOf("place(el, opts.anchor);"));
    const ret = tail.indexOf("return { close");
    const opening = tail.slice(0, ret);
    expect(opening).toContain("hex.focus({ preventScroll: true });");
    expect(opening).toContain("hex.select();");
    expect(opening).not.toContain("sv.focus(");
  });
  it("says how it closed on the closing commit only: a pick commits the colour alone", () => {
    const dismiss = code.slice(code.indexOf("function dismiss(cancel: boolean)"));
    expect(dismiss.slice(0, dismiss.indexOf("opts.onClose"))).toContain(
      'opts.onCommit(cancel ? initial : current(), cancel ? "cancel" : "done");',
    );
    const commit = code.slice(code.indexOf("function commit(): void {"));
    expect(commit.slice(0, commit.indexOf("}"))).toContain("opts.onCommit(current());");
  });
});
