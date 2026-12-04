// Styling part of a video text from the inspector (0.9.6): the text field's
// selection is held, the controls then style that part, a note says so and
// "Whole text" lets it go. Built against the fake DOM and the faked font
// runtime; the colour control is the shared colour button, driven through a
// picker recorder that keeps the real picker's contract (as in
// generated.color.test.ts). `build()` is what the inspector does after every
// commit: the section is made again from the project.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addGeneratedMedia, createProject } from "../../core/project";
import { PDF_TEXT_MAX_RUNS, type Generator, type MediaRef, type PdfTextRun, type ProjectFile } from "../../core/types";
import { FakeEl, fakeDocument, flush, fontsState } from "../media/fonts-fake.test-util";

interface PickerOpts {
  value: string;
  onPreview(h: string): void;
  onCommit(h: string, closing?: "done" | "cancel"): void;
  onCancel?(): void;
  onClose?(): void;
}
interface Rec {
  open: boolean;
  preview(h: string): void;
  commit(h: string): void;
  done(): void;
  cancel(): void;
}
const pk = vi.hoisted(() => ({ list: [] as Rec[] }));
vi.mock("../../ui/color-picker", () => ({
  openColorPicker(opts: PickerOpts) {
    for (const r of pk.list) if (r.open) r.done();
    let cur = opts.value;
    const rec: Rec = {
      open: true,
      preview(h) {
        cur = h;
        opts.onPreview(h);
      },
      commit(h) {
        cur = h;
        opts.onCommit(h);
      },
      done() {
        if (!rec.open) return;
        rec.open = false;
        // as the real picker: the closing commit says how it closed
        opts.onCommit(cur, "done");
        opts.onClose?.();
      },
      cancel() {
        if (!rec.open) return;
        rec.open = false;
        // Escape: the value it opened on wins
        opts.onCancel?.();
        opts.onCommit(opts.value, "cancel");
        opts.onClose?.();
      },
    };
    pk.list.push(rec);
    return { close: () => rec.done() };
  },
}));
const notices = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("../../fonts", async () => (await import("../media/fonts-fake.test-util")).fakeFonts);
vi.mock("../../ui/toast", () => ({
  toast: { info: () => {}, error: () => {}, refuse: () => {}, notice: (m: string) => void notices.list.push(m) },
}));
vi.mock("../../core/session", async (orig) => {
  const real = await orig<typeof import("../../core/session")>();
  return {
    ...real,
    updateSettings: async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    },
  };
});

const { buildGeneratedSection, forgetHeldPart } = await import("./generated");
const { RTL_RANGE_TITLE, TOO_MANY_STYLES } = await import("./text-parts");

type TextGen = Extract<Generator, { type: "text" }>;

// the fake textarea learns the one selection call the section makes
(FakeEl.prototype as unknown as { setSelectionRange(s: number, e: number): void }).setSelectionRange = function (
  this: FakeEl,
  s: number,
  e: number,
) {
  this.selectionStart = s;
  this.selectionEnd = e;
};

const gen = (over: Partial<TextGen> = {}): TextGen => ({
  type: "text",
  text: "Hello world",
  fontFamily: "Segoe UI",
  sizePx: 96,
  color: "#ffffff",
  bold: false,
  italic: false,
  ...over,
});

