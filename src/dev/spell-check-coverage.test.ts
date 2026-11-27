// Guard: every box the user types content into follows Settings' "Check
// spelling" (0.9.6), and nothing else is spell-checked by accident. Content
// boxes are built from a <textarea> or a contenteditable element, so this
// walks the source for every place one is made and asks that each is
// classified: typed content calls applySpellCheck (core/spell-check.ts),
// anything else is read-only or sets spellcheck = false. A new text box that
// is in neither list fails here until someone decides which it is.
//
// <input> fields are not policed: almost all are numbers, sliders or
// switches, and every text-typed one (names, searches, the page number) sets
// spellcheck = false where it is made.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const slash = (p: string): string => p.replace(/\\/g, "/");

/** Every shipped TypeScript file under src/ (tests, test utilities, type
 *  declarations and the dev-only E2E folder left out), repo-relative. */
function sources(): string[] {
  return readdirSync(resolve(root, "src"), { recursive: true })
    .map((p) => `src/${slash(String(p))}`)
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".test-util.ts") && !p.endsWith(".d.ts"))
    .filter((p) => !p.startsWith("src/dev/"))
    .sort();
}

/** The code without its comments, so a comment that names a <textarea> is
 *  not a text box. Rough on purpose (a "//" inside a string cuts the rest of
 *  its line), which can only make the guard miss, never invent a match. */
function code(path: string): string {
  return readFileSync(resolve(root, path), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

const MAKES_TEXT_BOX =
  /createElement\(\s*["']textarea["']\s*\)|\bel\(\s*["']textarea["']|<textarea\b|setAttribute\(\s*["']contenteditable["']|contentEditable\s*=|contenteditable=/;
const SETS_FALSE = /spellcheck\s*=\s*(?:false\b|["']false["'])/;
const SETS_TRUE = /spellcheck\s*=\s*(?:true\b|["']true["'])/;

/** Boxes the user types content into: they follow the setting. */
const CONTENT = [
  "src/pdf/editor/marks/text.ts",
  "src/image/text/text-edit.ts",
  "src/editor/inspector/generated.ts",
  "src/editor/media/generators.ts",
];
/** Text boxes that are not content: read-only error details and copies. */
const NOT_CONTENT = ["src/ui/errors.ts"];

const FILES = sources();
const matching = FILES.filter((f) => MAKES_TEXT_BOX.test(code(f)));

describe("Check spelling covers every content box", () => {
  it("finds the files it walks (a broken walk must not pass quietly)", () => {
    expect(FILES.length).toBeGreaterThan(100);
    expect(FILES).toContain("src/core/spell-check.ts");
    // every listed file still makes a text box, so the lists cannot go stale
    for (const f of [...CONTENT, ...NOT_CONTENT]) expect(matching, f).toContain(f);
  });

  it("every file that makes a textarea or a contenteditable is classified", () => {
    const unclassified = matching.filter((f) => !CONTENT.includes(f) && !NOT_CONTENT.includes(f));
    expect(
      unclassified,
      "classify it: typed content calls applySpellCheck, anything else sets spellcheck = false",
    ).toEqual([]);
  });

  it("typed content calls applySpellCheck and never turns the checker off itself", () => {
    for (const f of CONTENT) {
      const c = code(f);
      expect(c.includes("applySpellCheck("), `${f} calls applySpellCheck`).toBe(true);
      expect(SETS_FALSE.test(c), `${f} sets spellcheck = false`).toBe(false);
    }
  });

  it("the read-only boxes stay read-only", () => {
    for (const f of NOT_CONTENT) expect(code(f).includes("readOnly = true"), f).toBe(true);
  });

  it("Fill forms fields follow the setting through their layer", () => {
    expect(code("src/pdf/view/strip.ts").includes("applySpellCheck(")).toBe(true);
  });

  it("only core/spell-check.ts turns the checker on", () => {
    const on = FILES.filter((f) => f !== "src/core/spell-check.ts" && SETS_TRUE.test(code(f)));
    expect(on).toEqual([]);
  });
});
