import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDom, settle, type FakeDocument, type FakeElement } from "../../editor/export/dialog-fake-dom";
import { Store } from "../../core/store";
import type { ProjectFile } from "../../core/types";
import { EXPORT_RUNNING_REASON } from "../../core/export-hold";
import { PdfExportError } from "../export/errors";
import type { PdfDoc, PdfEditorCtx } from "../types";

// The PDF export dialog on the export dialogs' fake DOM. The export pipeline,
// the page renderer, the chunked save and the backend are recorders; the
// dialog's own logic (validation, presets, the run hold, the result views)
// is real.

const h = vi.hoisted(() => ({
  toasts: [] as { kind: string; message: string }[],
  settingsWrites: [] as Record<string, unknown>[],
  onDisk: new Set<string>(),
  settings: { lastExportDir: null as string | null, defaultExportDir: null as string | null },
  exportCalls: [] as unknown[][],
  exportImpl: null as null | ((...a: unknown[]) => Promise<unknown>),
  renders: [] as { page: number; w: number; h: number; type: string; quality: number }[],
  saves: [] as { dest: unknown; format: string }[],
  navigations: [] as unknown[],
  leaves: [] as unknown[],
  created: [] as { name: string; info: unknown }[],
  savedProjects: [] as string[],
  begins: 0,
  // several pages: the order of render/save starts and ends, a renderer or
  // saver a test can hold or fail, the folder picker's answer, reveals
  log: [] as string[],
  renderImpl: null as null | ((page: number) => Promise<unknown>),
  saveImpl: null as null | ((path: string) => Promise<unknown>),
  pickedFolder: null as string | null,
  reveals: [] as string[],
  // the several-pages renderer: pages each open asked for, closes, the
  // one-page renderer's calls, a preparation a test can hold or fail
  opens: [] as number[][],
  closes: 0,
  singleRenders: 0,
  openImpl: null as null | ((signal?: AbortSignal) => Promise<void>),
}));

vi.mock("../../editor/export/export-ipc", () => ({
  pathExists: (p: string) => Promise.resolve(h.onDisk.has(p)),
  saveFileDialog: () => Promise.resolve(null),
  revealInExplorer: (p: string) => {
    h.reveals.push(p);
    return Promise.resolve();
  },
  setTaskbarProgress: () => Promise.resolve(),
  clearTaskbarProgress: () => Promise.resolve(),
}));
vi.mock("../export/export", () => ({
  exportPdf: (...args: unknown[]) => {
    h.exportCalls.push(args);
    if (h.exportImpl) return h.exportImpl(...args);
    return Promise.resolve({ path: args[2] as string, pages: 1, bytes: 10 });
  },
}));
vi.mock("./page-image", () => {
  const render = (req: { page: number; w: number; h: number; type: string; quality: number }): Promise<unknown> => {
    h.renders.push(req);
    if (h.renderImpl) {
      h.log.push(`render ${req.page}`);
      return h.renderImpl(req.page).then(() => {
        h.log.push(`rendered ${req.page}`);
        return { size: 4 };
      });
    }
    return Promise.resolve({ size: 4 });
  };
  return {
    renderPageImage: (_p: unknown, req: { page: number; w: number; h: number; type: string; quality: number }) => {
      h.singleRenders++;
      return render(req);
    },
    openPageImages: (_p: unknown, pages: readonly number[], signal?: AbortSignal) => {
      h.opens.push([...pages]);
      const ready = h.openImpl ? h.openImpl(signal) : Promise.resolve();
      return ready.then(() => ({
        render,
        close: () => {
          h.closes++;
          return Promise.resolve();
        },
      }));
    },
    saveImageBlob: (dest: { kind: string; path?: string }, format: string) => {
      h.saves.push({ dest, format });
      if (h.saveImpl) {
        h.log.push(`save ${dest.path}`);
        return h.saveImpl(dest.path!).then(() => {
          h.log.push(`saved ${dest.path}`);
          return { path: dest.path! };
        });
      }
      return Promise.resolve({ path: dest.kind === "user" ? dest.path : "C:\Docs\Taroting\Pasted images\Lease 1.png" });
    },
  };
});
vi.mock("../../core/ipc", () => ({
  appVersion: () => Promise.resolve("0.0.0"),
  describeError: (e: unknown) => String(e),
  errorDetail: (e: unknown) => {
    const o = e as { code?: unknown; message?: unknown } | null;
    return { code: typeof o?.code === "string" ? o.code : "", message: typeof o?.message === "string" ? o.message : String(e) };
  },
  onJobEvents: () => Promise.resolve(() => {}),
  pickFolder: () => Promise.resolve(h.pickedFolder),
  ipc: {
    pdfSaveBegin: () => {
      h.begins++;
      return Promise.resolve({ token: 1, path: "x" });
    },
    probeMedia: (path: string) => Promise.resolve({ path, kind: "image", width: 816, height: 1056 }),
    newProjectPath: (name: string) => Promise.resolve(`C:\\Docs\\Taroting\\${name}.trt`),
    saveProject: (path: string) => {
      h.savedProjects.push(path);
      return Promise.resolve({ modifiedAt: "" });
    },
  },
}));
vi.mock("../../core/image-project", () => ({
  createPhotoImageProject: (name: string, info: unknown) => {
    h.created.push({ name, info });
    return { name };
  },
}));
vi.mock("../../core/nav", () => ({ navigate: (r: unknown) => void h.navigations.push(r) }));
vi.mock("../../core/session", () => ({
  settingsStore: { get: () => h.settings },
  updateSettings: (patch: Record<string, unknown>) => {
    h.settingsWrites.push(patch);
    return Promise.resolve();
  },
  normalizeHexColor: (v: unknown, fb: string) => (typeof v === "string" ? v : fb),
  ProjectSession: class {},
}));
vi.mock("../../core/app-close", () => ({ registerCloseTask: () => () => {} }));
vi.mock("../../ui/icons", () => ({ icon: () => "" }));
vi.mock("../../ui/errors", () => ({
  detailPane: () => (globalThis as unknown as { document: FakeDocument }).document.createElement("div"),
  recentErrors: () => [],
  recordError: () => {},
}));
vi.mock("../../ui/toast", () => ({
  toast: {
    info: (message: string) => void h.toasts.push({ kind: "info", message }),
    error: (message: string) => void h.toasts.push({ kind: "error", message }),
    refuse: (message: string) => void h.toasts.push({ kind: "refuse", message }),
  },
}));