function mount(g: TextGen) {
  const { doc } = fakeDocument();
  vi.stubGlobal("document", doc);
  const made = addGeneratedMedia(createProject("t"), g, 2, 2, "Text");
  const id = made.media.id;
  let project: ProjectFile = made.project;
  const history: ProjectFile[] = [];
  const session = {
    get project() {
      return project;
    },
    commit(fn: (p: ProjectFile) => ProjectFile) {
      const next = fn(project);
      if (next === project) return;
      history.push(project);
      project = next;
    },
    replace(p: ProjectFile) {
      project = p;
    },
    commitFrom() {},
  };
  const media = (): MediaRef => project.media.find((m) => m.id === id)!;
  const genNow = (): TextGen => media().generator as TextGen;

  const build = () => {
    const s = buildGeneratedSection(
      { session: session as never, refresh: () => {} },
      { clip: {} as never, media: media() },
      { onCleanup: () => {}, closed: () => false, holdRebuild: () => () => {} },
    ) as unknown as FakeEl;
    const all = (pred: (e: FakeEl) => boolean): FakeEl[] => {
      const out: FakeEl[] = [];
      const walk = (e: FakeEl): void => {
        if (pred(e)) out.push(e);
        for (const c of e.children) walk(c);
      };
      walk(s);
      return out;
    };
    const textarea = all((e) => e.tag === "textarea")[0]!;
    const switches = all((e) => e.tag === "input" && e.type === "checkbox");
    const size = all((e) => e.tag === "input" && e.type === "number")[0]!;
    const colorBtn = all((e) => e.tag === "button" && String(e.className).includes("colorbtn"))[0]!;
    const partRow = all((e) => String(e.className).includes("gen-part") && !String(e.className).includes("gen-part__"))[0]!;
    const note = all((e) => String(e.className).includes("gen-part__note"))[0]!;
    const caption = (): string => String(colorBtn.find((e) => String(e.className).includes("colorbtn__hex"))!.textContent);
    const picker = fontsState.pickers[fontsState.pickers.length - 1]!;
    /** Select [s, e) in the field, as a mouse drag ends. */
    const select = (a: number, b: number): void => {
      textarea.selectionStart = a;
      textarea.selectionEnd = b;
      textarea.fire("select");
    };
    const openColor = async (): Promise<Rec> => {
      const before = pk.list.length;
      colorBtn.fire("click", { detail: 1 });
      await flush();
      expect(pk.list.length).toBe(before + 1);
      return pk.list[pk.list.length - 1]!;
    };
    const ctrl = (key: "b" | "i"): { prevented: number } => {
      const r = { prevented: 0 };
      textarea.fire("keydown", {
        key,
        code: key === "b" ? "KeyB" : "KeyI",
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: () => void r.prevented++,
      });
      return r;
    };
    return {
      s,
      textarea,
      bold: switches[0]!,
      italic: switches[1]!,
      size,
      colorBtn,
      partRow,
      note,
      caption,
      picker,
      select,
      openColor,
      ctrl,
      whole: () => s.button("Whole text"),
    };
  };
  return {
    history,
    genNow,
    build,
    get project() {
      return project;
    },
    /** The session's undo: the project before the last step comes back. */
    undoTo(p: ProjectFile) {
      project = p;
    },
  };
}

beforeEach(() => {
  pk.list = [];
  notices.list = [];
  fontsState.reset();
});
afterEach(() => vi.unstubAllGlobals());

describe("the plain path is unchanged", () => {
  it("with no runs and no part, a size change and a colour pick commit today's literal", async () => {
    const t = mount(gen());
    const ui = t.build();
    ui.size.value = "50";
    ui.size.fire("change");
    expect(JSON.stringify(t.genNow())).toBe(
      '{"type":"text","text":"Hello world","fontFamily":"Segoe UI","sizePx":50,"color":"#ffffff","bold":false,"italic":false}',
    );
    const ui2 = t.build();
    const p = await ui2.openColor();
    p.commit("#00aaff");
    p.done();
    expect(JSON.stringify(t.genNow())).toBe(
      '{"type":"text","text":"Hello world","fontFamily":"Segoe UI","sizePx":50,"color":"#00aaff","bold":false,"italic":false}',
    );
    expect(t.history).toHaveLength(2);
  });

  it("with no runs and no part, the text, Bold, Italic and a font each commit today's literal, one step each", () => {
    const t = mount(gen());
    const lit = (o: Partial<TextGen>): string => JSON.stringify({ ...gen(), ...o });
    let ui = t.build();
    ui.textarea.value = "Hi there";
    ui.textarea.fire("change");
    expect(JSON.stringify(t.genNow())).toBe(lit({ text: "Hi there" }));
    ui = t.build();
    ui.bold.checked = true;
    ui.bold.fire("change");
    expect(JSON.stringify(t.genNow())).toBe(lit({ text: "Hi there", bold: true }));
    ui = t.build();
    ui.italic.checked = true;
    ui.italic.fire("change");
    expect(JSON.stringify(t.genNow())).toBe(lit({ text: "Hi there", bold: true, italic: true }));
    ui = t.build();
    ui.picker.opts.onPick({ legacy: "Georgia" });
    expect(JSON.stringify(t.genNow())).toBe(lit({ text: "Hi there", fontFamily: "Georgia", bold: true, italic: true }));
    expect(t.history).toHaveLength(4);
  });

  it("an empty selection (a caret in the focused field) holds no part", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.partRow.style.display).toBe("");
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = ui.textarea;
    ui.select(6, 6);
    expect(ui.partRow.style.display).toBe("none");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(JSON.stringify(t.genNow())).toBe(JSON.stringify({ ...gen(), sizePx: 50 }));
  });

  it("the note row starts hidden", () => {
    const ui = mount(gen()).build();
    expect(ui.partRow.style.display).toBe("none");
  });
});

