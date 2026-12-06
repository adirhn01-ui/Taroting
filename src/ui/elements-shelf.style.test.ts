// Three rules of the Elements shelf live only in its stylesheet, where no DOM
// test sees them: the remove x follows KEYBOARD focus (not the focus a mouse
// press leaves behind), the shelf rests in sight on the panel's bottom edge,
// and it may never be the flex item the panel shrinks. The in-app test proves
// the resting place on a real layout; this keeps the rules it depends on from
// being edited away.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(resolve(here, "elements-shelf.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

interface Rule {
  selectors: string[];
  body: string;
}
const rules: Rule[] = Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (m) => ({
  selectors: m[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " ")),
  body: m[2]!,
}));

/** The declarations of the rule whose selector list is exactly `selector`. */
function body(selector: string): string {
  const r = rules.find((x) => x.selectors.length === 1 && x.selectors[0] === selector);
  if (!r) throw new Error(`no rule for ${selector}`);
  return r.body;
}
const has = (decls: string, prop: string, value: string): boolean =>
  new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*${value.replace(/[()]/g, "\\$&")}\\s*(?:;|$)`).test(decls);

describe("the Elements shelf's stylesheet", () => {
  it("shows a tile's x on hover or keyboard focus, never on the focus a mouse press leaves", () => {
    const shows = rules.filter((r) => has(r.body, "opacity", "1") && r.selectors.some((s) => s.includes("elem-shelf__remove")));
    const selectors = shows.flatMap((r) => r.selectors).sort();
    expect(selectors).toEqual(
      [
        ".elem-shelf__tile:hover .elem-shelf__remove",
        ".elem-shelf__place:focus-visible + .elem-shelf__remove",
        ".elem-shelf__remove:focus-visible",
        // inside @media (hover: none): a touch screen has no hover
        ".elem-shelf__remove",
      ].sort(),
    );
    expect(css).not.toMatch(/:focus-within/);
    expect(css).not.toMatch(/:focus(?!-visible)/);
    expect(css).toMatch(/@media \(hover: none\)\s*\{\s*\.elem-shelf__remove\s*\{/);
  });

  it("the x is hidden by opacity, so Tab still reaches it", () => {
    const hidden = body(".elem-shelf__remove");
    expect(has(hidden, "opacity", "0")).toBe(true);
    expect(hidden).not.toMatch(/visibility|display/);
  });

  it("the shelf rests on the panel's bottom edge and cannot be shrunk to its title", () => {
    const shelf = body(".elem-shelf");
    expect(has(shelf, "position", "sticky")).toBe(true);
    expect(has(shelf, "bottom", "0")).toBe(true);
    expect(has(shelf, "flex", "none")).toBe(true);
    // over the settings that scroll behind it: it needs the panel's own colour
    expect(has(shelf, "background", "var(--bg-panel)")).toBe(true);
    expect(shelf).toMatch(/(?:^|;)\s*max-height\s*:\s*\d+vh\s*(?:;|$)/);
    expect(shelf).not.toMatch(/z-index/);
  });

  it("a long shelf scrolls its own tiles, with room for a tile's focus ring", () => {
    const grid = body(".elem-shelf__grid");
    expect(has(grid, "overflow-y", "auto")).toBe(true);
    expect(has(grid, "min-height", "0")).toBe(true);
    const pad = /(?:^|;)\s*padding\s*:\s*(\d+)px\s*(?:;|$)/.exec(grid);
    const margin = /(?:^|;)\s*margin\s*:\s*-(\d+)px\s*(?:;|$)/.exec(grid);
    expect(pad?.[1]).toBeDefined();
    // the margin takes the padding back, so the tiles stay where they were
    expect(margin?.[1]).toBe(pad![1]);
    // the ring is the outline's width plus its offset
    const ring = body(".elem-shelf__place:focus-visible");
    const width = Number(/outline\s*:\s*(\d+)px/.exec(ring)![1]);
    const offset = Number(/outline-offset\s*:\s*(\d+)px/.exec(ring)![1]);
    expect(Number(pad![1])).toBeGreaterThanOrEqual(width + offset);
  });
});
