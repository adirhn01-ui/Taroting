// The styled-text layout (0.9.5) with an injected measurer whose widths and
// font boxes differ per font, so a unit measured in the wrong font, a row
// height taken from the wrong piece or a paint boundary off by one character
// each moves a number:
//   Arial      0.5 x size per UTF-16 unit, ascent 0.91, descent 0.21
//   Georgia    0.62,                       0.89,        0.25
//   library    0.7,                        0.93,        0.22  (alias "tf-…")

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../fonts", async () => (await import("./fonts-fake.test-util")).fakeFonts);

const { layoutStyledText, measureStyledText, paintStyledText, plainDelta } = await import("./styled-text");
import type { TextMeasurer } from "./styled-text";
import type { Generator, PdfTextRun } from "../../core/types";

type TextGen = Extract<Generator, { type: "text" }>;

const specOf = (font: string): { k: number; asc: number; desc: number } => {
  if (font.includes("tf-")) return { k: 0.7, asc: 0.93, desc: 0.22 };
  if (font.includes("Georgia")) return { k: 0.62, asc: 0.89, desc: 0.25 };
  return { k: 0.5, asc: 0.91, desc: 0.21 };
};
const pxOf = (font: string): number => Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]);

function measurer(): TextMeasurer & { widthCalls: [string, string][] } {
  const widthCalls: [string, string][] = [];
  return {
    widthCalls,
    width(font, text) {
      widthCalls.push([font, text]);
      return text.length * specOf(font).k * pxOf(font);
    },
    metrics(font) {
      const s = specOf(font);
      const px = pxOf(font);
      return { asc: s.asc * px, desc: s.desc * px, mid: 0.31 * px };
    },
  };
}

const TEXT = "A\u{1F600}bc de\nFég hij";
const RUN1: PdfTextRun = { s: 1, e: 5, size: 64, c: "#aa5500" };
const RUN2: PdfTextRun = { s: 9, e: 13, font: "Georgia", fontId: "lib:Test Sans", bold: true };
const gen = (over: Partial<TextGen> = {}): TextGen => ({
  type: "text",
  text: TEXT,
  fontFamily: "Arial",
  sizePx: 40,
  color: "#112233",
  bold: false,
  italic: true,
  runs: [RUN1, RUN2],
  ...over,
});

describe("layoutStyledText", () => {
  it("groups units by font, places them, and sizes rows by rowMetrics", () => {
    const l = layoutStyledText(gen(), measurer());
    expect(l.rows).toHaveLength(2);
    const [r1, r2] = l.rows;
    expect(r1!.units.map((u) => [u.text, u.x, u.w, u.size])).toEqual([
      ["A", 0, 20, 40],
      ["\u{1F600}bc", 20, 128, 64],
      [" de", 148, 60, 40],
    ]);
    expect(r1!.units[1]!.paints).toEqual([{ x0: 20, x1: 148, color: "#aa5500" }]);
    // the 64 px piece decides both extremes: its own 1.25 line
    expect(r1!.height).toBe(80);
    expect(r1!.height).not.toBe(40 * 1.25);
    expect(r1!.baseline).toBeCloseTo(62.4, 9);
    expect(r2!.top).toBe(80);
    expect(r2!.units.map((u) => [u.text, u.x, u.w])).toEqual([
      ["Fég ", 0, 112],
      ["hij", 112, 60],
    ]);
    // the library piece's ascent (39.2) over the strut's descent (11)
    expect(r2!.height).toBeCloseTo(50.2, 9);
    expect(r2!.baseline).toBeCloseTo(39.2, 9);
    expect(l.width).toBe(208);
    expect(l.height).toBe(132);
    expect(measureStyledText(gen(), measurer())).toEqual({ width: 208, height: 132 });
  });

  it("a colour-only run is one unit with two paints and the plain row height", () => {
    const g = gen({ text: "Hello world", runs: [{ s: 6, e: 11, c: "#ff0000" }] });
    const l = layoutStyledText(g, measurer());
    expect(l.rows[0]!.units).toHaveLength(1);
    expect(l.rows[0]!.units[0]!.paints).toEqual([
      { x0: 0, x1: 120, color: "#112233" },
      { x0: 120, x1: 220, color: "#ff0000" },
    ]);
    expect(l.rows[0]!.height).toBe(50);
  });

  it("an empty row has the strut's height", () => {
    const l = layoutStyledText(gen({ text: "a\n\nb", runs: [{ s: 0, e: 1, size: 80 }] }), measurer());
    expect(l.rows.map((r) => r.height)).toEqual([100, 50, 50]);
    expect(l.rows[1]!.units).toEqual([]);
  });

  it("measures a merged unit with ONE width call", () => {
    const m = measurer();
    layoutStyledText(gen({ text: "AV", runs: [{ s: 1, e: 2, c: "#00ff00" }] }), m);
    expect(m.widthCalls.filter(([, t]) => t === "AV")).toHaveLength(1);
    expect(m.widthCalls.filter(([, t]) => t === "A")).toHaveLength(1);
  });
});