describe("a held part", () => {
  it("a colour pick styles only the selection, as one step, and the rebuild keeps the part", async () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.partRow.style.display).toBe("");
    expect(ui.note.textContent).toBe("Changes apply to the selected text: “world”");
    const p = await ui.openColor();
    p.commit("#00aaff");
    p.done();
    expect(t.history).toHaveLength(1);
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#00aaff" }]);

    const again = t.build();
    expect([again.textarea.selectionStart, again.textarea.selectionEnd]).toEqual([6, 11]);
    expect(again.partRow.style.display).toBe("");
    expect(again.note.textContent).toBe("Changes apply to the selected text: “world”");
    // the colour button shows the part's colour, not the text's
    expect(again.caption()).toBe("#00aaff");
  });

  it("a part's colour is never taken for the text's own: Whole text then a size change keeps the text white", async () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    const p = await ui.openColor();
    p.commit("#00aaff");
    p.done();
    ui.whole().fire("click");
    expect(ui.caption()).toBe("#ffffff");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.genNow().sizePx).toBe(50);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#00aaff" }]);
  });

  it("a size change sizes the part; the field shows the part's size", () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, size: 140 }] }));
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.size.value).toBe("140");
    ui.size.value = "200";
    ui.size.fire("change");
    expect(t.genNow().sizePx).toBe(96);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, size: 200 }]);
  });

  it("a font pick changes the part's font, never the text's own", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    ui.picker.opts.onPick({ legacy: "Georgia" });
    expect(t.genNow().fontFamily).toBe("Segoe UI");
    expect("fontId" in t.genNow()).toBe(false);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, font: "Georgia" }]);
    // the rebuilt picker shows the part's font
    const again = t.build();
    expect(again.picker.opts.value()).toEqual({ legacy: "Georgia" });
  });

  it("Bold bolds the part; the switch shows the part's state", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.bold.checked).toBe(false);
    ui.bold.checked = true;
    ui.bold.fire("change");
    expect(t.genNow().bold).toBe(false);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, bold: true }]);
    expect(t.build().bold.checked).toBe(true);
  });

  it("Whole text hides the note, and the next colour styles the text and clears the parts' colours", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.caption()).toBe("#ff3300");
    ui.whole().fire("click");
    expect(ui.partRow.style.display).toBe("none");
    // the button is back on the text's own colour
    expect(ui.caption()).toBe("#ffffff");
    const p = await ui.openColor();
    p.commit("#00aaff");
    p.done();
    expect(t.genNow().color).toBe("#00aaff");
    expect("runs" in t.genNow()).toBe(false);
    expect(t.build().partRow.style.display).toBe("none");
  });

  it("picking a mixed part's first colour makes the whole part that colour, as one step", async () => {
    // red, the text's own white, then blue: the button shows the first, red
    const t = mount(gen({ runs: [{ s: 0, e: 5, c: "#ff0000" }, { s: 6, e: 11, c: "#0000ff" }] }));
    const ui = t.build();
    ui.select(0, 11);
    expect(ui.caption()).toBe("#ff0000");
    const p = await ui.openColor();
    p.commit("#ff0000");
    p.done();
    expect(t.history).toHaveLength(1);
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.genNow().runs).toEqual([{ s: 0, e: 11, c: "#ff0000" }]);
  });

  it("opening and closing on a mixed part without a pick changes nothing", async () => {
    const t = mount(gen({ runs: [{ s: 0, e: 5, c: "#ff0000" }, { s: 6, e: 11, c: "#0000ff" }] }));
    const ui = t.build();
    ui.select(0, 11);
    const p = await ui.openColor();
    p.done();
    expect(t.history).toHaveLength(0);
  });

  it("picking the colour a part already has all over adds no step", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    ui.select(6, 11);
    const p = await ui.openColor();
    p.commit("#ff3300");
    p.done();
    expect(t.history).toHaveLength(0);
  });

  it("Whole text puts focus and a collapsed caret in the field: a keyup there holds no part again", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    const doc = globalThis.document as unknown as { activeElement: unknown };
    const btn = ui.whole();
    // a pressed button has focus (by keyboard, and by mouse in Chromium)
    doc.activeElement = btn;
    ui.textarea.focus = () => void (doc.activeElement = ui.textarea);
    btn.fire("click");
    expect(doc.activeElement).toBe(ui.textarea);
    expect(ui.textarea.selectionStart).toBe(ui.textarea.selectionEnd);
    expect(ui.partRow.style.display).toBe("none");
    ui.textarea.fire("keyup");
    expect(ui.partRow.style.display).toBe("none");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().sizePx).toBe(50);
    expect("runs" in t.genNow()).toBe(false);
  });

  it("typing drops the part: the next change is the whole text's", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    ui.size.value = "120";
    ui.textarea.fire("input");
    expect(ui.partRow.style.display).toBe("none");
    // the whole text's size went back into the field before anything reads it
    expect(ui.size.value).toBe("96");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().sizePx).toBe(50);
    expect("runs" in t.genNow()).toBe(false);
  });

  it("a text change on a styled text keeps its parts, shifted", () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    ui.textarea.value = "Big Hello world";
    ui.textarea.fire("change");
    expect(t.genNow().text).toBe("Big Hello world");
    expect(t.genNow().runs).toEqual([{ s: 10, e: 15, c: "#ff3300" }]);
  });

  it("a whole-text size on a styled text takes the parts' sizes away and keeps their colours", () => {
    const t = mount(gen({ runs: [{ s: 0, e: 5, size: 140 }, { s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().sizePx).toBe(50);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
  });

  it("a part held for another text is let go when this one is built", () => {
    const a = mount(gen());
    a.build().select(6, 11);
    const b = mount(gen());
    const ui = b.build();
    expect(ui.partRow.style.display).toBe("none");
    ui.size.value = "50";
    ui.size.fire("change");
    expect("runs" in b.genNow()).toBe(false);
    // and stays let go when the first text comes back
    expect(a.build().partRow.style.display).toBe("none");
  });

  it("forgetHeldPart lets the part go: the next build shows no note and a change styles the whole text", () => {
    const t = mount(gen());
    t.build().select(6, 11);
    // a rebuild alone keeps it
    expect(t.build().partRow.style.display).toBe("");
    forgetHeldPart();
    const ui = t.build();
    expect(ui.partRow.style.display).toBe("none");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().sizePx).toBe(50);
    expect("runs" in t.genNow()).toBe(false);
  });
});

describe("Escape puts back what the text was when the picker opened", () => {
  // red, the text's own white, then blue
  const mixed = (): TextGen => gen({ runs: [{ s: 0, e: 5, c: "#ff0000" }, { s: 6, e: 11, c: "#0000ff" }] });

  it("after a pick on a mixed part: the three colours come back, in two steps", async () => {
    const t = mount(mixed());
    const start = JSON.stringify(t.genNow());
    const ui = t.build();
    ui.select(0, 11);
    expect(ui.caption()).toBe("#ff0000");
    const p = await ui.openColor();
    p.commit("#00ff00");
    expect(t.genNow().runs).toEqual([{ s: 0, e: 11, c: "#00ff00" }]);
    p.cancel();
    expect(JSON.stringify(t.genNow().runs)).toBe(JSON.stringify(mixed().runs));
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.history).toHaveLength(2);
    // the step before the putting back is the pick, the one before that the start
    expect(JSON.stringify((t.history[0]!.media.find((m) => m.generator?.type === "text")!.generator as TextGen))).toBe(start);
  });

  it("after two picks on a mixed part: the same", async () => {
    const t = mount(mixed());
    const ui = t.build();
    ui.select(0, 11);
    const p = await ui.openColor();
    p.commit("#00ff00");
    p.commit("#123456");
    p.cancel();
    expect(t.genNow().runs).toEqual(mixed().runs);
    expect(t.history).toHaveLength(3);
  });

  it("with no pick: nothing lands", async () => {
    const t = mount(mixed());
    const ui = t.build();
    ui.select(0, 11);
    const p = await ui.openColor();
    p.cancel();
    expect(t.history).toHaveLength(0);
    // and on a text with parts and no part held
    const p2 = await t.build().openColor();
    p2.cancel();
    expect(t.history).toHaveLength(0);
  });

  it("a pick and a pick back on a one-colour part lands no third, empty step", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    ui.select(6, 11);
    const p = await ui.openColor();
    p.commit("#00ff00");
    p.commit("#ff3300");
    const steps = t.history.length;
    p.cancel();
    expect(t.history).toHaveLength(steps);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
  });

  it("after a whole-text pick on a text with a coloured part: the part's colour comes back", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    const p = await ui.openColor();
    p.commit("#00aaff");
    expect(t.genNow().color).toBe("#00aaff");
    expect("runs" in t.genNow()).toBe(false);
    p.cancel();
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
    expect(t.history).toHaveLength(2);
    // the button and the next change read the text's own colour again
    expect(ui.caption()).toBe("#ffffff");
    ui.size.value = "50";
    ui.size.fire("change");
    expect(t.genNow().color).toBe("#ffffff");
  });

  it("Done after a pick on a part adds no second step", async () => {
    const t = mount(mixed());
    const ui = t.build();
    ui.select(0, 11);
    const p = await ui.openColor();
    p.commit("#00ff00");
    p.done();
    expect(t.history).toHaveLength(1);
    expect(t.genNow().runs).toEqual([{ s: 0, e: 11, c: "#00ff00" }]);
  });

  it("a plain text keeps today's Escape: the pick, then the colour it opened on", async () => {
    const t = mount(gen());
    const p = await t.build().openColor();
    p.commit("#00aaff");
    p.cancel();
    expect(JSON.stringify(t.genNow())).toBe(JSON.stringify(gen()));
    expect(t.history).toHaveLength(2);
  });
});

