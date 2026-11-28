// Guard: the in-app test report is keyed by block name, so two blocks with the
// same name share one slot and the later result hides the earlier one. Every
// `test("name", ...)` across src/dev/autotest*.ts must therefore be unique.
// The files are found by listing the folder, never from a hand-kept list.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const dir = dirname(fileURLToPath(import.meta.url));

const blockFiles = (): string[] =>
  readdirSync(dir).filter((f) => /^autotest.*\.ts$/.test(f) && !f.endsWith(".test.ts"));

/** Block names in a source text: the string literal right after `test(`. */
export function blockNames(src: string): string[] {
  const names: string[] = [];
  for (const m of src.matchAll(/\btest\(\s*["'`]([^"'`]+)["'`]/g)) names.push(m[1]!);
  return names;
}

/** Names used more than once, each with the files that use it. */
export function repeatedNames(files: ReadonlyArray<{ file: string; src: string }>): Map<string, string[]> {
  const where = new Map<string, string[]>();
  for (const { file, src } of files) {
    for (const name of blockNames(src)) where.set(name, [...(where.get(name) ?? []), file]);
  }
  return new Map([...where].filter(([, at]) => at.length > 1));
}

describe("in-app test block names", () => {
  it("finds the names and a repeat", () => {
    const a = `await test("one", async () => {}); await test(\n  "two", f);`;
    const b = `await test("two", g); /x/.test(v);`;
    expect(blockNames(a)).toEqual(["one", "two"]);
    expect([...repeatedNames([{ file: "a.ts", src: a }, { file: "b.ts", src: b }])]).toEqual([["two", ["a.ts", "b.ts"]]]);
  });

  it("uses every name once across the autotest files", () => {
    const files = blockFiles().map((file) => ({ file, src: readFileSync(resolve(dir, file), "utf8") }));
    expect(files.length).toBeGreaterThan(5);
    expect(files.reduce((n, f) => n + blockNames(f.src).length, 0)).toBeGreaterThan(100);
    expect(Object.fromEntries(repeatedNames(files))).toEqual({});
  });
});
