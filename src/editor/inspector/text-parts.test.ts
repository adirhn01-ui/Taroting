// The pure helpers behind styling part of a video text (0.9.6).

import { describe, expect, it, vi } from "vitest";
import { PDF_TEXT_MAX_RUNS, type PdfTextRun } from "../../core/types";
import type { TextGen } from "../../core/gen-text-runs";
import {
  clearPartColors,
  excerptOf,
  heldFor,
  partNote,
  partSummary,
  RTL_RANGE_TITLE,
  sameTextGen,
  stylePart,
  styleWhole,
  textEdited,
  TOO_MANY_STYLES,
  WHOLE_TEXT,
  WHOLE_TEXT_TITLE,
} from "./text-parts";

// the image editor's modules reach the font runtime and toasts at import
vi.mock("../../fonts", async () => (await import("../media/fonts-fake.test-util")).fakeFonts);
vi.mock("../../ui/toast", () => ({ toast: { info: () => {}, error: () => {}, notice: () => {}, refuse: () => {} } }));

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

describe("the strings", () => {
  it("are the image editor's, word for word", async () => {
    const edit = await import("../../image/text/text-edit");
    const section = await import("../../image/text/text-section");
    expect(TOO_MANY_STYLES).toBe(edit.TOO_MANY_STYLES);
    expect(RTL_RANGE_TITLE).toBe(section.RTL_RANGE_TITLE);
  });

  it("read as agreed", () => {
    expect(WHOLE_TEXT).toBe("Whole text");
    expect(WHOLE_TEXT_TITLE).toBe("Apply changes to the whole text");
    expect(partNote("world")).toBe("Changes apply to the selected text: “world”");
  });
});

describe("excerptOf", () => {
  it("is the selected text when short", () => {
    expect(excerptOf("Hello world", 6, 11)).toBe("world");
    // the ends in either order
    expect(excerptOf("Hello world", 11, 6)).toBe("world");
  });

  it("cuts at 24 code points with an ellipsis", () => {
    const t = "abcdefghijklmnopqrstuvwxyz0123";
    expect(excerptOf(t, 0, 24)).toBe("abcdefghijklmnopqrstuvwx");
    expect(excerptOf(t, 0, 25)).toBe("abcdefghijklmnopqrstuvwx…");
  });

  it("shows line breaks as spaces", () => {
    expect(excerptOf("one\ntwo\r\nthree", 0, 14)).toBe("one two three");
  });

  it("counts a surrogate pair as one and never splits it", () => {
    const face = "😀";
    const t = face.repeat(30);
    const out = excerptOf(t, 0, t.length);
    expect(out).toBe(`${face.repeat(24)}…`);
    // no lone surrogate anywhere
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out)).toBe(false);
  });
});

describe("heldFor", () => {
  const held = { mediaKey: "m1", text: "Hello world", s: 6, e: 11 };

  it("gives the offsets for the same media and text", () => {
    expect(heldFor(held, "m1", "Hello world")).toEqual({ s: 6, e: 11 });
  });

  it("rejects another media, a changed text, nothing held and an empty or broken range", () => {
    expect(heldFor(held, "m2", "Hello world")).toBeNull();
    expect(heldFor(held, "m1", "Hello worlds")).toBeNull();
    expect(heldFor(null, "m1", "Hello world")).toBeNull();
    expect(heldFor({ ...held, e: 6 }, "m1", "Hello world")).toBeNull();
    expect(heldFor({ ...held, e: 12 }, "m1", "Hello world")).toBeNull();
    expect(heldFor({ ...held, s: -1 }, "m1", "Hello world")).toBeNull();
  });
});

describe("textEdited", () => {
  it("is the very generator when the text is unchanged", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    expect(textEdited(g, "Hello world")).toBe(g);
  });

  it("moves the runs with the edit", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    expect(textEdited(g, "Big Hello world").runs).toEqual([{ s: 10, e: 15, c: "#ff3300" }]);
  });

  it("a text without runs gains no runs key", () => {
    expect("runs" in textEdited(gen(), "Hey")).toBe(false);
  });
});

describe("styleWhole", () => {
  it("a changed base field leaves every part; other fields keep theirs", () => {
    const g = gen({ text: "Hello world", runs: [{ s: 0, e: 5, size: 96 * 2 }, { s: 6, e: 11, c: "#ff3300" }] });
    const next = styleWhole(g, g.text, { sizePx: 50 });
    expect(next.sizePx).toBe(50);
    expect(next.runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
  });

  it("the design's case: size runs go, colour runs stay", () => {
    const g = gen({ runs: [{ s: 0, e: 5, size: 96 }, { s: 6, e: 11, c: "#ff3300" }] });
    // size 96 equals the base: canonical runs drop it, so give it another
    const g2 = gen({ runs: [{ s: 0, e: 5, size: 120 }, { s: 6, e: 11, c: "#ff3300" }] });
    expect(styleWhole(g2, g2.text, { sizePx: 50 }).runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
    expect(styleWhole(g, g.text, { sizePx: 50 }).runs).toEqual([{ s: 6, e: 11, c: "#ff3300" }]);
  });

  it("a whole-text colour clears the parts' colours", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300", bold: true }] });
    const next = styleWhole(g, g.text, { color: "#00aaff" });
    expect(next.color).toBe("#00aaff");
    expect(next.runs).toEqual([{ s: 6, e: 11, bold: true }]);
  });

  it("a legacy font takes the fontId off; a library font sets it", () => {
    const g = gen({ fontId: "lib:Inter", runs: [{ s: 0, e: 5, c: "#ff3300" }] });
    const legacy = styleWhole(g, g.text, { font: { legacy: "Georgia" } });
    expect(legacy.fontFamily).toBe("Georgia");
    expect("fontId" in legacy).toBe(false);
    const lib = styleWhole(gen({ runs: [{ s: 0, e: 5, c: "#ff3300" }] }), "Hello world", { font: { legacy: "Segoe UI", fontId: "lib:Inter" } });
    expect(lib.fontId).toBe("lib:Inter");
  });

  it("is the very generator when nothing changes", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    expect(styleWhole(g, g.text, { color: "#ffffff", sizePx: 96, bold: false })).toBe(g);
    expect(styleWhole(g, g.text, {})).toBe(g);
  });

  it("carries a text edit with it", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    const next = styleWhole(g, "Big Hello world", { bold: true });
    expect(next.text).toBe("Big Hello world");
    expect(next.bold).toBe(true);
    expect(next.runs).toEqual([{ s: 10, e: 15, c: "#ff3300" }]);
  });
});

