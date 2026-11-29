// The side-panel handles shared by the video, image and PDF editors: the
// markup they build, how a handle is painted for its panel's state, what a
// press does to focus, and the stylesheet's own guarantees (zero-width slot,
// the 12 x 48 hit area, always faintly visible, the z rung). Node only: a
// small fake element stands in for the DOM.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindPanelHandle, paintPanelHandle, panelEdge, panelEdgeHtml } from "./panel-handle";

type Listener = (e: FakeEvent) => void;

class FakeEvent {
  defaultPrevented = false;
  constructor(
    readonly type: string,
    readonly detail = 0,
  ) {}
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

class El {
  tagName: string;
  id = "";
  type = "";
  title = "";
  className = "";
  childNodes: El[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  blurs = 0;
  private cls = new Set<string>();
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get classList() {
    const self = this;
    return {
      contains: (c: string) => self.cls.has(c),
      toggle(c: string, force?: boolean): boolean {
        const on = force ?? !self.cls.has(c);
        if (on) self.cls.add(c);
        else self.cls.delete(c);
        return on;
      },
    };
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(c: El): El {
    this.childNodes.push(c);
    return c;
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  fire(type: string, detail = 0): FakeEvent {
    const e = new FakeEvent(type, detail);
    for (const fn of this.listeners.get(type) ?? []) fn(e);
    return e;
  }
  blur(): void {
    this.blurs++;
  }
}

const btn = (): HTMLButtonElement => new El("button") as unknown as HTMLButtonElement;
const fake = (b: HTMLButtonElement): El => b as unknown as El;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("paintPanelHandle", () => {
  it("names the action and the live chord, and marks a closed panel", () => {
    const b = btn();
    paintPanelHandle(b, true, "pages", "F4");
    expect(b.getAttribute("aria-pressed")).toBe("true");
    expect(b.getAttribute("aria-label")).toBe("Hide pages");
    expect(b.title).toBe("Hide pages (F4)");
    expect(b.classList.contains("panel-handle--closed")).toBe(false);

    paintPanelHandle(b, false, "pages", "F4");
    expect(b.getAttribute("aria-pressed")).toBe("false");
    expect(b.getAttribute("aria-label")).toBe("Show pages");
    expect(b.title).toBe("Show pages (F4)");
    expect(b.classList.contains("panel-handle--closed")).toBe(true);

    // an unbound action: the label alone, no empty brackets
    paintPanelHandle(b, false, "pages", "");
    expect(b.title).toBe("Show pages");

    // opening again takes the closed mark off
    paintPanelHandle(b, true, "properties", "Shift+F4");
    expect(b.title).toBe("Hide properties (Shift+F4)");
    expect(b.classList.contains("panel-handle--closed")).toBe(false);
  });
});

describe("panelEdgeHtml", () => {
  it("is the slot and its handle, with no style attribute", () => {
    const html = panelEdgeHtml({ side: "right", id: "imged-insp-toggle", controls: "imged-inspector" });
    expect(html).toBe(
      `<div class="panel-edge panel-edge--right">` +
        `<button type="button" class="panel-handle panel-handle--right" id="imged-insp-toggle" aria-controls="imged-inspector" aria-pressed="true"></button>` +
        `</div>`,
    );
    expect(html).not.toContain("style=");
    expect(panelEdgeHtml({ side: "left", id: "ed-media-toggle", controls: "ed-media" })).toContain(
      `class="panel-handle panel-handle--left" id="ed-media-toggle" aria-controls="ed-media"`,
    );
  });

  it("refuses anything but an editor's own id constants", () => {
    const evil = 'x" onclick="y';
    expect(() => panelEdgeHtml({ side: "left", id: evil, controls: "pdfed-pages" })).toThrow();
    expect(() => panelEdgeHtml({ side: "left", id: "pdfed-rail-toggle", controls: evil })).toThrow();
    expect(() => panelEdgeHtml({ side: "left", id: "", controls: "pdfed-pages" })).toThrow();
    expect(() => panelEdgeHtml({ side: "left", id: "Pdfed", controls: "pdfed-pages" })).toThrow();
    expect(() => panelEdgeHtml({ side: "top" as never, id: "pdfed-rail-toggle", controls: "pdfed-pages" })).toThrow();
    expect(() => panelEdge({ side: "right", id: evil, controls: "pdfed-inspector" })).toThrow();
  });
});

describe("panelEdge", () => {
  it("builds the same slot and handle as nodes", () => {
    vi.stubGlobal("document", { createElement: (tag: string) => new El(tag) });
    const { slot, handle } = panelEdge({ side: "left", id: "pdfed-rail-toggle", controls: "pdfed-pages" });
    const s = slot as unknown as El;
    const h = fake(handle);
    expect(s.tagName).toBe("DIV");
    expect(s.className).toBe("panel-edge panel-edge--left");
    expect(s.childNodes).toEqual([h]);
    expect(h.tagName).toBe("BUTTON");
    expect(h.type).toBe("button");
    expect(h.className).toBe("panel-handle panel-handle--left");
    expect(h.id).toBe("pdfed-rail-toggle");
    expect(h.getAttribute("aria-controls")).toBe("pdfed-pages");
    expect(h.getAttribute("aria-pressed")).toBe("true");
    expect(h.attrs.has("style")).toBe(false);
  });
});

describe("bindPanelHandle", () => {
  it("a press never takes focus; a pointer click toggles then blurs; a keyboard press keeps focus", () => {
    const b = btn();
    const order: string[] = [];
    const f = fake(b);
    f.blur = () => {
      f.blurs++;
      order.push("blur");
    };
    bindPanelHandle(b, () => order.push("toggle"));
    expect(f.fire("mousedown").defaultPrevented).toBe(true);
    f.fire("click", 1);
    expect(order).toEqual(["toggle", "blur"]);
    f.fire("click", 0);
    expect(order).toEqual(["toggle", "blur", "toggle"]);
    expect(f.blurs).toBe(1);
  });

  it("a pointer click leaves the handle unfocused even when the toggle hands focus to it", () => {
    const b = btn();
    const f = fake(b);
    let focused = false;
    f.blur = () => {
      f.blurs++;
      focused = false;
    };
    // What an editor's toggle does when focus was inside the panel it closes.
    bindPanelHandle(b, () => {
      focused = true;
    });
    f.fire("click", 1);
    expect(focused).toBe(false);
    // A keyboard press keeps the focus the toggle gave.
    f.fire("click", 0);
    expect(focused).toBe(true);
  });
});

/* ---------------- the stylesheet ---------------- */

const here = dirname(fileURLToPath(import.meta.url));
const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, "");
const css = stripComments(readFileSync(resolve(here, "panel-handle.css"), "utf8"));
const tokens = stripComments(readFileSync(resolve(here, "../style/tokens.css"), "utf8"));

/** Every rule as [selector list, declarations]. panel-handle.css is flat. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1]!.split(",").map((s) => s.trim()),
  body: m[2]!,
}));

/** The value declared for `prop` by the rule naming exactly `selector`. */
function decl(selector: string, prop: string): string | undefined {
  let found: string | undefined;
  for (const r of rules) {
    if (!r.selectors.includes(selector)) continue;
    const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(r.body);
    if (m) found = m[1]!.trim();
  }
  return found;
}

function zToken(name: string): number {
  const m = new RegExp(`--${name}\\s*:\\s*(\\d+)\\s*;`).exec(tokens);
  if (!m) throw new Error(`no --${name} in tokens.css`);
  return Number(m[1]);
}

describe("panel-handle.css", () => {
  it("is flat (the rule reader below sees every rule)", () => {
    expect(css).not.toMatch(/@media|@supports/);
  });

  it("the slot takes no width and stacks on the handle rung", () => {
    expect(decl(".panel-edge", "width")).toBe("0");
    expect(decl(".panel-edge", "flex")).toBe("none");
    expect(decl(".panel-edge", "z-index")).toBe("var(--z-panel-handle)");
  });

  it("the hit area is 12 x 48, centred on its top", () => {
    expect(decl(".panel-handle", "width")).toBe("12px");
    expect(decl(".panel-handle", "height")).toBe("48px");
    expect(decl(".panel-handle", "margin")).toBe("-24px 0 0");
    expect(decl(".panel-handle", "position")).toBe("absolute");
  });

  it("the right handle keeps clear of a gutter its editor names", () => {
    expect(decl(".panel-handle--right", "right")).toBe("var(--panel-handle-gutter, 0px)");
    expect(decl(".panel-handle--left", "left")).toBe("0");
  });

  it("is always faintly visible, brighter on hover, never hover-only", () => {
    expect(decl(".panel-handle::before", "opacity")).toBe("0.5");
    expect(decl(".panel-handle--closed::before", "opacity")).toBe("0.7");
    expect(decl(".panel-handle:hover::before", "opacity")).toBe("1");
    expect(decl(".panel-handle:focus-visible::before", "opacity")).toBe("1");
    for (const r of rules) {
      if (!r.selectors.some((s) => s.includes(":hover"))) continue;
      expect(r.body).not.toMatch(/(?:^|;)\s*(display|visibility)\s*:/);
    }
    for (const sel of [".panel-edge", ".panel-handle", ".panel-handle::before"]) {
      expect(decl(sel, "display")).not.toBe("none");
      expect(decl(sel, "visibility")).toBeUndefined();
    }
  });

  it("sits above the stage overlays and under every float", () => {
    const z = zToken("z-panel-handle");
    expect(z).toBeGreaterThan(zToken("z-stage-overlay"));
    expect(z).toBeGreaterThan(zToken("z-stage-status"));
    expect(z).toBeLessThan(zToken("z-editor-chrome"));
  });
});