describe("measureText", () => {
  it("measures a styled text by its layout, a plain one as before", async () => {
    const { measureText } = await import("./generators");
    const g = gen({ text: "ab\ncd", runs: [{ s: 0, e: 2, size: 64 }] });
    // no DOM here: both use their size-based estimate; the 64 px row is taller
    expect(measureText(g)).toEqual(measureStyledText(g));
    expect(measureText(g).height).toBe(80 + 50);
    const plain = { ...g };
    delete plain.runs;
    expect(measureText(plain).height).toBe(100);
  });
});

describe("plainDelta", () => {
  it("moves the strut baseline onto the plain middle-baseline row", () => {
    // plain: 0.5 * 50 + 0.31 * 40 = 37.4; strut baseline 39
    expect(plainDelta(gen(), measurer())).toBeCloseTo(37.4 - 39, 9);
  });
});

describe("paintStyledText", () => {
  it("one fillText per one-colour unit, clipped fills for a multi-colour one", () => {
    const log: string[] = [];
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k] : (...a: unknown[]) => void log.push(`${k}(${a.map((x) => (typeof x === "number" ? Math.round(x * 100) / 100 : String(x))).join(",")})`)),
      set: (t, k: string, v) => {
        t[k] = v;
        if (k === "fillStyle" || k === "font") log.push(`${k}=${String(v)}`);
        return true;
      },
    });
    const l = layoutStyledText(gen({ text: "Hi yo", runs: [{ s: 3, e: 5, c: "#ff0000" }] }), measurer());
    paintStyledText(ctx as never, l, -1.5);
    // baseline 39 + delta -1.5
    expect(log).toEqual([
      "font=italic normal 40px Arial",
      "save()",
      "beginPath()",
      "rect(-1000000,-50,1000060,150)",
      "clip()",
      "fillStyle=#112233",
      "fillText(Hi yo,0,37.5)",
      "restore()",
      "save()",
      "beginPath()",
      "rect(60,-50,1000040,150)",
      "clip()",
      "fillStyle=#ff0000",
      "fillText(Hi yo,0,37.5)",
      "restore()",
    ]);
  });

  it("a unit with very many colours is measured and drawn slice by slice, in linear work", () => {
    // 20000 units in one font, 2000 colour runs alternating with the base colour
    const runs: PdfTextRun[] = [];
    for (let i = 0; i < 2000; i++) runs.push({ s: i * 10, e: i * 10 + 5, c: "#ff0000" });
    const text = "x".repeat(20_000);
    const m = measurer();
    const l = layoutStyledText(gen({ text, italic: false, runs }), m);
    const u = l.rows[0]!.units;
    expect(u).toHaveLength(1);
    expect(u[0]!.paints).toHaveLength(4000);
    // the whole unit once, then each slice once: about twice the length
    expect(m.widthCalls.reduce((n, [, t]) => n + t.length, 0)).toBeLessThanOrEqual(2 * text.length + 4);
    expect(u[0]!.paints[1]).toEqual({ x0: 100, x1: 200, color: "#112233", text: "xxxxx" });
    let drawn = 0;
    let clips = 0;
    const ctx = {
      set font(_v: string) {},
      set fillStyle(_v: string) {},
      textAlign: "",
      textBaseline: "",
      save() {},
      restore() {},
      beginPath() {},
      rect() {},
      clip() {
        clips++;
      },
      fillText(t: string) {
        drawn += t.length;
      },
    };
    paintStyledText(ctx as never, l, 0);
    expect(drawn).toBe(text.length);
    expect(clips).toBe(0);
  });
});