describe("stylePart", () => {
  it("styles the range of the field's value, the old runs shifted first", () => {
    const g = gen({ runs: [{ s: 6, e: 11, bold: true }] });
    // "Big " typed in front: "Hello" is now 4..9 and the bold "world" 10..15
    const out = stylePart(g, "Big Hello world", { s: 4, e: 9 }, { c: "#00aaff" });
    expect(out.refused).toBe(false);
    expect(out.gen.text).toBe("Big Hello world");
    expect(out.gen.runs).toEqual([
      { s: 4, e: 9, c: "#00aaff" },
      { s: 10, e: 15, bold: true },
    ]);
  });

  it("a plain text gets its first run", () => {
    const out = stylePart(gen(), "Hello world", { s: 6, e: 11 }, { c: "#00aaff" });
    expect(out.gen.runs).toEqual([{ s: 6, e: 11, c: "#00aaff" }]);
  });

  it("reports refused at the cap and changes nothing", () => {
    // every other character bold: exactly the cap of runs
    const text = "ab".repeat(PDF_TEXT_MAX_RUNS);
    const runs: PdfTextRun[] = [];
    for (let i = 0; i < PDF_TEXT_MAX_RUNS; i++) runs.push({ s: 2 * i, e: 2 * i + 1, bold: true });
    const g = gen({ text, runs });
    const out = stylePart(g, text, { s: 1, e: 2 }, { c: "#00aaff" });
    expect(out.refused).toBe(true);
    expect(out.gen).toBe(g);
  });
});

describe("partSummary", () => {
  it("is the part's style over the field's value", () => {
    const g = gen({ runs: [{ s: 6, e: 11, c: "#ff3300", size: 140, bold: true }] });
    expect(partSummary(g, g.text, { s: 6, e: 11 })).toEqual({ font: "Segoe UI", size: 140, c: "#ff3300", bold: true, italic: false });
    // bold only when all of the part is
    expect(partSummary(g, g.text, { s: 4, e: 11 }).bold).toBe(false);
    // the offsets of an edited value
    expect(partSummary(g, "Big Hello world", { s: 10, e: 15 }).c).toBe("#ff3300");
  });
});

describe("clearPartColors", () => {
  it("takes every part's own colour away and keeps the rest; the base colour stays", () => {
    const g = gen({ runs: [{ s: 0, e: 5, c: "#ff0000", bold: true }, { s: 6, e: 11, c: "#0000ff" }] });
    const out = clearPartColors(g, g.text);
    expect(out.color).toBe("#ffffff");
    expect(out.runs).toEqual([{ s: 0, e: 5, bold: true }]);
  });

  it("is `cur` itself when no part has a colour; follows a changed field first", () => {
    const g = gen({ runs: [{ s: 6, e: 11, size: 140 }] });
    expect(clearPartColors(g, g.text)).toBe(g);
    const typed = clearPartColors(gen({ runs: [{ s: 6, e: 11, c: "#0000ff" }] }), "Big Hello world");
    expect(typed.text).toBe("Big Hello world");
    expect("runs" in typed).toBe(false);
  });
});

describe("sameTextGen", () => {
  it("compares by value, whatever the key order of the runs", () => {
    const a = gen({ runs: [{ s: 6, e: 11, c: "#ff3300", bold: true }] });
    const b = { ...gen(), runs: [{ bold: true, c: "#ff3300", e: 11, s: 6 }] } as TextGen;
    expect(sameTextGen(a, b)).toBe(true);
    expect(sameTextGen(gen(), gen())).toBe(true);
  });

  it("tells apart every field and the runs", () => {
    const a = gen({ runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    expect(sameTextGen(a, { ...a, color: "#fffffe" })).toBe(false);
    expect(sameTextGen(a, { ...a, text: "Hello worle" })).toBe(false);
    expect(sameTextGen(a, { ...a, sizePx: 97 })).toBe(false);
    expect(sameTextGen(a, { ...a, fontId: "lib:X" })).toBe(false);
    expect(sameTextGen(a, { ...a, runs: [{ s: 6, e: 11, c: "#ff3301" }] })).toBe(false);
    expect(sameTextGen(a, gen())).toBe(false);
  });
});
