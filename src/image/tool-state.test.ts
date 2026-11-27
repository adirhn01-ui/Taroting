import { describe, expect, it } from "vitest";
import { DEFAULT_TOOL_STATE, createToolStore, cssToSource, withTool } from "./tool-state";

describe("createToolStore", () => {
  it("starts from the defaults without sharing their nested objects", () => {
    const a = createToolStore();
    const b = createToolStore();
    expect(a.get()).toEqual(DEFAULT_TOOL_STATE);
    expect(a.get().colors).not.toBe(DEFAULT_TOOL_STATE.colors);
    expect(a.get().sizes).not.toBe(DEFAULT_TOOL_STATE.sizes);
    expect(a.get().colors).not.toBe(b.get().colors);
    a.get().sizes.pen = 99;
    expect(DEFAULT_TOOL_STATE.sizes.pen).toBe(4);
    expect(b.get().sizes.pen).toBe(4);
  });
});

describe("createToolStore(canvas) (0.9.6)", () => {
  it("scales the ink, eraser and shape start sizes to the canvas, never the text size", () => {
    const s = createToolStore(4032, 3024).get();
    expect(s.sizes).toEqual({ pen: 16, pencil: 12, marker: 72, eraser: 64, shape: 16, text: 32 });
    // a small canvas keeps the plain numbers
    expect(createToolStore(800, 600).get().sizes).toEqual(DEFAULT_TOOL_STATE.sizes);
    // the nested objects are the store's own
    const a = createToolStore(4032, 3024);
    a.get().opacity.pen = 0.1;
    a.get().pressure.pen = "off";
    expect(DEFAULT_TOOL_STATE.opacity.pen).toBe(1);
    expect(DEFAULT_TOOL_STATE.pressure.pen).toBe("size");
  });
});

describe("withTool", () => {
  it("picking a preset remembers it for the Brush button; another tool leaves it", () => {
    const s = createToolStore().get();
    const p = withTool(s, "pencil");
    expect([p.tool, p.brush]).toEqual(["pencil", "pencil"]);
    const e = withTool(p, "eraser");
    expect([e.tool, e.brush]).toEqual(["eraser", "pencil"]);
  });

  it("returns the state itself when nothing changes", () => {
    const s = createToolStore().get();
    expect(withTool(s, "select")).toBe(s);
    const pen = withTool(s, "pen");
    expect(withTool(pen, "pen")).toBe(pen);
    // a tool written without `brush` gets it on the next pick of the same preset
    const stale = { ...s, tool: "marker" as const };
    expect(withTool(stale, "marker").brush).toBe("marker");
  });
});

describe("cssToSource", () => {
  it("scales screen px by device px, then back through zoom and layer scale", () => {
    // Every factor distinct, so a swapped or dropped one lands elsewhere.
    expect(cssToSource(4, 1.5, 0.5, 0.25)).toBe(48);
    expect(cssToSource(10, 2, 4, 0.5)).toBe(10);
  });
});