/* ------------------------------------------------------------------ */
/* 0.9.6: the video stage's DOM text, and the export's picture          */
/* ------------------------------------------------------------------ */

const { fillTextBox, renderStyledDom, rasterStyledText } = await import("./styled-text");
const { cssFont } = await import("./generators");
const { genSegments, styleGen } = await import("../../core/gen-text-runs");
const { fontsState, flush } = await import("./fonts-fake.test-util");
const fonts = await import("../../fonts");
const { FakeDomEl, fakeDomDocument } = await import("../playback/test-fakes");
type DomEl = InstanceType<typeof FakeDomEl>;

/** What a filled box shows: per row its height and strut font, per span its
 *  text, colour and font. */
const rowsOf = (el: DomEl) =>
  el.children.map((div) => ({
    h: div.style.height,
    font: div.style.font,
    spans: div.children.map((s) => [s.textContent, s.style.color, s.style.font]),
  }));

const A40 = "normal normal 40px/1.25 Arial";
const A40B = "normal bold 40px/1.25 Arial";
/** Captured from renderStyledDom before its segment walk became linear. */
const PIN = [
  { h: "50px", font: A40, spans: [["ab ", "#112233", A40], ["cd", "#ff0000", A40]] },
  { h: "50px", font: A40, spans: [["e", "#ff0000", A40], ["f", "#112233", A40B]] },
  { h: "50px", font: A40, spans: [] },
  { h: "50px", font: A40, spans: [["gh", "#112233", A40B], [" ", "#112233", A40], ["ij", "#00ff00", A40]] },
];

describe("renderStyledDom", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("lays rows and spans out exactly as before the linear walk (output pin)", () => {
    vi.stubGlobal("document", fakeDomDocument().doc);
    const el = new FakeDomEl();
    // four rows, the third empty; runs cross row boundaries both ways
    const g = gen({
      text: "ab cd\nef\n\ngh ij",
      italic: false,
      runs: [
        { s: 3, e: 7, c: "#ff0000" },
        { s: 7, e: 12, bold: true },
        { s: 13, e: 15, c: "#00ff00" },
      ],
    });
    renderStyledDom(el as unknown as HTMLElement, g, measurer());
    expect(rowsOf(el)).toEqual(PIN);
  });
});

