// Which rows the viewer's More menu offers for which file, and the
// desktop-background list kept equal to the backend's.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_EXTENSIONS, ROW_LABEL, fileRows } from "./file-menu";

const labels = (path: string): string[] => fileRows(path).map((r) => ROW_LABEL[r]);

describe("fileRows", () => {
  // One file per kind, each with its own extension, so a rule keyed on the
  // wrong thing (the kind instead of the extension, or the case) shows up.
  const cases: [what: string, path: string, rows: string[]][] = [
    [
      "a PNG picture",
      "C:\\pics\\a.png",
      ["Copy", "Copy file path", "Open as project", "Show in folder", "Set as desktop background", "Delete"],
    ],
    ["a WebP picture (not a background type)", "C:\\pics\\b.webp", ["Copy", "Copy file path", "Open as project", "Show in folder", "Delete"]],
    ["a video", "D:\\clips\\c.mkv", ["Copy file path", "Open as project", "Show in folder", "Delete"]],
    ["a PDF", "E:\\docs\\d.pdf", ["Copy file path", "Open as project", "Show in folder", "Delete"]],
    ["an audio file", "F:\\music\\e.flac", ["Copy file path", "Open as project", "Show in folder", "Delete"]],
    [
      "an upper-case JPG",
      "G:\\DCIM\\IMG_0001.JPG",
      ["Copy", "Copy file path", "Open as project", "Show in folder", "Set as desktop background", "Delete"],
    ],
    [
      "a GIF (a picture, and a background type)",
      "H:\\fun\\f.gif",
      ["Copy", "Copy file path", "Open as project", "Show in folder", "Set as desktop background", "Delete"],
    ],
  ];
  for (const [what, path, rows] of cases) {
    it(`${what}: ${rows.length} rows in order`, () => expect(labels(path)).toEqual(rows));
  }

  it("never offers Open with", () => {
    for (const [, path] of cases) expect(labels(path).some((l) => /open with/i.test(l))).toBe(false);
  });
});

describe("BACKGROUND_EXTENSIONS", () => {
  it("is exactly the backend's list (src-tauri/src/file_actions.rs)", () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const rust = readFileSync(resolve(root, "src-tauri/src/file_actions.rs"), "utf8");
    const line = rust.match(/^pub const BACKGROUND_EXTENSIONS: \[&str; (\d+)\] = \[([^\]]*)\];$/m);
    expect(line, "the constant's line in file_actions.rs").not.toBeNull();
    const theirs = [...line![2]!.matchAll(/"([^"]*)"/g)].map((x) => x[1]);
    expect(Number(line![1])).toBe(theirs.length);
    expect(theirs).toEqual([...BACKGROUND_EXTENSIONS]);
    expect(BACKGROUND_EXTENSIONS).toEqual(["jpg", "jpeg", "jpe", "jfif", "png", "bmp", "dib", "gif", "tif", "tiff"]);
  });
});
