// The PDF editor's right panel handle sits beside the page strip's scrollbar,
// never on it: the strip reserves its vertical scrollbar along that edge at
// all times (view.css `scrollbar-gutter: stable`), so the handle is inset by
// the scrollbar's width. The two numbers live in different stylesheets; this
// keeps them equal if either changes.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string): string => readFileSync(resolve(here, p), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The declarations of the rule whose selector list is exactly `selector`. */
function body(css: string, selector: string): string {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1]!.split(",").some((s) => s.trim() === selector)) return m[2]!;
  }
  throw new Error(`no rule for ${selector}`);
}

function px(decls: string, prop: string): number {
  const m = new RegExp(`(?:^|;)\\s*${prop.replace(/[-]/g, "\\-")}\\s*:\\s*(\\d+(?:\\.\\d+)?)px\\s*(?:;|$)`).exec(decls);
  if (!m) throw new Error(`no ${prop} in px`);
  return Number(m[1]);
}

describe("the PDF editor's right panel handle", () => {
  it("is inset by exactly the strip's scrollbar width", () => {
    const gutter = px(body(read("editor.css"), ".pdfed .panel-edge--right"), "--panel-handle-gutter");
    const scrollbar = px(body(read("../../style/base.css"), "::-webkit-scrollbar"), "width");
    expect(gutter).toBe(scrollbar);
    expect(gutter).toBeGreaterThan(0);
  });

  it("the strip still reserves that scrollbar along the edge", () => {
    expect(body(read("../view/view.css"), ".pdfv")).toMatch(/scrollbar-gutter\s*:\s*stable/);
  });

  it("the shared handle reads the gutter on its right side", () => {
    expect(body(read("../../ui/panel-handle.css"), ".panel-handle--right")).toMatch(
      /right\s*:\s*var\(--panel-handle-gutter,\s*0px\)/,
    );
  });
});