describe("fillTextBox", () => {
  let d: ReturnType<typeof fakeDomDocument>;
  const made = (tag: string): number => d.created.filter((t) => t === tag).length;
  beforeEach(() => {
    fontsState.reset();
    d = fakeDomDocument();
    vi.stubGlobal("document", d.doc);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("gives a plain text exactly textContent: nothing created, no font call", () => {
    const ready = vi.spyOn(fonts, "fontsReady");
    const el = new FakeDomEl();
    fillTextBox(el as unknown as HTMLElement, gen({ text: "Plain\ntext", runs: undefined }));
    expect(el.textContent).toBe("Plain\ntext");
    expect(el.childNodes).toHaveLength(1);
    expect(el.replaceChildrenCalls + el.appendChildCalls).toBe(0);
    expect(d.created).toEqual([]);
    expect(fontsState.ensureCalls).toEqual([]);
    expect(ready).not.toHaveBeenCalled();
  });

  it("gives a styled text one row per line and one span per style", () => {
    const el = new FakeDomEl();
    const g = gen({ text: "Hello world", italic: false, runs: [{ s: 6, e: 11, c: "#ff3300" }] });
    fillTextBox(el as unknown as HTMLElement, g);
    expect(el.children).toHaveLength(1);
    const spans = el.children[0]!.children;
    expect(spans.map((s) => s.textContent)).toEqual(["Hello ", "world"]);
    expect(spans[1]!.style.color).toBe("#ff3300");
    expect(spans[1]!.style.font).toBe(cssFont(styleGen(genSegments(g)[1]!.style)));
    expect(spans[0]!.style.color).toBe("#112233");
    expect([made("div"), made("span")]).toEqual([1, 2]);
    // legacy fonts only: nothing to load
    expect(fontsState.ensureCalls).toEqual([]);
  });

  it("lays the rows out once more when a part's font arrives", async () => {
    fontsState.late = true;
    const el = new FakeDomEl();
    const g = gen({ text: "Hello world", italic: false, runs: [{ s: 6, e: 11, font: "Arial", fontId: "lib:Late" }] });
    fillTextBox(el as unknown as HTMLElement, g);
    expect(fontsState.ensureCalls).toHaveLength(1);
    expect(el.replaceChildrenCalls).toBe(1);
    fontsState.release();
    await flush();
    expect(el.replaceChildrenCalls).toBe(2);
    expect(made("div")).toBe(2);
    expect(el.children[0]!.children.map((s) => s.textContent)).toEqual(["Hello ", "world"]);
  });

  it("never overwrites a box refilled before the font arrived", async () => {
    fontsState.late = true;
    const el = new FakeDomEl();
    const g = gen({ text: "Hello world", italic: false, runs: [{ s: 6, e: 11, font: "Arial", fontId: "lib:Late" }] });
    fillTextBox(el as unknown as HTMLElement, g);
    fillTextBox(el as unknown as HTMLElement, gen({ text: "Plain", runs: undefined }));
    fontsState.release();
    await flush();
    expect(el.textContent).toBe("Plain");
    expect(el.children).toEqual([]);
    expect(el.replaceChildrenCalls).toBe(1);
    expect(made("div")).toBe(1);
  });

  it("draws a right-to-left text with runs plain", () => {
    const el = new FakeDomEl();
    fillTextBox(el as unknown as HTMLElement, gen({ text: "שלום world", runs: [{ s: 5, e: 10, c: "#ff3300" }] }));
    expect(el.textContent).toBe("שלום world");
    expect(d.created).toEqual([]);
    expect(el.replaceChildrenCalls).toBe(0);
  });
});

describe("rasterStyledText", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A canvas whose toBlob answers later, with a blob or with null. */
  function canvasDoc(blob: Blob | null): { canvas: () => Record<string, unknown> } {
    let made: Record<string, unknown> | null = null;
    vi.stubGlobal("document", {
      createElement(tag: string) {
        if (tag !== "canvas") throw new Error(tag);
        const ctx = new Proxy({} as Record<string, unknown>, {
          get: (t, k: string) => (k in t ? t[k] : () => {}),
          set: (t, k: string, v) => ((t[k] = v), true),
        });
        made = {
          width: 300,
          height: 150,
          getContext: () => ctx,
          toBlob: (cb: (b: Blob | null) => void) => setTimeout(() => cb(blob), 0),
        };
        return made;
      },
    });
    return { canvas: () => made! };
  }

  it("releases the canvas once the picture is encoded", async () => {
    const c = canvasDoc(new Blob(["png"]));
    const out = await rasterStyledText(gen({ text: "Hi yo", runs: [{ s: 3, e: 5, c: "#ff0000" }] }), 120, 50, measurer());
    expect(out).toBeInstanceOf(Blob);
    expect([c.canvas().width, c.canvas().height]).toEqual([0, 0]);
  });

  it("releases the canvas when encoding fails too", async () => {
    const c = canvasDoc(null);
    await expect(rasterStyledText(gen({ text: "Hi yo", runs: [{ s: 3, e: 5, c: "#ff0000" }] }), 120, 50, measurer())).rejects.toThrow(
      "The styled text could not be encoded.",
    );
    expect([c.canvas().width, c.canvas().height]).toEqual([0, 0]);
  });
});
