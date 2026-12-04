// The inspector's Solid and Text colour (0.9.6): the shared colour button in
// place of a native colour input. A Solid previews live and lands one step per
// finished pick; a Text commits once per finished pick through the section's
// own commit (it re-measures, so nothing is streamed). The picker module is a
// recorder that keeps the real picker's contract: one open at a time, Escape
// commits the value it opened on, every close commits once, then onClose.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addGeneratedMedia, createProject } from "../../core/project";
import type { Generator, MediaRef, ProjectFile } from "../../core/types";
import { fakeDocument, flush, fontsState, type FakeEl } from "../media/fonts-fake.test-util";

interface PickerOpts {
  anchor: unknown;
  value: string;
  label: string;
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
const pk = vi.hoisted(() => ({ list: [] as Rec[] }));
vi.mock("../../ui/color-picker", () => ({
  openColorPicker(opts: PickerOpts) {
    for (const r of pk.list) if (r.open) r.done();
    let cur = opts.value;
    const dismiss = (cancel: boolean): void => {
      if (!rec.open) return;
      rec.open = false;
      // as the real picker: only the closing commit says how it closed
      if (cancel) opts.onCancel?.();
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
vi.mock("../../fonts", async () => (await import("../media/fonts-fake.test-util")).fakeFonts);
vi.mock("../../ui/toast", () => ({ toast: { info: () => {}, error: () => {}, notice: () => {}, refuse: () => {} } }));
vi.mock("../../core/session", async (orig) => {
  const real = await orig<typeof import("../../core/session")>();
  return {
    ...real,
    // recents are saved through settings: keep them in memory here
    updateSettings: async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    },
  };
});

const { buildGeneratedSection, withGenColor } = await import("./generated");
const { measureText } = await import("../media/generators");

type TextGen = Extract<Generator, { type: "text" }>;

const SOLID: Generator = { type: "solid", color: "#123456" };
const TEXT: TextGen = {
  type: "text",
  text: "Hi there",
  fontFamily: "Arial",
  sizePx: 30,
  color: "#abcdef",
  bold: true,
  italic: false,
};

function mount(g: Generator, w = 64, h = 36) {
  const { doc } = fakeDocument();
  vi.stubGlobal("document", doc);
  const made = addGeneratedMedia(createProject("t"), g, w, h, g.type === "solid" ? "Solid" : "Text");
  const id = made.media.id;
  let project: ProjectFile = made.project;
  const history: ProjectFile[] = [];
  const calls = { replace: 0, commit: 0, commitFrom: 0, refresh: 0 };
  const session = {
    get project() {
      return project;
    },
    replace(p: ProjectFile) {
      calls.replace++;
      project = p;
    },
    commit(fn: (p: ProjectFile) => ProjectFile) {
      calls.commit++;
      const next = fn(project);
      if (next === project) return;
      history.push(project);
      project = next;
    },
    commitFrom(before: ProjectFile) {
      calls.commitFrom++;
      if (project === before) return;
      history.push(before);
    },
  };
  const holds: { picker: { close(): void; dropPreview(): void }; released: number }[] = [];
  const cleanups: (() => void)[] = [];
  const s = buildGeneratedSection(
    { session: session as never, refresh: () => void calls.refresh++ },
    { clip: {} as never, media: made.media },
    {
      onCleanup: (fn) => cleanups.push(fn),
      closed: () => false,
      holdRebuild: (picker) => {
        const hold = { picker, released: 0 };
        holds.push(hold);
        return () => void hold.released++;
      },
    },
  ) as unknown as FakeEl;
  const button = s.find((e) => e.tag === "button" && String(e.className).includes("colorbtn"))!;
  const caption = (): string => String(button.find((e) => String(e.className).includes("colorbtn__hex"))!.textContent);
  /** Click the button and wait for the picker chunk: the open picker. */
  const open = async (): Promise<Rec> => {
    const before = pk.list.length;
    button.fire("click", { detail: 1 });
    await flush();
    expect(pk.list.length).toBe(before + 1);
    return pk.list[pk.list.length - 1]!;
  };
  const media = (): MediaRef => project.media.find((m) => m.id === id)!;
  const set = (p: ProjectFile): void => {
    project = p;
  };
  return {
    id,
    calls,
    history,
    holds,
    cleanups,
    button,
    caption,
    open,
    media,
    set,
    get project() {
      return project;
    },
  };
}

beforeEach(() => {
  pk.list = [];
  fontsState.reset();
});
afterEach(() => vi.unstubAllGlobals());

describe("withGenColor", () => {
  const p = addGeneratedMedia(createProject("t"), TEXT, 120, 48, "Text");
  const id = p.media.id;

  it("returns the very project for the same colour, garbage, a missing media and a non-colour generator", () => {
    expect(withGenColor(p.project, id, "#abcdef")).toBe(p.project);
    expect(withGenColor(p.project, id, "#ABCDEF")).toBe(p.project);
    expect(withGenColor(p.project, id, "nope")).toBe(p.project);
    expect(withGenColor(p.project, "no-such-id", "#000000")).toBe(p.project);
    const drawing = addGeneratedMedia(createProject("t"), { type: "drawing", strokes: [] } as never, 10, 10, "Drawing");
    expect(withGenColor(drawing.project, drawing.media.id, "#000000")).toBe(drawing.project);
  });

  it("changes only the colour: the box and every other generator field stay", () => {
    const next = withGenColor(p.project, id, "#0F0F0F");
    expect(next).not.toBe(p.project);
    const before = p.project.media.find((m) => m.id === id)!;
    const after = next.media.find((m) => m.id === id)!;
    expect(after.generator).toEqual({ ...TEXT, color: "#0f0f0f" });
    expect(after.width).toBe(before.width);
    expect(after.height).toBe(before.height);
    expect({ ...after, generator: null }).toEqual({ ...before, generator: null });
  });
});

describe("the Solid's colour", () => {
  it("shows the solid's hex on the button", () => {
    const t = mount(SOLID);
    expect(t.caption()).toBe("#123456");
    expect(t.button.getAttribute("aria-label")).toBe("Solid color, #123456");
  });

  it("previews write the project with no step; the finished pick is ONE step from the pre-gesture project", async () => {
    const t = mount(SOLID);
    const start = t.project;
    const p = await t.open();
    p.preview("#ff0000");
    p.preview("#00ff00");
    expect(t.calls.replace).toBe(2);
    expect(t.calls.refresh).toBe(2);
    expect(t.history).toHaveLength(0);
    expect(t.media().generator).toEqual({ type: "solid", color: "#00ff00" });
    p.commit("#00ff00");
    expect(t.history).toEqual([start]);
    // the picker's closing commit of the same colour adds nothing
    p.done();
    expect(t.history).toHaveLength(1);
    expect(t.media().generator).toEqual({ type: "solid", color: "#00ff00" });
    expect(t.caption()).toBe("#00ff00");
  });

  it("a second gesture in the same open picker is a second step", async () => {
    const t = mount(SOLID);
    const p = await t.open();
    p.preview("#ff0000");
    p.commit("#ff0000");
    const mid = t.project;
    p.preview("#0000ff");
    p.commit("#0000ff");
    expect(t.history).toHaveLength(2);
    expect(t.history[1]).toBe(mid);
  });

  it("previews that end back on the starting colour, then a commit: the very pre-gesture project, no step", async () => {
    const t = mount(SOLID);
    const start = t.project;
    const p = await t.open();
    p.preview("#ff0000");
    p.preview("#123456");
    expect(t.project).toBe(start);
    p.commit("#123456");
    expect(t.project).toBe(start);
    expect(t.history).toHaveLength(0);
  });

  it("Escape after previews puts the opened colour back with no step", async () => {
    const t = mount(SOLID);
    const start = t.project;
    const p = await t.open();
    p.preview("#ff0000");
    p.escape();
    expect(t.project).toBe(start);
    expect(t.history).toHaveLength(0);
  });

  it("a commit after another writer replaced the project is dropped (that write already holds it)", async () => {
    const t = mount(SOLID);
    const p = await t.open();
    p.preview("#ff0000");
    // someone else writes mid-gesture, on top of the preview
    const other = { ...t.project, name: "elsewhere" };
    t.set(other);
    p.commit("#ff0000");
    expect(t.project).toBe(other);
    expect(t.calls.commitFrom).toBe(0);
    expect(t.history).toHaveLength(0);
  });

  it("a writer that put the old colour back mid-gesture: the pick re-bases on it, never pushes over it", async () => {
    const t = mount(SOLID);
    const start = t.project;
    const p = await t.open();
    p.preview("#ff0000");
    // an undo-like write: the starting project under a new identity
    const other = { ...start, name: "elsewhere" };
    t.set(other);
    p.commit("#ff0000");
    expect(t.media().generator).toEqual({ type: "solid", color: "#ff0000" });
    expect(t.project.name).toBe("elsewhere");
    expect(t.history).toEqual([other]);
  });

  it("takes the panel's hold on open, with the button, and releases it exactly once on close", async () => {
    const t = mount(SOLID);
    expect(t.holds).toHaveLength(0);
    const p = await t.open();
    expect(t.holds).toHaveLength(1);
    expect(t.holds[0]!.released).toBe(0);
    p.preview("#ff0000");
    p.done();
    expect(t.holds[0]!.released).toBe(1);
    // the handed picker closes the button's picker
    const p2 = await t.open();
    t.holds[1]!.picker.close();
    expect(p2.open).toBe(false);
    expect(t.holds[1]!.released).toBe(1);
  });

  it("the hold's dropPreview keeps the last finished pick, not the preview", async () => {
    const t = mount(SOLID);
    const p = await t.open();
    p.preview("#111111");
    p.commit("#111111");
    p.preview("#222222");
    t.holds[0]!.picker.dropPreview();
    expect(p.open).toBe(false);
    expect(t.media().generator).toEqual({ type: "solid", color: "#111111" });
    expect(t.history).toHaveLength(1);
  });

  it("a colour stored in capitals (a hand-edited project): opening and closing the picker lands nothing", async () => {
    const t = mount({ type: "solid", color: "#ABCDEF" });
    const start = t.project;
    expect(t.caption()).toBe("#abcdef");
    (await t.open()).done();
    (await t.open()).escape();
    expect(t.project).toBe(start);
    expect(t.history).toHaveLength(0);
  });

  it("the section's cleanup closes an open picker, committing its pick", async () => {
    const t = mount(SOLID);
    expect(t.cleanups).toHaveLength(1);
    const p = await t.open();
    p.preview("#ff0000");
    t.cleanups[0]!();
    expect(p.open).toBe(false);
    expect(t.history).toHaveLength(1);
    expect(t.holds[0]!.released).toBe(1);
  });
});

describe("the Text's colour", () => {
  it("previews do not touch the session", async () => {
    const t = mount(TEXT);
    const start = t.project;
    const p = await t.open();
    p.preview("#ff0000");
    p.preview("#00ff00");
    expect(t.calls).toEqual({ replace: 0, commit: 0, commitFrom: 0, refresh: 0 });
    expect(t.project).toBe(start);
    // the face shows the preview
    expect(t.caption()).toBe("#00ff00");
  });

  it("a finished pick is one commit with the colour and the text's measured box", async () => {
    const t = mount(TEXT, 2, 2);
    const p = await t.open();
    p.preview("#00ff00");
    p.commit("#00ff00");
    expect(t.history).toHaveLength(1);
    const m = t.media();
    expect(m.generator).toEqual({ ...TEXT, color: "#00ff00" });
    const box = measureText({ ...TEXT, color: "#00ff00" });
    expect([m.width, m.height]).toEqual([box.width, box.height]);
    // the picker's closing re-commit of the same colour adds no step
    p.done();
    expect(t.history).toHaveLength(1);
    expect(t.calls.commit).toBe(1);
  });

  it("Escape without a pick and a close on the opened colour land nothing", async () => {
    const t = mount(TEXT);
    (await t.open()).escape();
    (await t.open()).done();
    expect(t.calls.commit).toBe(0);
    expect(t.history).toHaveLength(0);
  });

  it("a colour stored in capitals (a hand-edited project): opening and closing the picker lands nothing", async () => {
    const t = mount({ ...TEXT, color: "#ABCDEF" });
    expect(t.caption()).toBe("#abcdef");
    (await t.open()).done();
    (await t.open()).escape();
    expect(t.calls.commit).toBe(0);
    expect(t.history).toHaveLength(0);
  });

  it("takes the hold on open and releases it once on close", async () => {
    const t = mount(TEXT);
    const p = await t.open();
    expect(t.holds).toHaveLength(1);
    p.commit("#00ff00");
    expect(t.holds[0]!.released).toBe(0);
    p.done();
    expect(t.holds[0]!.released).toBe(1);
  });

  it("a colour commit made while an earlier font commit waits wins over it when the font lands", async () => {
    fontsState.late = true;
    const t = mount(TEXT);
    fontsState.pickers[0]!.opts.onPick({ legacy: "Segoe UI", fontId: "lib:Inter" });
    const p = await t.open();
    p.commit("#00ff00");
    p.done();
    expect(t.history).toHaveLength(0);
    fontsState.release();
    await flush();
    expect(t.history).toHaveLength(1);
    expect(t.media().generator).toMatchObject({ color: "#00ff00", fontId: "lib:Inter" });
    // "Hi there" measured with the font: 30 px a character
    expect(t.media().width).toBe(240);
  });

  it("hands the inspector one cleanup, which also closes an open picker", async () => {
    const t = mount(TEXT);
    expect(t.cleanups).toHaveLength(1);
    const p = await t.open();
    t.cleanups[0]!();
    expect(p.open).toBe(false);
    expect(fontsState.pickers[0]!.disposed).toBe(true);
  });
});
