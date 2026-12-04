// Guard: the image editor (src/image/**) is its own lazy chunk that nothing
// prefetches, so a user who never opens an image project never loads it. Every
// other module reaches it ONLY through `mountEditor`'s dynamic import — one
// static import from Home, the boot module or any shared helper would pull the
// whole image editor into startup (or into the prefetched editor chunk)
// without any test going red. The E2E checks the loaded chunks; this catches
// the import before a build is needed, and it sweeps the whole tree rather
// than a list of files someone has to remember to extend.

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string): string => readFileSync(resolve(root, rel), "utf8");

/** Any specifier into src/image ("./image/…" from src, "../image/…" from a
 *  sibling folder), static or dynamic. "../core/image-project" is not one. */
const ANY_IMAGE_IMPORT = /["'](?:\.\.?\/)+image\//;
/** A static `import … from "…/image/…"` (a type-only `typeof import()` is not one). */
const STATIC_IMAGE_IMPORT = /^\s*import\b[^;]*?from\s+["'](?:\.\.?\/)+image\//m;
/** The one door in. */
const DISPATCH = "src/editor/editor.ts";
/** The PDF editor's chunk (src/pdf/**) draws ink with the image editor's own
 *  primitives, so a mark looks the same in both editors and in the PDF export.
 *  It may import THESE leaf modules and nothing else under src/image — none of
 *  them reaches the editor (checked below), so Vite puts them in a small
 *  shared chunk and opening a PDF never loads the image editor. */
const SHARED_WITH_PDF: ReadonlySet<string> = new Set([
  "src/image/strokes.ts",
  "src/image/icons.ts",
  "src/image/ink/outline.ts",
  "src/image/ink/input.ts",
  "src/image/ink/paint.ts",
  "src/image/ink/shapes.ts",
  "src/image/ink/grain.ts",
  "src/image/ink/eraser.ts",
  "src/image/ink/sizes.ts",
  "src/image/ink/brush.ts",
  "src/image/ink/ink-cursor.ts",
  "src/image/ink/ink-panel.ts",
  "src/image/ink/brush-sample.ts",
  "src/image/ink/cut-gesture.ts",
  "src/image/ink/cut-shape-panel.ts",
]);
/** Every VALUE import specifier in `src` (type-only imports are erased). */
function valueImports(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^\s*import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) out.push(m[1]!);
  return out;
}
/** Every specifier a module loads STATICALLY: `import … from`, a re-export
 *  (`export … from`, `export * from`, `export * as n from`) and a bare
 *  side-effect `import "…"`. Type-only forms (`import type`, `export type`)
 *  are erased and not counted. Pinned by its own self-check below. */
function staticSpecifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+["']([^"']+)["']/gm)) out.push(m[1]!);
  for (const m of src.matchAll(/^\s*import\s*["']([^"']+)["']/gm)) out.push(m[1]!);
  return out;
}
const DYNAMIC_IMPORT = /import\(\s*["']([^"']+)["']\s*\)/g;
/** "src/…/x.ts" for a relative specifier from `file`, else null. */
function resolveRel(file: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const parts = file.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "..") parts.pop();
    else if (seg !== ".") parts.push(seg);
  }
  const p = parts.join("/");
  return p.endsWith(".ts") || p.endsWith(".css") || p.endsWith(".json") ? p : `${p}.ts`;
}

/** Every app source file outside the image chunk itself, as "src/…" paths.
 *  Tests and the dev harness are not shipped code, so they are left out. */
function appSources(): string[] {
  return readdirSync(resolve(root, "src"), { recursive: true })
    .map((p) => `src/${p.replace(/\\/g, "/")}`)
    .filter(
      (p) =>
        p.endsWith(".ts") &&
        !p.endsWith(".test.ts") &&
        !p.endsWith(".d.ts") &&
        !p.startsWith("src/image/") &&
        !p.startsWith("src/dev/"),
    );
}