describe("a whole-text pick of the text's own colour", () => {
  it("clears the parts' colours in one step and keeps their other styles", async () => {
    const t = mount(gen({ runs: [{ s: 0, e: 5, size: 140 }, { s: 6, e: 11, c: "#ff3300" }] }));
    const ui = t.build();
    expect(ui.caption()).toBe("#ffffff");
    const p = await ui.openColor();
    p.commit("#ffffff");
    expect(t.history).toHaveLength(1);
    expect(t.genNow().color).toBe("#ffffff");
    expect(t.genNow().runs).toEqual([{ s: 0, e: 5, size: 140 }]);
    p.done();
    expect(t.history).toHaveLength(1);
  });

  it("opening and closing without a pick lands nothing", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] }));
    let p = await t.build().openColor();
    p.done();
    p = await t.build().openColor();
    p.cancel();
    expect(t.history).toHaveLength(0);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
  });

  it("on a text whose parts carry no colour: nothing lands", async () => {
    const t = mount(gen({ runs: [{ s: 6, e: 11, size: 140 }] }));
    const p = await t.build().openColor();
    p.commit("#ffffff");
    p.done();
    expect(t.history).toHaveLength(0);
  });
});

describe("a part's journey", () => {
  it("bold, colour and size each take one step; Whole text takes none; each undo gives the step before back", async () => {
    const t = mount(gen());
    let ui = t.build();
    ui.select(6, 11);
    ui.bold.checked = true;
    ui.bold.fire("change");
    const s1 = JSON.stringify(t.genNow());
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, bold: true }]);
    ui = t.build();
    const p = await ui.openColor();
    p.commit("#00aaff");
    p.done();
    const s2 = JSON.stringify(t.genNow());
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, bold: true, c: "#00aaff" }]);
    ui = t.build();
    ui.size.value = "140";
    ui.size.fire("change");
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, bold: true, c: "#00aaff", size: 140 }]);
    // the whole text's own fields never moved
    expect({ ...t.genNow(), runs: undefined }).toEqual({ ...gen(), runs: undefined });
    ui = t.build();
    ui.whole().fire("click");
    expect(t.history).toHaveLength(3);
    // the controls are back on the whole text
    expect(ui.size.value).toBe("96");
    expect(ui.bold.checked).toBe(false);
    expect(ui.caption()).toBe("#ffffff");

    const undo = (): void => {
      t.undoTo(t.history.pop()!);
    };
    undo();
    expect(JSON.stringify(t.genNow())).toBe(s2);
    undo();
    expect(JSON.stringify(t.genNow())).toBe(s1);
    undo();
    expect(JSON.stringify(t.genNow())).toBe(JSON.stringify(gen()));
    expect("runs" in t.genNow()).toBe(false);
  });
});