const dlg = await import("./export-dialog");
const {
  openPdfExportDialog,
  pageImageSize,
  describeExportFailure,
  PDF_EXPORT_MESSAGES,
  rangeOutside,
  PAGE_IMAGE_MAX_SIDE,
  defaultPdfFolder,
  preselectedSlots,
  tidyPageList,
} = dlg;
const { pageOutside, pagesBadPart, PAGES_EMPTY } = await import("./page-list");

let doc: FakeDocument;
let uninstall: () => void;

beforeEach(() => {
  ({ doc, uninstall } = installFakeDom());
  h.toasts = [];
  h.settingsWrites = [];
  h.onDisk = new Set(["E:\\Out"]);
  h.settings = { lastExportDir: "E:\\Out", defaultExportDir: null };
  h.exportCalls = [];
  h.exportImpl = null;
  h.renders = [];
  h.saves = [];
  h.navigations = [];
  h.leaves = [];
  h.created = [];
  h.savedProjects = [];
  h.begins = 0;
  h.log = [];
  h.renderImpl = null;
  h.saveImpl = null;
  h.pickedFolder = null;
  h.reveals = [];
  h.opens = [];
  h.closes = 0;
  h.singleRenders = 0;
  h.openImpl = null;
});
afterEach(() => {
  // closes a dialog a test left open (opening one closes the last)
  for (const c of [...doc.body.children]) c.remove();
  uninstall();
});

function project(): ProjectFile {
  return {
    schema: 4,
    kind: "pdf",
    app: "taroting",
    id: "p",
    name: "Lease",
    createdAt: "",
    modifiedAt: "",
    media: [{ id: "m1", kind: "image", path: "C:\\pics\\sig.png" }],
    timeline: { fps: { num: 30, den: 1 }, width: 1, height: 1, tracks: [] },
    export: {} as ProjectFile["export"],
    pdf: {
      sources: [{ id: "s1", path: "C:\\docs\\lease.pdf", size: 1, mtimeMs: 1, pages: 3 }],
      pages: [
        { id: "pg1", src: "s1", page: 0, rotate: 0 },
        { id: "pg2", src: "s1", page: 1, rotate: 90 },
        { id: "pg3", src: null, page: 0, rotate: 0, w: 300, h: 600 },
      ],
      annots: {},
      forms: {},
    },
  } as unknown as ProjectFile;
}

interface Opened {
  s: { project: ProjectFile; replaced: number; blockLeave: string | null; edits: boolean[] };
  $: (sel: string) => FakeElement;
  has: (sel: string) => boolean;
  overlays: (() => void)[];
}

function open(
  opts?: { pageSlot?: number; pageSlots?: readonly number[]; tab?: "pdf" | "image" },
  hasForms = true,
  pageInfo: (i: number) => Promise<{ w: number; h: number; rotate: 0 | 90 | 180 | 270 }> = async () => ({ w: 612, h: 792, rotate: 0 }),
  withSource = true,
): Opened {
  const s = {
    project: project(),
    blockLeave: null as string | null,
    replaced: 0,
    edits: [] as boolean[],
    replace(next: ProjectFile, o?: { edit?: boolean }) {
      this.project = next;
      this.replaced++;
      this.edits.push(o?.edit !== false);
    },
  };
  const docs = new Map<string, PdfDoc>([
    [
      "s1",
      {
        id: "s1",
        path: "C:\\docs\\lease.pdf",
        doc: {},
        numPages: 2,
        pageInfo,
        destroy: async () => {},
      },
    ],
  ]);
  if (!withSource) docs.clear();
  const overlays: (() => void)[] = [];
  const ctx = {
    session: s,
    view: { state: new Store({ zoom: 1, fit: null, current: 1, count: 3 }) },
    docs,
    hasForms: new Store(hasForms),
    leave: (to: unknown) => void h.leaves.push(to),
    registerOverlay: (c: () => void) => {
      overlays.push(c);
      return () => {
        const i = overlays.indexOf(c);
        if (i >= 0) overlays.splice(i, 1);
      };
    },
  } as unknown as PdfEditorCtx;
  openPdfExportDialog(ctx, opts);
  const backdrop = doc.body.children[doc.body.children.length - 1]!;
  return {
    s,
    overlays,
    has: (sel) => !!backdrop.querySelector(sel),
    $: (sel) => {
      const el = backdrop.querySelector(sel);
      if (!el) throw new Error(`no ${sel}`);
      return el;
    },
  };
}

/** PDF tab: Custom, then the page list typed. */
function pickList(d: Opened, list: string): void {
  d.$('[data-range="custom"]').click();
  d.$("#px-pages").typeText(list);
}

/* ---------------- pure helpers ---------------- */

describe("preselectedSlots and tidyPageList", () => {
  it("cleans the slots a caller passes: whole, inside the document, distinct, ascending", () => {
    expect(preselectedSlots({ pageSlots: [2, 0, 2] }, 3)).toEqual([0, 2]);
    expect(preselectedSlots({ pageSlots: [1.5, -1, 3, Number.NaN, "1" as never, 1] }, 3)).toEqual([1]);
    expect(preselectedSlots({ pageSlot: 1 }, 3)).toEqual([1]);
    expect(preselectedSlots({ pageSlot: 5 }, 3)).toEqual([]);
    // the list wins over the single slot, even an empty one
    expect(preselectedSlots({ pageSlot: 1, pageSlots: [0, 2] }, 3)).toEqual([0, 2]);
    expect(preselectedSlots({ pageSlot: 1, pageSlots: [] }, 3)).toEqual([]);
    expect(preselectedSlots(undefined, 3)).toEqual([]);
  });
  it("tidies a readable list into document order and leaves an unreadable one alone", () => {
    expect(tidyPageList("8-5, 3, 3", 8)).toBe("3, 5-8");
    expect(tidyPageList("3, 1-2", 3)).toBe("1-3");
    expect(tidyPageList("3, x", 3)).toBeNull();
    expect(tidyPageList("9", 3)).toBeNull();
    // still importable from the dialog, where it lived before
    expect(rangeOutside(1)).toBe("This document has only 1 page.");
  });
});