describe("the image chunk boundary", () => {
  it("finds the files it is guarding", () => {
    const files = appSources();
    // A sweep that silently matched nothing would pass everything below.
    for (const must of ["src/main.ts", "src/home/home.ts", "src/core/open-media.ts", "src/core/image-project.ts", DISPATCH]) {
      expect(files, must).toContain(must);
    }
  });

  it("no app module imports the image editor, except the dispatch", () => {
    for (const file of appSources()) {
      if (file === DISPATCH || file.startsWith("src/pdf/")) continue;
      expect(read(file), file).not.toMatch(ANY_IMAGE_IMPORT);
    }
  });

  it("the PDF chunk imports only the shared ink primitives from src/image", () => {
    const pdfFiles = appSources().filter((f) => f.startsWith("src/pdf/"));
    for (const file of pdfFiles) {
      for (const spec of valueImports(read(file))) {
        const target = resolveRel(file, spec);
        if (target === null || !target.startsWith("src/image/")) continue;
        expect(SHARED_WITH_PDF.has(target), `${file} imports ${spec}`).toBe(true);
      }
    }
  });

  it("the shared ink primitives never reach the rest of the image editor", () => {
    for (const file of SHARED_WITH_PDF) {
      for (const spec of valueImports(read(file))) {
        const target = resolveRel(file, spec);
        if (target === null || !target.startsWith("src/image/")) continue;
        expect(SHARED_WITH_PDF.has(target) || target.endsWith(".css"), `${file} imports ${spec}`).toBe(true);
      }
    }
  });

  it("the import checker sees value imports and skips type-only ones", () => {
    const src = 'import type { A } from "../image/context";\nimport { b } from "../image/layers";\nconst c = await import("../image/image-editor");';
    expect(valueImports(src)).toEqual(["../image/layers", "../image/image-editor"]);
    expect(resolveRel("src/pdf/editor/x.ts", "../../image/ink/paint")).toBe("src/image/ink/paint.ts");
  });

  it("the dispatch reaches it only through the dynamic import", () => {
    const editor = read(DISPATCH);
    expect(editor).not.toMatch(STATIC_IMAGE_IMPORT);
    expect(editor).toContain('await import("../image/image-editor")');
  });
});

/** The image export's PDF builder (0.9.5): the ONE module under src/image
 *  that may use pdf-lib, reached only through render/export.ts's dynamic
 *  import, so pdf-lib is fetched on the first PDF export and never otherwise. */
const PDF_BUILDER = "src/image/render/export-pdf.ts";

describe("the image chunk's PDF export stays lazy", () => {
  const imageFiles = (): string[] =>
    readdirSync(resolve(root, "src/image"), { recursive: true })
      .map((p) => `src/image/${p.replace(/\\/g, "/")}`)
      .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts"));

  it("finds the files it is guarding", () => {
    const files = imageFiles();
    expect(files).toContain(PDF_BUILDER);
    expect(files).toContain("src/image/render/export.ts");
  });

  it("its static-import reader sees every form that loads a module, and no type-only one", () => {
    const src = [
      'import { a } from "./one";',
      'import b, {\n  c,\n} from "./two";',
      'export { d } from "./three";',
      'export * from "./four";',
      'export * as five from "./five";',
      'import "./six";',
      "import './seven';",
      'import type { T } from "./type-only";',
      'export type { U } from "./type-only-too";',
      'const later = import("./dynamic");',
    ].join("\n");
    expect(staticSpecifiers(src)).toEqual(["./one", "./two", "./three", "./four", "./five", "./six", "./seven"]);
    expect([...src.matchAll(DYNAMIC_IMPORT)].map((m) => m[1])).toEqual(["./dynamic"]);
  });

  it("only the builder imports pdf-lib, and nothing under src/image imports src/pdf", () => {
    for (const file of imageFiles()) {
      const src = read(file);
      const specs = [...staticSpecifiers(src), ...[...src.matchAll(DYNAMIC_IMPORT)].map((m) => m[1]!)];
      if (file !== PDF_BUILDER) expect(specs.filter((s) => s.startsWith("pdf-lib")), file).toEqual([]);
      for (const spec of specs) {
        const target = resolveRel(file, spec);
        expect(target !== null && target.startsWith("src/pdf/"), `${file} imports ${spec}`).toBe(false);
      }
    }
  });

  it("the builder is reached only through render/export.ts's dynamic import", () => {
    for (const file of imageFiles()) {
      const src = read(file);
      const statics = staticSpecifiers(src).map((s) => resolveRel(file, s));
      expect(statics, file).not.toContain(PDF_BUILDER);
      const dynamic = [...src.matchAll(DYNAMIC_IMPORT)].map((m) => resolveRel(file, m[1]!));
      if (file !== "src/image/render/export.ts") expect(dynamic, file).not.toContain(PDF_BUILDER);
    }
    expect(read("src/image/render/export.ts")).toContain('import("./export-pdf")');
  });
});