describe("Ctrl+B / Ctrl+I in the field", () => {
  it("with a part held: toggles it and is prevented", () => {
    const t = mount(gen());
    const ui = t.build();
    ui.select(6, 11);
    const r = ui.ctrl("b");
    expect(r.prevented).toBe(1);
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, bold: true }]);
    const again = t.build();
    const r2 = again.ctrl("b");
    expect(r2.prevented).toBe(1);
    expect("runs" in t.genNow()).toBe(false);
    again.ctrl("i");
    expect(t.genNow().runs).toEqual([{ s: 6, e: 11, italic: true }]);
  });

  it("with nothing selected: not prevented and nothing committed", () => {
    const t = mount(gen());
    const ui = t.build();
    const r = ui.ctrl("b");
    expect(r.prevented).toBe(0);
    expect(t.history).toHaveLength(0);
  });

  it("on a font without a bold face: not prevented", () => {
    const t = mount(gen({ fontFamily: "Impact" }));
    const ui = t.build();
    ui.select(6, 11);
    expect(ui.ctrl("b").prevented).toBe(0);
    expect(t.history).toHaveLength(0);
  });
});

describe("right-to-left text", () => {
  it("a held part disables the controls with the reason; Whole text brings them back", () => {
    const t = mount(gen({ text: "שלום world" }));
    const ui = t.build();
    ui.select(5, 10);
    expect(ui.note.textContent).toBe(RTL_RANGE_TITLE);
    for (const c of [ui.size, ui.bold, ui.italic, ui.colorBtn]) expect(c.disabled).toBe(true);
    expect(ui.size.title).toBe(RTL_RANGE_TITLE);
    expect(ui.bold.title).toBe(RTL_RANGE_TITLE);
    expect(ui.colorBtn.title).toBe(RTL_RANGE_TITLE);
    expect(ui.ctrl("b").prevented).toBe(0);
    ui.whole().fire("click");
    for (const c of [ui.size, ui.bold, ui.italic, ui.colorBtn]) expect(c.disabled).toBe(false);
    expect(ui.size.title).toBe("");
    expect(t.history).toHaveLength(0);
  });
});

describe("at the cap of styles", () => {
  it("a part's colour commits nothing and says so once", async () => {
    const text = "ab".repeat(PDF_TEXT_MAX_RUNS);
    const runs: PdfTextRun[] = [];
    for (let i = 0; i < PDF_TEXT_MAX_RUNS; i++) runs.push({ s: 2 * i, e: 2 * i + 1, bold: true });
    const t = mount(gen({ text, runs }));
    const ui = t.build();
    ui.select(1, 2);
    const p = await ui.openColor();
    p.commit("#00aaff");
    p.done();
    expect(t.history).toHaveLength(0);
    expect(notices.list).toEqual([TOO_MANY_STYLES]);
  });
});