describe("pageImageSize", () => {
  it("is the page at 96 dpi times the scale, turned by the rotation", () => {
    expect(pageImageSize(612, 792, 0, 100)).toEqual({ w: 816, h: 1056, reduced: false });
    expect(pageImageSize(612, 792, 0, 200)).toEqual({ w: 1632, h: 2112, reduced: false });
    expect(pageImageSize(612, 792, 90, 100)).toEqual({ w: 1056, h: 816, reduced: false });
    expect(pageImageSize(612, 792, 450, 100)).toEqual({ w: 1056, h: 816, reduced: false });
  });
  it("caps the long side at 8000 px", () => {
    const s = pageImageSize(14400, 200, 0, 300);
    expect(s.reduced).toBe(true);
    expect(s.w).toBeLessThanOrEqual(PAGE_IMAGE_MAX_SIDE);
    expect(s.w).toBeGreaterThan(PAGE_IMAGE_MAX_SIDE - 2);
    expect(Math.abs(s.w / s.h - 14400 / 200)).toBeLessThan(1);
  });
  it("caps the area at the canvas limit (16 777 216 px)", () => {
    const s = pageImageSize(2000, 2000, 0, 300);
    expect(s.reduced).toBe(true);
    expect(s.w * s.h).toBeLessThanOrEqual(16_777_216);
    expect(s.w).toBe(s.h);
  });
});