/** The modules the boot screen (Home) and the always-loaded shell pull in. */
const BOOT_PATH = [
  "src/main.ts",
  "src/home/home.ts",
  "src/core/open-media.ts",
  "src/core/app-close.ts",
  "src/core/session.ts",
  "src/core/ipc.ts",
  "src/core/types.ts",
  "src/core/diagnostics.ts",
];
/** A static import of a module that only a lazy screen needs. */
const staticImportOf = (mod: string): RegExp =>
  // String.raw: in a plain template literal "\s" collapses to "s" and the
  // pattern silently matches nothing.
  new RegExp(String.raw`^\s*import\b[^;]*?from\s+["'](?:\.\.?\/)+(?:core\/)?${mod}["']`, "m");

describe("off the boot path", () => {
  // Startup parses only what Home needs. Photo/blank image-project creation
  // and the export run hold are used by lazy screens alone (open-media awaits
  // the former; both export dialogs import the latter), and one static import
  // from a boot module would put them back on every launch unnoticed.
  it("no boot module statically imports image-project, pdf-project, pdf-open, pdf-project-from, export-hold or the PDF chunk", () => {
    for (const f of BOOT_PATH) {
      const src = read(f);
      expect(src, f).not.toMatch(staticImportOf("image-project"));
      expect(src, f).not.toMatch(staticImportOf("pdf-project"));
      expect(src, f).not.toMatch(staticImportOf("pdf-open"));
      expect(src, f).not.toMatch(staticImportOf("pdf-project-from"));
      expect(src, f).not.toMatch(staticImportOf("export-hold"));
      expect(src, f).not.toMatch(/^\s*import\s+(?!type\b)[^;]*?from\s+["'](?:\.\.?\/)+pdf\//m);
    }
  });

  it("open-media reaches image-project only through the awaited dynamic import", () => {
    expect(read("src/core/open-media.ts")).toContain('await import("./image-project")');
  });

  // A PDF opened as a project costs the boot chunk one dynamic import: the
  // stat, the page count, the failure words and the project are all in the
  // lazy core/pdf-open, which Home's lazy pdf-project-from shares. open-media
  // fetching pdf.js or pdf-project itself (even lazily) means that body moved
  // back onto the boot path.
  it("open-media hands a PDF to the lazy pdf-open and holds none of its body", () => {
    const src = read("src/core/open-media.ts");
    expect(src).toContain('await import("./pdf-open")');
    expect(src).not.toMatch(/["'](?:\.\.\/)+pdf\//);
    expect(src).not.toMatch(/["']\.\/pdf-project["']/);
    expect(src).not.toContain("countPages");
  });

  it("Home reaches its PDF projects, picker included, only through pdf-project-from", () => {
    const src = read("src/home/home.ts");
    expect(src).toContain('await import("./pdf-project-from")');
    expect(src).not.toContain("pickPdfFiles");
    expect(src).not.toMatch(/["'](?:\.\.\/)+core\/pdf-open["']/);
  });
});

/** Every module `entry` loads STATICALLY, itself included, as "src/…" paths:
 *  relative specifiers only (packages are not walked), `<p>.ts` then
 *  `<p>/index.ts`, stylesheets and JSON counted but not read. */
function staticClosure(entry: string): Set<string> {
  const seen = new Set<string>();
  const exists = (rel: string): boolean => {
    try {
      readFileSync(resolve(root, rel));
      return true;
    } catch {
      return false;
    }
  };
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    if (file.endsWith(".css") || file.endsWith(".json")) return;
    for (const spec of staticSpecifiers(read(file))) {
      let target = resolveRel(file, spec);
      if (target === null) continue;
      if (!exists(target) && target.endsWith(".ts")) {
        const index = `${target.slice(0, -3)}/index.ts`;
        if (exists(index)) target = index;
      }
      if (exists(target)) walk(target);
    }
  };
  walk(entry);
  return seen;
}

/** Cut out (0.9.7): the drawing of pieces and spots, the cut model and the
 *  tool are lazy chunks of their own. A project without a cut, in an editor
 *  where Cut out is never picked, loads none of them. */
describe("Cut out stays out of the image editor's start", () => {
  const closure = staticClosure("src/image/image-editor.ts");

  it("the walker sees the editor's own modules (and walks into an index)", () => {
    // a walker that stopped at the entry would pass everything below
    expect(closure).toContain("src/image/layers.ts");
    expect(closure).toContain("src/image/render/cut-slot.ts");
    expect(closure).toContain("src/image/toolbar.ts");
    expect(closure).toContain("src/image/render/index.ts");
    // and the lazy halves, walked on their own, do reach what they need
    expect(staticClosure("src/image/render/cut-draw.ts")).toContain("src/core/cut-outline.ts");
    expect(staticClosure("src/image/cut/cut-tool.ts")).toContain("src/image/cut/cut-model.ts");
  });

  it("the editor's static closure holds no cut drawing, cut model or cut tool", () => {
    for (const lazy of ["src/image/render/cut-draw.ts", "src/image/cut/cut-model.ts", "src/image/cut/cut-tool.ts"]) {
      expect(closure.has(lazy), lazy).toBe(false);
    }
  });

  it("the editor reaches the tool only through its dynamic import", () => {
    const src = read("src/image/image-editor.ts");
    expect(src).toContain('import("./cut/cut-tool")');
    expect(src).not.toMatch(/^\s*import\s+(?!type\b)[^;]*?from\s+["']\.\/cut\/cut-tool["']/m);
  });
});

/** Elements (0.9.7): every piece cut is kept on a shelf. The list rules, the
 *  shelf and each editor's adapter load only when Cut out is picked: an
 *  editor where nobody cuts, and Home, load none of them. Nothing at start
 *  and nothing in an editor's own chunk names them except by `import()`. */
const ELEMENTS_CORE = "src/core/elements.ts";
const ELEMENTS_SHELF = "src/ui/elements-shelf.ts";
const ELEMENTS_PDF = "src/pdf/editor/marks/elements.ts";
const ELEMENTS_IMAGE = "src/image/cut/elements.ts";
const ELEMENTS_LAZY = [ELEMENTS_CORE, ELEMENTS_SHELF, ELEMENTS_PDF, ELEMENTS_IMAGE] as const;
const ELEMENTS_ADAPTERS: ReadonlySet<string> = new Set([ELEMENTS_PDF, ELEMENTS_IMAGE]);

describe("Elements stay lazy", () => {
  /** Where a project is opened from: the boot screen, the video editor (the
   *  prefetched editor chunk), the PDF editor and the image editor. */
  const ENTRIES = [...BOOT_PATH, DISPATCH, "src/pdf/editor/index.ts", "src/image/image-editor.ts"];
  const closures = new Map(ENTRIES.map((e) => [e, staticClosure(e)] as const));
  /** Every app module and the "src/…" files it loads statically. */
  const statics = (): [string, (string | null)[]][] =>
    readdirSync(resolve(root, "src"), { recursive: true })
      .map((p) => `src/${p.replace(/\\/g, "/")}`)
      .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts") && !p.startsWith("src/dev/"))
      .map((f) => [f, staticSpecifiers(read(f)).map((s) => resolveRel(f, s))]);

  it("finds the files it is guarding, and the walker reaches into each editor", () => {
    for (const f of ELEMENTS_LAZY) expect(() => read(f), f).not.toThrow();
    // a walker that stopped at the entry would pass everything below
    expect(closures.get("src/pdf/editor/index.ts")).toContain("src/pdf/editor/shell.ts");
    expect(closures.get("src/pdf/editor/index.ts")).toContain("src/pdf/editor/marks/controller.ts");
    expect(closures.get("src/image/image-editor.ts")).toContain("src/image/inspector.ts");
    expect(closures.get("src/main.ts")).toContain("src/core/session.ts");
    // and the lazy side, walked on its own, does reach the list rules and the shelf
    expect(staticClosure(ELEMENTS_PDF)).toContain(ELEMENTS_CORE);
    expect(staticClosure(ELEMENTS_PDF)).toContain(ELEMENTS_SHELF);
    expect(staticClosure(ELEMENTS_IMAGE)).toContain(ELEMENTS_CORE);
    expect(staticClosure(ELEMENTS_IMAGE)).toContain(ELEMENTS_SHELF);
  });

  it("no boot module and no editor loads an Elements module statically", () => {
    for (const [entry, closure] of closures) {
      for (const lazy of ELEMENTS_LAZY) expect(closure.has(lazy), `${entry} reaches ${lazy}`).toBe(false);
    }
  });

  it("the shelf and the list rules are loaded only by the lazy Cut out code", () => {
    for (const [file, targets] of statics()) {
      // the image cut tool is itself loaded only by import() (checked above)
      if (ELEMENTS_ADAPTERS.has(file) || file === "src/image/cut/cut-tool.ts") continue;
      expect(targets, file).not.toContain(ELEMENTS_SHELF);
      expect(targets, file).not.toContain(ELEMENTS_CORE);
    }
  });

  it("each editor reaches its adapter only through the Cut out code it loads lazily", () => {
    // PDF: the mark controller fetches it with the cut gesture
    expect(read("src/pdf/editor/marks/controller.ts")).toMatch(/import\(\s*["']\.\/elements["']\s*\)/);
    for (const [file, targets] of statics()) {
      // the image adapter may be loaded statically only by the lazy cut tool
      if (file !== "src/image/cut/cut-tool.ts") expect(targets, file).not.toContain(ELEMENTS_IMAGE);
      expect(targets, file).not.toContain(ELEMENTS_PDF);
    }
    expect(read("src/image/cut/cut-tool.ts")).toMatch(/["']\.\/elements["']/);
  });

  it("the list rules read only the types and the outline counts", () => {
    expect(staticSpecifiers(read(ELEMENTS_CORE)).sort()).toEqual(["./cut-shape", "./types"]);
  });

  it("the shelf knows nothing of PDFs or photos, and each adapter nothing of the other editor", () => {
    const shelf = [...staticClosure(ELEMENTS_SHELF)];
    expect(shelf.filter((f) => f.startsWith("src/pdf/") || f.startsWith("src/image/") || f.startsWith("src/core/"))).toEqual([]);
    // the image adapter: no PDF module, directly or through what it loads
    expect([...staticClosure(ELEMENTS_IMAGE)].filter((f) => f.startsWith("src/pdf/"))).toEqual([]);
    expect(valueImports(read(ELEMENTS_IMAGE)).map((s) => resolveRel(ELEMENTS_IMAGE, s)).filter((t) => t?.startsWith("src/pdf/"))).toEqual([]);
    // the PDF adapter: nothing of its own from src/image; what it loads
    // through the cut-out code stays inside the primitives shared with PDF
    expect(valueImports(read(ELEMENTS_PDF)).map((s) => resolveRel(ELEMENTS_PDF, s)).filter((t) => t?.startsWith("src/image/"))).toEqual([]);
    const reached = [...staticClosure(ELEMENTS_PDF)].filter((f) => f.startsWith("src/image/") && !f.endsWith(".css"));
    expect(reached.filter((f) => !SHARED_WITH_PDF.has(f))).toEqual([]);
  });
});