describe("describeExportFailure", () => {
  it("keeps a PdfExportError's own message and falls back to the code's when it has none", () => {
    expect(describeExportFailure(new PdfExportError("source-missing", "lease.pdf is missing."))).toEqual({
      message: "lease.pdf is missing.",
      code: "source-missing",
    });
    for (const code of Object.keys(PDF_EXPORT_MESSAGES) as (keyof typeof PDF_EXPORT_MESSAGES)[]) {
      expect(describeExportFailure(new PdfExportError(code, ""))).toEqual({ message: PDF_EXPORT_MESSAGES[code], code });
    }
  });
  it("says the backend's write refusals plainly", () => {
    expect(describeExportFailure({ code: "bad_input", message: "refused" }).message).toMatch(/project's own files/);
    expect(describeExportFailure({ code: "other", message: "Disk full" }).message).toBe("Disk full");
  });
});

describe("defaultPdfFolder", () => {
  it("last export folder, else the default, else the first source's folder", () => {
    const p = project();
    expect(defaultPdfFolder({ lastExportDir: "E:\\A", defaultExportDir: "E:\\B" }, p)).toBe("E:\\A");
    expect(defaultPdfFolder({ lastExportDir: null, defaultExportDir: "E:\\B" } as never, p)).toBe("E:\\B");
    expect(defaultPdfFolder({ lastExportDir: null, defaultExportDir: null } as never, p)).toBe("C:\\docs");
  });
});

/* ---------------- the dialog: PDF ---------------- */

describe("PDF export", () => {
  it("exports all pages with the flags, through exportPdf, and remembers the folder", async () => {
    const d = open();
    expect(d.$("#px-name").value).toBe("Lease");
    d.$("#px-run").click();
    await settle();
    expect(h.exportCalls).toHaveLength(1);
    const [proj, opts, target, deps, io, onProgress] = h.exportCalls[0]!;
    expect(proj).toBe(d.s.project);
    expect(opts).toEqual({ flattenMarks: false, flattenForms: false, pages: undefined, signal: expect.any(AbortSignal) });
    // the dialog asks for pages by list only
    expect((opts as { range?: unknown }).range).toBeUndefined();
    expect(target).toBe("E:\\Out\\Lease.pdf");
    expect(deps).toBeUndefined();
    expect(typeof (io as { pdfSaveBegin?: unknown }).pdfSaveBegin).toBe("function");
    expect(typeof onProgress).toBe("function");
    expect(h.settingsWrites).toEqual([{ lastExportDir: "E:\\Out" }]);
    expect(d.has(".export-result__icon--ok")).toBe(true);
    // unchanged flags: nothing written to the project
    expect(d.s.replaced).toBe(0);
  });

  it("Custom: the typed list goes to exportPdf as its pages in document order", async () => {
    const d = open();
    pickList(d, "3, 1");
    d.$("#px-run").click();
    await settle();
    const opts = h.exportCalls[0]![1] as { pages?: unknown; range?: unknown };
    expect(opts.pages).toEqual([1, 3]);
    expect(opts.range).toBeUndefined();
  });

  it("Custom naming every page is the whole document", async () => {
    const d = open();
    pickList(d, "1-3");
    d.$("#px-run").click();
    await settle();
    expect(h.exportCalls).toHaveLength(1);
    expect((h.exportCalls[0]![1] as { pages?: unknown }).pages).toBeUndefined();
  });

  it("an unreadable list disables Export and says why; All pages needs no list", () => {
    const d = open();
    pickList(d, "3-9");
    expect(d.$("#px-run").disabled).toBe(true);
    expect(d.$("#px-note-range").hidden).toBe(false);
    expect(d.$("#px-note-range").textContent).toBe(pageOutside(9, 3));
    d.$("#px-pages").typeText("2, x");
    expect(d.$("#px-note-range").textContent).toBe(pagesBadPart("x"));
    d.$("#px-pages").typeText(" , ");
    expect(d.$("#px-note-range").textContent).toBe(PAGES_EMPTY);
    d.$('[data-range="all"]').click();
    expect(d.$("#px-run").disabled).toBe(false);
    expect(d.$("#px-note-range").hidden).toBe(true);
    expect(d.$("#px-range-row").classList.contains("export-row--hidden")).toBe(true);
    d.$('[data-range="custom"]').click();
    d.$("#px-pages").typeText("2-3");
    expect(d.$("#px-run").disabled).toBe(false);
    expect(d.$("#px-note-range").hidden).toBe(true);
  });

  it("leaving the field rewrites a readable list in its tidy form; an unreadable one stays as typed", () => {
    const d = open();
    pickList(d, "3, 1-2");
    expect(d.$("#px-pages").value).toBe("3, 1-2");
    d.$("#px-pages").dispatch("change");
    expect(d.$("#px-pages").value).toBe("1-3");
    d.$("#px-pages").typeText("3, x");
    d.$("#px-pages").dispatch("change");
    expect(d.$("#px-pages").value).toBe("3, x");
  });

  it("opened on rail slots preselects exactly those pages", async () => {
    const d = open({ pageSlots: [2, 0] });
    expect(d.$('[data-range="custom"]').classList.contains("btn--on")).toBe(true);
    expect(d.$('[data-range="all"]').classList.contains("btn--on")).toBe(false);
    expect(d.$("#px-range-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-pages").value).toBe("1, 3");
    d.$("#px-run").click();
    await settle();
    expect((h.exportCalls[0]![1] as { pages?: unknown }).pages).toEqual([1, 3]);
  });

  it("opened with a page slot preselects that one page", async () => {
    const d = open({ pageSlot: 1 });
    expect(d.$('[data-range="custom"]').classList.contains("btn--on")).toBe(true);
    expect(d.$("#px-pages").value).toBe("2");
    expect(d.$("#px-range-row").classList.contains("export-row--hidden")).toBe(false);
    d.$("#px-run").click();
    await settle();
    expect((h.exportCalls[0]![1] as { pages?: unknown }).pages).toEqual([2]);
  });

  it("Custom opened without slots holds the page on screen; the field is one plain text field", () => {
    const d = open();
    expect(d.$('[data-range="all"]').classList.contains("btn--on")).toBe(true);
    d.$('[data-range="custom"]').click();
    const f = d.$("#px-pages");
    expect(f.value).toBe("2"); // view.current = slot 1
    expect(f.getAttribute("type")).toBe("text");
    expect(f.getAttribute("spellcheck")).toBe("false");
    expect(f.getAttribute("placeholder")).toBe("1, 3, 5-8");
    expect(f.getAttribute("title")).toBe("Page numbers and ranges, separated by commas");
    expect(d.$('label[for="px-pages"]').textContent).toBe("Page numbers");
    expect(d.has("#px-from")).toBe(false);
    expect(d.has("#px-to")).toBe(false);
    expect(d.has('[data-range="range"]')).toBe(false);
  });

  it("neither page field limits its length, so a long pasted list is never cut short", async () => {
    const d = open();
    d.$('[data-range="custom"]').click();
    expect(d.$("#px-pages").getAttribute("maxlength")).toBeNull();
    const img = open({ tab: "image" });
    await settle();
    pickPages(img, "custom");
    expect(img.$("#px-img-pages").getAttribute("maxlength")).toBeNull();
  });

  it("a slot list out of the document opens on All pages", () => {
    const d = open({ pageSlots: [7, -1] });
    expect(d.$('[data-range="all"]').classList.contains("btn--on")).toBe(true);
    expect(d.$("#px-range-row").classList.contains("export-row--hidden")).toBe(true);
  });

  it("changed flags are stored on the project once, as a non-edit", async () => {
    const d = open();
    const fm = d.$("#px-flat-marks");
    fm.checked = true;
    fm.dispatch("change");
    const ff = d.$("#px-flat-forms");
    ff.checked = true;
    ff.dispatch("change");
    d.$("#px-run").click();
    await settle();
    expect(d.s.replaced).toBe(1);
    expect(d.s.edits).toEqual([false]);
    expect(d.s.project.pdf!.export).toEqual({ flattenMarks: true, flattenForms: true });
    expect(h.exportCalls[0]![1]).toEqual({ flattenMarks: true, flattenForms: true, pages: undefined, signal: expect.any(AbortSignal) });

  });

  it("the flags open on the project's remembered ones", () => {
    const d = open();
    d.$("[data-close]").click();
    // a project that remembers flattenMarks
    const s = {
      project: { ...project(), pdf: { ...project().pdf!, export: { flattenMarks: true, flattenForms: false } } },
      blockLeave: null,
      replace() {},
    };
    openPdfExportDialog(
      {
        session: s,
        view: { state: new Store({ current: 0 }) },
        docs: new Map(),
        hasForms: new Store(true),
        registerOverlay: () => () => {},
      } as unknown as PdfEditorCtx,
    );
    const bd = doc.body.children[doc.body.children.length - 1]!;
    expect(bd.querySelector("#px-flat-marks")!.checked).toBe(true);
    expect(bd.querySelector("#px-flat-forms")!.checked).toBe(false);
  });

  it("Flatten form fields is offered only when the document has forms", () => {
    expect(open(undefined, false).has("#px-flat-forms")).toBe(false);
    expect(open(undefined, true).has("#px-flat-forms")).toBe(true);
  });

  it("holds the leave block while running and releases it on success", async () => {
    let finish: (v: unknown) => void = () => {};
    h.exportImpl = () => new Promise((r) => (finish = r));
    const d = open();
    d.$("#px-run").click();
    await settle();
    expect(d.s.blockLeave).toBe(EXPORT_RUNNING_REASON);
    // Esc is refused while the run is on
    doc.key("Escape");
    expect(d.has("#px-cancel")).toBe(true);
    finish({ path: "E:\\Out\\Lease.pdf", pages: 3, bytes: 1 });
    await settle();
    expect(d.s.blockLeave).toBeNull();
    expect(d.has(".export-result__icon--ok")).toBe(true);
  });

  it("releases the leave block on failure and shows the plain-language message", async () => {
    h.exportImpl = () => Promise.reject(new PdfExportError("font-missing", ""));
    const d = open();
    d.$("#px-run").click();
    await settle();
    expect(d.s.blockLeave).toBeNull();
    expect(d.$(".export-result__msg").textContent).toBe(PDF_EXPORT_MESSAGES["font-missing"]);
  });

  it("a font whose license forbids embedding has its own code and sentence", async () => {
    expect(describeExportFailure(new PdfExportError("font-restricted", ""))).toEqual({
      message: "A font in one of the text boxes can't go in a PDF because its license doesn't allow it, so pick another font for that text box.",
      code: "font-restricted",
    });
    h.exportImpl = () => Promise.reject(new PdfExportError("font-restricted", ""));
    const d = open();
    d.$("#px-run").click();
    await settle();
    expect(d.$(".export-result__msg").textContent).toBe(PDF_EXPORT_MESSAGES["font-restricted"]);
  });

  it("Cancel aborts the write: the save IPC refuses once canceled", async () => {
    let release: () => void = () => {};
    h.exportImpl = async (...args: unknown[]) => {
      await new Promise<void>((r) => (release = r));
      const io = args[4] as { pdfSaveBegin(d: unknown, n: number): Promise<unknown> };
      await io.pdfSaveBegin({}, 1);
      return { path: "x" };
    };
    const d = open();
    d.$("#px-run").click();
    await settle();
    d.$("#px-cancel").click();
    // the build hears it too (opts.signal)
    expect((h.exportCalls[0]![1] as { signal: AbortSignal }).signal.aborted).toBe(true);
    expect(d.s.blockLeave).toBe(EXPORT_RUNNING_REASON);
    release();
    await settle();
    expect(d.s.blockLeave).toBeNull();
    expect(h.begins).toBe(0);
    expect(h.toasts).toContainEqual({ kind: "info", message: "Export canceled" });
    expect(d.has("#px-run")).toBe(true);
  });

  it("refuses to write over a source and offers no Replace", async () => {
    h.settings.lastExportDir = "C:\\docs";
    h.onDisk.add("C:\\docs");
    h.onDisk.add("C:\\docs\\lease.pdf");
    const d = open();
    d.$("#px-name").typeText("lease");
    d.$("#px-run").click();
    await settle();
    expect(h.exportCalls).toHaveLength(0);
    expect(d.has('[data-w="rename"]')).toBe(true);
    expect(d.has('[data-w="replace"]')).toBe(false);
  });

  it("Enter runs Export when focus is not in a text field; Esc closes", async () => {
    const d = open();
    doc.focused = null;
    doc.key("Enter");
    await settle();
    expect(h.exportCalls).toHaveLength(1);
    d.$("[data-close-btn]");
    doc.key("Escape");
    expect(doc.body.querySelector(".modal-backdrop")).toBeNull();
  });

  it("Enter in the file name field does not export", async () => {
    const d = open();
    d.$("#px-name").focus();
    doc.key("Enter");
    await settle();
    expect(h.exportCalls).toHaveLength(0);
  });

  it("registers with the editor's overlays; dispose closes it", () => {
    const d = open();
    expect(d.overlays).toHaveLength(1);
    d.overlays[0]!();
    expect(doc.body.querySelector(".modal-backdrop")).toBeNull();
    expect(d.overlays).toHaveLength(0);
  });
});

/* ---------------- the dialog: Image ---------------- */

describe("Image export", () => {
  it("defaults to the current page and shows its pixel size", async () => {
    const d = open({ tab: "image" });
    await settle();
    expect(d.$("#px-page").value).toBe("2"); // view.current = slot 1
    // page 2 is turned 90°: 792 × 612 pt at 96 dpi
    expect(d.$("#px-px").textContent).toBe("1056 × 816 px");
    d.$('[data-scale="300"]').click();
    expect(d.$("#px-px").textContent).toBe("3168 × 2448 px");
  });

  it("pageSlot preselects the page; a blank page uses its own size", async () => {
    const d = open({ tab: "image", pageSlot: 2 });
    await settle();
    expect(d.$("#px-page").value).toBe("3");
    expect(d.$("#px-px").textContent).toBe("400 × 800 px");
    expect(d.$("#px-name").value).toBe("Lease - page 3");
  });

  it("switching tabs from PDF reaches the image form", async () => {
    const d = open();
    d.$('[data-tab="image"]').click();
    await settle();
    expect(d.has("#px-page")).toBe(true);
    expect(d.$("#px-ext").textContent).toBe(".png");
  });

  it("JPEG shows quality and exports with it; the save names every source", async () => {
    const d = open({ tab: "image", pageSlot: 0 });
    await settle();
    expect(d.$("#px-quality-row").classList.contains("export-row--hidden")).toBe(true);
    d.$('[data-format="jpeg"]').click();
    expect(d.$("#px-quality-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-ext").textContent).toBe(".jpg");
    d.$("#px-quality").typeText("70");
    d.$('[data-scale="200"]').click();
    d.$("#px-run").click();
    await settle();
    expect(h.renders).toEqual([{ page: 1, w: 1632, h: 2112, type: "image/jpeg", quality: 70 }]);
    expect(h.saves).toEqual([
      {
        dest: { kind: "user", path: "E:\\Out\\Lease - page 1.jpg", sources: ["C:\\docs\\lease.pdf", "C:\\pics\\sig.png"] },
        format: "jpeg",
      },
    ]);
    expect(h.exportCalls).toHaveLength(0);
    expect(d.has(".export-result__icon--ok")).toBe(true);
  });

  it("a page number outside the document disables Export", async () => {
    const d = open({ tab: "image" });
    await settle();
    d.$("#px-page").typeText("7");
    expect(d.$("#px-run").disabled).toBe(true);
    expect(d.$("#px-note-page").hidden).toBe(false);
  });

  it("Open as image project saves a PNG, makes a permanent project and opens it", async () => {
    const d = open({ tab: "image", pageSlot: 0 });
    await settle();
    d.$("#px-open-image").click();
    await settle();
    expect(h.renders[0]).toMatchObject({ page: 1, type: "image/png" });
    expect(h.saves[0]).toEqual({ dest: { kind: "pasted", projectName: "Lease" }, format: "png" });
    expect(h.created).toHaveLength(1);
    expect(h.created[0]!.name).toBe("Lease - page 1");
    expect(h.created[0]!.info).toMatchObject({ kind: "image", width: 816 });
    expect(h.savedProjects).toEqual(["C:\\Docs\\Taroting\\Lease - page 1.trt"]);
    // through the shell's exits (a temp project's Keep/Discard), never a bare navigate
    expect(h.leaves).toEqual([{ view: "editor", projectPath: "C:\\Docs\\Taroting\\Lease - page 1.trt" }]);
    expect(h.navigations).toEqual([]);
    expect(doc.body.querySelector(".modal-backdrop")).toBeNull();
    expect(d.s.blockLeave).toBeNull();
  });
});

describe("Image export: page box and sources", () => {
  it("a late answer for an earlier typed page never replaces the current page's box", async () => {
    const pending = new Map<number, (v: { w: number; h: number; rotate: 0 }) => void>();
    const d = open({ tab: "image", pageSlot: 0 }, true, (i) => new Promise((r) => pending.set(i, r)));
    await settle();
    d.$("#px-page").typeText("2");
    await settle();
    // page 2 (index 1) answers first, then page 1's old request lands
    pending.get(1)!({ w: 612, h: 792, rotate: 0 });
    await settle();
    pending.get(0)!({ w: 100, h: 100, rotate: 0 });
    await settle();
    expect(d.$("#px-run").disabled).toBe(false);
    expect(d.$("#px-px").textContent).toBe("1056 × 816 px"); // page 2 is turned 90°
  });

  it("a page whose PDF didn't open says so instead of a silent disabled Export", async () => {
    const d = open({ tab: "image", pageSlot: 0 }, true, undefined, false);
    await settle();
    expect(d.$("#px-run").disabled).toBe(true);
    expect(d.$("#px-note-source").hidden).toBe(false);
    expect(d.$("#px-note-source").textContent).toBe("This page's PDF couldn't be opened.");
    // a blank page has no PDF to miss
    d.$("#px-page").typeText("3");
    await settle();
    expect(d.$("#px-note-source").hidden).toBe(true);
    expect(d.$("#px-run").disabled).toBe(false);
  });
});

describe("remembered choices", () => {
  it("a Cancel at the overwrite warning stores neither the flags nor the folder; Replace does", async () => {
    h.onDisk.add("E:\\Out\\Lease.pdf");
    const d = open();
    const fm = d.$("#px-flat-marks");
    fm.checked = true;
    fm.dispatch("change");
    d.$("#px-run").click();
    await settle();
    expect(d.has('[data-w="replace"]')).toBe(true);
    d.$('[data-w="cancel"]').click();
    await settle();
    expect(h.settingsWrites).toEqual([]);
    expect(d.s.replaced).toBe(0);
    expect(h.exportCalls).toHaveLength(0);
    d.$("#px-run").click();
    await settle();
    d.$('[data-w="replace"]').click();
    await settle();
    expect(h.exportCalls).toHaveLength(1);
    expect(h.settingsWrites).toEqual([{ lastExportDir: "E:\\Out" }]);
    expect(d.s.edits).toEqual([false]);
  });

  it("a Cancel at the own-file warning stores nothing", async () => {
    h.settings.lastExportDir = "C:\\docs";
    h.onDisk.add("C:\\docs");
    const d = open();
    d.$("#px-name").typeText("lease");
    d.$("#px-run").click();
    await settle();
    d.$('[data-w="cancel"]').click();
    expect(h.settingsWrites).toEqual([]);
  });
});

describe("the default export name never names a source", () => {
  it("adds (edited) when folder/name.pdf is a file the project reads", async () => {
    const { nameClearOf } = await import("./export-dialog");
    expect(nameClearOf("form", "C:/fx", [String.raw`C:\fx\form.pdf`])).toBe("form (edited)");
    expect(nameClearOf("form", "C:/fx", ["c:/FX/form.pdf", "C:/fx/form (edited).pdf"])).toBe("form (edited 2)");
    expect(nameClearOf("form", "D:/out", ["C:/fx/form.pdf"])).toBe("form");
  });
});

/* ---------------- the dialog: several pages as pictures ---------------- */

describe("pageImageFileName", () => {
  it("names a page like the single-page export: no padding, the page as the user sees it", () => {
    const { pageImageFileName } = dlg;
    expect(pageImageFileName("Lease", 7, "png")).toBe("Lease - page 7.png");
    expect(pageImageFileName("Lease", 120, "jpg")).toBe("Lease - page 120.jpg");
  });
});

function pickPages(d: Opened, mode: "one" | "all" | "custom"): void {
  d.$(`[data-pages="${mode}"]`).click();
}
/** Image tab: Custom, then the page list typed. */
function pickImageList(d: Opened, list: string): void {
  pickPages(d, "custom");
  d.$("#px-img-pages").typeText(list);
}
const savedPaths = (): string[] => h.saves.map((s) => (s.dest as { path: string }).path);

describe("Image export: several pages", () => {
  it("This page is the default, with the one-page rows", async () => {
    const d = open({ tab: "image" });
    await settle();
    expect(d.$('[data-pages="one"]').classList.contains("btn--on")).toBe(true);
    expect(d.$("#px-page-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-name-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-img-range-row").classList.contains("export-row--hidden")).toBe(true);
  });

  it("All pages writes every page into the folder, named like the one-page export, each at its own size", async () => {
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    await settle();
    expect(d.$("#px-name-row").classList.contains("export-row--hidden")).toBe(true);
    expect(d.$("#px-outpath").textContent).toBe("E:\\Out\\Lease - page 1.png … Lease - page 3.png");
    d.$("#px-run").click();
    await settle();
    expect(h.renders).toEqual([
      { page: 1, w: 816, h: 1056, type: "image/png", quality: 92 },
      { page: 2, w: 1056, h: 816, type: "image/png", quality: 92 },
      { page: 3, w: 400, h: 800, type: "image/png", quality: 92 },
    ]);
    const sources = ["C:\\docs\\lease.pdf", "C:\\pics\\sig.png"];
    expect(h.saves).toEqual([1, 2, 3].map((n) => ({ dest: { kind: "user", path: `E:\\Out\\Lease - page ${n}.png`, sources }, format: "png" })));
    expect(d.$(".export-result__title").textContent).toBe("Exported 3 pages");
    expect(d.$(".export-result__path").textContent).toBe("E:\\Out");
    d.$("#px-reveal").click();
    expect(h.reveals).toEqual(["E:\\Out\\Lease - page 3.png"]);
    expect(h.settingsWrites).toEqual([{ lastExportDir: "E:\\Out" }]);
    expect(d.s.blockLeave).toBeNull();
  });

  it("renders and saves one page at a time, in order", async () => {
    h.renderImpl = () => Promise.resolve();
    h.saveImpl = () => Promise.resolve();
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    const steps = (n: number): string[] => [`render ${n}`, `rendered ${n}`, `save E:\\Out\\Lease - page ${n}.png`, `saved E:\\Out\\Lease - page ${n}.png`];
    expect(h.log).toEqual([...steps(1), ...steps(2), ...steps(3)]);
  });

  it("Custom: only those pages, JPEG quality and size on every one, progress names the page", async () => {
    let releaseLast: () => void = () => {};
    h.renderImpl = (page) => (page === 3 ? new Promise<void>((r) => (releaseLast = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "custom");
    expect(d.$("#px-img-range-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-img-pages").value).toBe("2"); // the page on screen
    d.$("#px-img-pages").typeText("3, 2");
    d.$('[data-format="jpeg"]').click();
    d.$("#px-quality").typeText("70");
    d.$('[data-scale="200"]').click();
    d.$("#px-run").click();
    await settle();
    expect(d.$("#px-phase").textContent).toBe("Exporting page 3 (2 of 2)");
    releaseLast();
    await settle();
    expect(h.renders).toEqual([
      { page: 2, w: 2112, h: 1632, type: "image/jpeg", quality: 70 },
      { page: 3, w: 800, h: 1600, type: "image/jpeg", quality: 70 },
    ]);
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 2.jpg", "E:\\Out\\Lease - page 3.jpg"]);
    expect(h.saves.every((s) => s.format === "jpeg")).toBe(true);
    expect(d.$(".export-result__title").textContent).toBe("Exported 2 pages");
  });

  it("the whole document's progress reads 'Exporting page N of total'", async () => {
    let release: () => void = () => {};
    h.renderImpl = (page) => (page === 2 ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(d.$("#px-phase").textContent).toBe("Exporting page 2 of 3");
    release();
    await settle();
  });

  it("an unreadable list disables Export and says why in the PDF tab's words", () => {
    const d = open({ tab: "image" });
    pickImageList(d, "2, 5");
    expect(d.$("#px-run").disabled).toBe(true);
    expect(d.$("#px-note-img-range").hidden).toBe(false);
    expect(d.$("#px-note-img-range").textContent).toBe(pageOutside(5, 3));
    d.$("#px-img-pages").typeText("1.5");
    expect(d.$("#px-note-img-range").textContent).toBe(pagesBadPart("1.5"));
    d.$("#px-img-pages").typeText("1, 3");
    expect(d.$("#px-run").disabled).toBe(false);
    expect(d.$("#px-note-img-range").hidden).toBe(true);
  });

  it("Custom picks only the listed pages, skipping the ones between", async () => {
    const d = open({ tab: "image" });
    await settle();
    pickImageList(d, "3, 1");
    d.$("#px-img-pages").dispatch("change");
    expect(d.$("#px-img-pages").value).toBe("1, 3");
    expect(d.$("#px-outpath").textContent).toBe("E:\\Out\\Lease - page 1.png … Lease - page 3.png");
    d.$("#px-run").click();
    await settle();
    expect(h.opens).toEqual([[1, 3]]);
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 1.png", "E:\\Out\\Lease - page 3.png"]);
    expect(d.$(".export-result__title").textContent).toBe("Exported 2 pages");
  });

  it("opened on several rail slots: Custom with the list, and Export writes those pages", async () => {
    const d = open({ tab: "image", pageSlots: [0, 2] });
    await settle();
    expect(d.$('[data-pages="custom"]').classList.contains("btn--on")).toBe(true);
    expect(d.$("#px-img-range-row").classList.contains("export-row--hidden")).toBe(false);
    expect(d.$("#px-page-row").classList.contains("export-row--hidden")).toBe(true);
    expect(d.$("#px-img-pages").value).toBe("1, 3");
    d.$("#px-run").click();
    await settle();
    expect(h.opens).toEqual([[1, 3]]);
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 1.png", "E:\\Out\\Lease - page 3.png"]);
  });

  it("opened on one rail slot: This page with that page", async () => {
    const d = open({ tab: "image", pageSlots: [1] });
    await settle();
    expect(d.$('[data-pages="one"]').classList.contains("btn--on")).toBe(true);
    expect(d.$("#px-page").value).toBe("2");
    expect(d.$("#px-name").value).toBe("Lease - page 2");
  });

  it("the Image tab has one page field, no From / To", () => {
    const d = open({ tab: "image" });
    pickPages(d, "custom");
    expect(d.has("#px-img-from")).toBe(false);
    expect(d.has("#px-img-to")).toBe(false);
    expect(d.has('[data-pages="range"]')).toBe(false);
    expect(d.$('label[for="px-img-pages"]').textContent).toBe("Page numbers");
    expect(d.$("#px-img-pages").getAttribute("spellcheck")).toBe("false");
  });

  it("files already there: one strip with the count, Cancel focused, no Rename; Replace writes them", async () => {
    h.onDisk.add("E:\\Out\\Lease - page 1.png");
    h.onDisk.add("E:\\Out\\Lease - page 3.png");
    h.onDisk.add("E:\\Out\\Lease - page 2.jpg"); // another format: not replaced
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(d.$(".export-warn__msg").textContent).toBe("2 files in this folder will be replaced.");
    expect(d.has('[data-w="rename"]')).toBe(false);
    expect(doc.activeElement).toBe(d.$('[data-w="cancel"]'));
    expect(h.renders).toHaveLength(0);
    d.$('[data-w="cancel"]').click();
    await settle();
    expect(h.renders).toHaveLength(0);
    expect(h.settingsWrites).toEqual([]);
    d.$("#px-run").click();
    await settle();
    d.$('[data-w="replace"]').click();
    await settle();
    expect(h.renders.map((r) => r.page)).toEqual([1, 2, 3]);
  });

  it("never offers to write over one of the project's own files", async () => {
    const d = open({ tab: "image" });
    await settle();
    d.s.project = { ...d.s.project, media: [{ id: "m1", kind: "image", path: "e:/out/LEASE - page 2.png" }] } as ProjectFile;
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(d.$(".export-warn__msg").textContent).toBe(dlg.PAGES_ORIGINAL_WARNING);
    expect(d.has('[data-w="replace"]')).toBe(false);
    expect(h.renders).toHaveLength(0);
  });

  it("Cancel lets the page in flight finish, stops there and says how many were saved", async () => {
    let release: () => void = () => {};
    h.renderImpl = (page) => (page === 2 ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    d.$("#px-cancel").click();
    expect(d.$("#px-phase").textContent).toBe("Canceling");
    release();
    await settle();
    expect(h.renders.map((r) => r.page)).toEqual([1, 2]);
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 1.png", "E:\\Out\\Lease - page 2.png"]);
    expect(h.toasts).toContainEqual({ kind: "info", message: "Export canceled. 2 of 3 pictures were saved." });
    expect(d.has("#px-run")).toBe(true);
    expect(d.s.blockLeave).toBeNull();
  });

  it("a page that fails stops the run and names the page; the pictures before it stay", async () => {
    h.renderImpl = (page) => (page === 2 ? Promise.reject(new PdfExportError("image-missing", "")) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(d.$(".export-result__msg").textContent).toBe(
      "Page 2 couldn't be exported. A picture on one of the pages is missing. The picture saved before it is still in the folder.",
    );
    expect(h.renders.map((r) => r.page)).toEqual([1, 2]);
    expect(h.saves).toHaveLength(1);
    expect(d.s.blockLeave).toBeNull();
  });

  it("asks for a folder when none is set", async () => {
    h.onDisk.add("F:\\Pics");
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-folder").typeText("");
    h.pickedFolder = "F:\\Pics";
    d.$("#px-run").click();
    await settle();
    expect(savedPaths()).toEqual([1, 2, 3].map((n) => `F:\\Pics\\Lease - page ${n}.png`));
  });

  it("Open as image project is a one-page action: disabled with the reason", async () => {
    const d = open({ tab: "image" });
    await settle();
    expect(d.$("#px-open-image").disabled).toBe(false);
    pickPages(d, "all");
    expect(d.$("#px-open-image").disabled).toBe(true);
    expect(d.$("#px-open-image").title).toBe(dlg.OPEN_AS_IMAGE_ONE_PAGE);
    pickPages(d, "one");
    await settle();
    expect(d.$("#px-open-image").disabled).toBe(false);
    expect(d.$("#px-open-image").title).toBe("");
  });

  it("says once when any chosen page will be reduced", async () => {
    // page 1 (index 0) is a long banner that cannot fit at 300 %
    const d = open({ tab: "image" }, true, async (i) => (i === 0 ? { w: 14400, h: 200, rotate: 0 } : { w: 612, h: 792, rotate: 0 }));
    await settle();
    pickImageList(d, "2-3");
    await settle();
    d.$('[data-scale="300"]').click();
    expect(d.$("#px-note-reduced").hidden).toBe(true);
    d.$("#px-img-pages").typeText("1-3");
    await settle();
    expect(d.$("#px-note-reduced").hidden).toBe(false);
    expect(d.$("#px-note-reduced").textContent).toBe(dlg.PAGES_REDUCED_NOTE);
  });

  it("a chosen page whose PDF didn't open is named and blocks Export", async () => {
    const d = open({ tab: "image", pageSlot: 2 }, true, undefined, false);
    await settle();
    pickImageList(d, "2-3");
    expect(d.$("#px-note-source").textContent).toBe("Page 2's PDF couldn't be opened.");
    expect(d.$("#px-run").disabled).toBe(true);
    d.$("#px-img-pages").typeText("3");
    expect(d.$("#px-note-source").hidden).toBe(true);
    expect(d.$("#px-run").disabled).toBe(false);
  });
});

describe("Image export: several pages, one preparation", () => {
  it("prepares the chosen pages ONCE for the whole run, renders each from it, and frees it", async () => {
    const d = open({ tab: "image" });
    await settle();
    pickImageList(d, "2-3");
    d.$("#px-run").click();
    await settle();
    expect(h.opens).toEqual([[2, 3]]);
    expect(h.renders.map((r) => r.page)).toEqual([2, 3]);
    expect(h.singleRenders).toBe(0);
    expect(h.closes).toBe(1);
    expect(d.$(".export-result__title").textContent).toBe("Exported 2 pages");
  });

  it("This page keeps the one-page renderer and prepares nothing", async () => {
    const d = open({ tab: "image", pageSlot: 1 }); // 0-based slot: page 2
    await settle();
    d.$("#px-run").click();
    await settle();
    expect(h.singleRenders).toBe(1);
    expect(h.renders.map((r) => r.page)).toEqual([2]);
    expect(h.opens).toEqual([]);
    expect(h.closes).toBe(0);
  });

  it("a failing page frees the prepared document", async () => {
    h.renderImpl = (page) => (page === 2 ? Promise.reject(new PdfExportError("image-missing", "")) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(h.saves).toHaveLength(1);
    expect(h.closes).toBe(1);
  });

  it("Cancel saves the page in flight, stops, and frees the prepared document", async () => {
    let release: () => void = () => {};
    h.renderImpl = (page) => (page === 1 ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    d.$("#px-cancel").click();
    release();
    await settle();
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 1.png"]);
    expect(h.closes).toBe(1);
    expect(h.toasts).toContainEqual({ kind: "info", message: "Export canceled. 1 of 3 pictures were saved." });
  });

  it("a forced close while a page renders writes no further file, and frees the prepared document", async () => {
    let release: () => void = () => {};
    h.renderImpl = (page) => (page === 2 ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(h.log).toContain("render 2");
    d.overlays[0]!(); // the editor going away
    release();
    await settle();
    expect(h.log).toContain("rendered 2");
    expect(savedPaths()).toEqual(["E:\\Out\\Lease - page 1.png"]);
    expect(h.renders.map((r) => r.page)).toEqual([1, 2]);
    expect(h.closes).toBe(1);
    expect(d.s.blockLeave).toBeNull();
  });

  it("a Cancel while the preparation runs stops it: nothing rendered or written", async () => {
    let seen: AbortSignal | undefined;
    h.openImpl = (signal) => {
      seen = signal;
      return new Promise<void>((_r, reject) =>
        signal!.addEventListener("abort", () => reject(new DOMException("The export was canceled.", "AbortError"))),
      );
    };
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(seen?.aborted).toBe(false);
    d.$("#px-cancel").click();
    await settle();
    expect(seen?.aborted).toBe(true);
    expect(h.renders).toHaveLength(0);
    expect(h.saves).toHaveLength(0);
    expect(h.toasts).toContainEqual({ kind: "info", message: "Export canceled" });
    expect(d.has("#px-run")).toBe(true);
  });

  it("a preparation that fails says the export's own sentence, naming no page", async () => {
    const err = new PdfExportError("image-missing", "");
    h.openImpl = () => Promise.reject(err);
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    expect(d.$(".export-result__msg").textContent).toBe(describeExportFailure(err).message);
    expect(h.renders).toHaveLength(0);
  });

  it("a Cancel that lands while the LAST page is in flight finishes as a success", async () => {
    let release: () => void = () => {};
    h.renderImpl = (page) => (page === 3 ? new Promise<void>((r) => (release = r)) : Promise.resolve());
    const d = open({ tab: "image" });
    await settle();
    pickPages(d, "all");
    d.$("#px-run").click();
    await settle();
    d.$("#px-cancel").click();
    release();
    await settle();
    expect(savedPaths()).toEqual([1, 2, 3].map((n) => `E:\\Out\\Lease - page ${n}.png`));
    expect(d.$(".export-result__title").textContent).toBe("Exported 3 pages");
    expect(h.toasts.filter((t) => t.message.startsWith("Export canceled"))).toEqual([]);
  });
});
