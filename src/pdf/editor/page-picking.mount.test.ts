import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PDF_MAX_PAGES } from "../../core/types";
import type { PdfPage, ProjectFile } from "../../core/types";
import { deletePages, insertBlankPage } from "../model";
import type { PdfDoc } from "../types";
import { makeKit, project, type Kit } from "./marks/testkit.test-util";

// "Insert pages from PDF" with the page chooser (0.9.6): which pages of the
// picked files come in, where they go when the page asked for moved away
// meanwhile, that every opened document is given back exactly once, and that
// the page menu hands the export dialog every selected page.

type FakeDoc = PdfDoc & { destroyed: number };

const h = vi.hoisted(() => ({
  picks: [] as string[][],
  pickerCalls: 0,
  files: new Map<string, { pages: number; size?: number; mtimeMs?: number }>(),
  opened: [] as FakeDoc[],
  toasts: [] as string[],
  /** what the chooser answers; a function answers later */
  answer: null as number[][] | null | (() => Promise<number[][] | null>),
  asked: [] as { names: string[]; pages: number[]; room: number }[],
}));

vi.mock("../../core/ipc", () => ({
  describeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  ipc: {
    fileStat: async (p: string) => {
      const f = h.files.get(p);
      if (!f) throw new Error("no such file");
      return { size: f.size ?? 100, mtimeMs: f.mtimeMs ?? 200 };
    },
  },
  mediaUrl: (p: string) => `asset://${p}`,
  pickImageFiles: async () => [],
  pickPdfFiles: async () => {
    h.pickerCalls++;
    return h.picks.shift() ?? [];
  },
}));
vi.mock("../../ui/toast", () => ({
  toast: {
    error: (m: string) => void h.toasts.push(`error:${m}`),
    refuse: (m: string) => void h.toasts.push(`refuse:${m}`),
    info: (m: string) => void h.toasts.push(`info:${m}`),
  },
}));
vi.mock("../view", () => ({
  createThumbRail: () => ({}),
  isPdfOpenError: () => false,
  openPdf: async (id: string, path: string) => {
    const f = h.files.get(path);
    if (!f) throw new Error("unreadable");
    const doc: FakeDoc = {
      id,
      path,
      doc: null,
      numPages: f.pages,
      pageInfo: async () => ({ w: 600, h: 800, rotate: 0 }),
      destroyed: 0,
      destroy: async () => {
        doc.destroyed++;
      },
    };
    h.opened.push(doc);
    return doc;
  },
}));
vi.mock("./page-picker", () => ({
  askPdfPages: async (_host: unknown, files: readonly { name: string; doc: PdfDoc }[], room: number) => {
    h.asked.push({ names: files.map((f) => f.name), pages: files.map((f) => f.doc.numPages), room });
    const a = h.answer;
    return typeof a === "function" ? a() : a;
  },
}));

const { createPageOps, cleanPicks } = await import("./pages");

let kit: Kit;
let disposed = false;
const scrolled: number[] = [];
const added: PdfDoc[][] = [];
const dropped: PdfDoc[] = [];
const exports: [readonly number[], string][] = [];

function ops(p: ProjectFile = project()) {
  kit = makeKit(p);
  (kit.view as unknown as { scrollToPage(s: number): void }).scrollToPage = (s: number) => void scrolled.push(s);
  return createPageOps(kit.ctx, {
    isDisposed: () => disposed,
    addDocs: (docs) => void added.push(docs),
    dropDocs: (docs) => {
      // the shell's dropDocs destroys them
      for (const d of docs) {
        dropped.push(d);
        void d.destroy();
      }
    },
    openExport: (slots, tab) => void exports.push([slots, tab]),
  });
}
const pdf = () => kit.session.project.pdf!;
const pageRefs = () => pdf().pages.map((pg) => [pg.src, pg.page]);
/** three pages: P1, P2 of "src" and a blank B */
const threePages = (): ProjectFile => insertBlankPage(project(), 2, 600, 800);
/** until the chooser has been asked (the insert loads it with import()) */
const chooserOpen = async (): Promise<void> => {
  for (let i = 0; i < 50 && h.asked.length === 0; i++) await new Promise((r) => setTimeout(r, 0));
  expect(h.asked).toHaveLength(1);
};

beforeEach(() => {
  h.picks = [];
  h.pickerCalls = 0;
  h.files.clear();
  h.opened = [];
  h.toasts = [];
  h.answer = null;
  h.asked = [];
  disposed = false;
  scrolled.length = 0;
  added.length = 0;
  dropped.length = 0;
  exports.length = 0;
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Insert pages from PDF with the chooser", () => {
  it("inserts exactly the chosen pages after the page asked for, as one step", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    h.answer = [[0, 2]];
    const o = ops();
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(h.asked).toEqual([{ names: ["extra.pdf"], pages: [3], room: PDF_MAX_PAGES - 2 }]);
    const extra = pdf().sources.find((s) => s.path === "C:\\docs\\extra.pdf")!;
    expect(extra).toMatchObject({ pages: 3 });
    expect(pageRefs()).toEqual([
      ["src", 0],
      [extra.id, 0],
      [extra.id, 2],
      ["src", 1],
    ]);
    expect(kit.session.steps).toBe(1);
    expect(added).toEqual([[h.opened[0]]]);
    expect(dropped).toEqual([]);
    expect(h.opened[0]!.destroyed).toBe(0);
    // the new pages are selected and shown
    expect(kit.ctx.pageSelection.get()).toEqual([1, 2]);
    expect(scrolled).toEqual([1]);
  });

  it("changes nothing when the chooser is closed, and gives the document back once", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    h.answer = null;
    const o = ops();
    const before = kit.session.project;
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(kit.session.project).toBe(before);
    expect(kit.session.steps).toBe(0);
    expect(added).toEqual([]);
    expect(dropped).toEqual([h.opened[0]]);
    expect(h.opened[0]!.destroyed).toBe(1);
  });

  it("changes nothing when no page is chosen", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    h.answer = [[]];
    const o = ops();
    const before = kit.session.project;
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(kit.session.project).toBe(before);
    expect(added).toEqual([]);
    expect(h.opened[0]!.destroyed).toBe(1);
    expect(h.toasts).toEqual([]);
  });

  it("never asks about a file of one page", async () => {
    h.files.set("C:\\docs\\one.pdf", { pages: 1 });
    const o = ops();
    await o.insertFromPdf(1, { paths: ["C:\\docs\\one.pdf"] });
    expect(h.asked).toEqual([]);
    const one = pdf().sources.find((s) => s.path === "C:\\docs\\one.pdf")!;
    expect(pageRefs()).toEqual([
      ["src", 0],
      ["src", 1],
      [one.id, 0],
    ]);
  });

  it("adds only the files something was chosen from; the others are closed exactly once", async () => {
    h.files.set("C:\\docs\\a.pdf", { pages: 3 });
    h.files.set("C:\\docs\\b.pdf", { pages: 4, size: 7 });
    h.answer = [[1], []];
    const o = ops();
    await o.insertFromPdf(0, { paths: ["C:\\docs\\a.pdf", "C:\\docs\\b.pdf"] });
    expect(h.asked[0]!.names).toEqual(["a.pdf", "b.pdf"]);
    const [docA, docB] = h.opened;
    expect(pdf().sources.map((s) => s.path)).toEqual(["C:\\a.pdf", "C:\\docs\\a.pdf"]);
    const a = pdf().sources[1]!;
    expect(pageRefs()).toEqual([
      ["src", 0],
      [a.id, 1],
      ["src", 1],
    ]);
    expect(added).toEqual([[docA]]);
    expect(dropped).toEqual([docB]);
    expect(docA!.destroyed).toBe(0);
    expect(docB!.destroyed).toBe(1);
  });

  it("reuses a file already in the project and closes its fresh copy once", async () => {
    // the project's own file: same path, size and modification time
    h.files.set("C:\\a.pdf", { pages: 2, size: 10, mtimeMs: 20 });
    h.answer = [[1]];
    const o = ops();
    await o.insertFromPdf(1, { paths: ["C:\\a.pdf"] });
    expect(pdf().sources.map((s) => s.id)).toEqual(["src"]);
    expect(pageRefs()).toEqual([
      ["src", 0],
      ["src", 1],
      ["src", 1],
    ]);
    expect(dropped).toEqual([h.opened[0]]);
    expect(h.opened[0]!.destroyed).toBe(1);
  });

  it("puts the pages at the end when the page asked for was deleted while choosing", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    let answer!: (v: number[][] | null) => void;
    h.answer = () => new Promise((r) => (answer = r));
    const o = ops(threePages());
    const blank = pdf().pages[2]!.id;
    const done = o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    await chooserOpen();
    // P1, the page the insert was asked after, goes away meanwhile
    kit.session.commit((p) => deletePages(p, ["P1"]));
    answer([[0, 1]]);
    await done;
    const extra = pdf().sources[1]!;
    expect(pdf().pages.map((pg: PdfPage) => (pg.src === extra.id ? `x${pg.page}` : pg.id))).toEqual(["P2", blank, "x0", "x1"]);
    expect(scrolled).toEqual([2]);
  });

  it("follows the page asked for when it moved while choosing", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    let answer!: (v: number[][] | null) => void;
    h.answer = () => new Promise((r) => (answer = r));
    const o = ops(threePages());
    const blank = pdf().pages[2]!.id;
    const done = o.insertFromPdf(1, { paths: ["C:\\docs\\extra.pdf"] });
    await chooserOpen();
    // the page before P2 goes: P2 is now slot 0
    kit.session.commit((p) => deletePages(p, ["P1"]));
    answer([[2]]);
    await done;
    const extra = pdf().sources[1]!;
    expect(pdf().pages.map((pg: PdfPage) => (pg.src === extra.id ? `x${pg.page}` : pg.id))).toEqual(["P2", "x2", blank]);
    expect(scrolled).toEqual([1]);
  });

  it("gives everything back when the editor goes away while choosing", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    h.answer = async () => {
      disposed = true;
      return [[0]];
    };
    const o = ops();
    const before = kit.session.project;
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(kit.session.project).toBe(before);
    expect(added).toEqual([]);
    expect(h.opened[0]!.destroyed).toBe(1);
  });

  it("says a full project is full before any picker opens", async () => {
    const p = project();
    const full: PdfPage[] = Array.from({ length: PDF_MAX_PAGES }, (_, i) => ({ id: `F${i}`, src: null, page: 0, rotate: 0, w: 100, h: 100 }));
    const o = ops({ ...p, pdf: { ...p.pdf!, pages: full } });
    h.picks.push(["C:\\docs\\extra.pdf"]);
    await o.insertFromPdf(0);
    expect(h.pickerCalls).toBe(0);
    expect(h.asked).toEqual([]);
    expect(h.toasts).toEqual([`refuse:A PDF project holds up to ${PDF_MAX_PAGES.toLocaleString()} pages.`]);
  });

  it("refuses a choice larger than the room left and gives the document back", async () => {
    const p = project();
    const many: PdfPage[] = Array.from({ length: PDF_MAX_PAGES - 1 }, (_, i) => ({ id: `F${i}`, src: null, page: 0, rotate: 0, w: 100, h: 100 }));
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    const o = ops({ ...p, pdf: { ...p.pdf!, pages: many } });
    const before = kit.session.project;
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"], pages: [[0, 1]] });
    expect(kit.session.project).toBe(before);
    expect(h.toasts).toEqual([`refuse:A PDF project holds up to ${PDF_MAX_PAGES.toLocaleString()} pages.`]);
    expect(h.opened[0]!.destroyed).toBe(1);
  });

  it("uses the native picker when no paths are given", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    h.picks.push(["C:\\docs\\extra.pdf"]);
    h.answer = [[1]];
    const o = ops();
    await o.insertFromPdf(1);
    expect(h.pickerCalls).toBe(1);
    expect(pdf().pages).toHaveLength(3);
  });

  it("runs one insert at a time", async () => {
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    let answer!: (v: number[][] | null) => void;
    h.answer = () => new Promise((r) => (answer = r));
    const o = ops();
    const first = o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    await chooserOpen();
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(h.opened).toHaveLength(1);
    answer([[0]]);
    await first;
    expect(pdf().pages).toHaveLength(3);
    // and the next one may start once it is over
    h.answer = [[1]];
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"] });
    expect(pdf().pages).toHaveLength(4);
  });

  it("makes a given choice safe", async () => {
    expect(cleanPicks([2, 0, 0, 9, 1.5, -1, "1" as unknown as number], 3)).toEqual([0, 2]);
    expect(cleanPicks(undefined, 3)).toEqual([]);
    h.files.set("C:\\docs\\extra.pdf", { pages: 3 });
    const o = ops();
    await o.insertFromPdf(0, { paths: ["C:\\docs\\extra.pdf"], pages: [[2, 0, 0, 9]] });
    expect(h.asked).toEqual([]);
    const extra = pdf().sources[1]!;
    expect(pageRefs().slice(1, 3)).toEqual([
      [extra.id, 0],
      [extra.id, 2],
    ]);
  });
});

describe("the page menu hands the export dialog the chosen pages", () => {
  it("several selected pages: Extract pages and Export pages as images get them all", () => {
    const o = ops(threePages());
    kit.ctx.pageSelection.set([2, 0]);
    const items = o.menuItems([]);
    expect(items.some((i) => i.label === "Export page as image")).toBe(false);
    items.find((i) => i.label === "Extract pages")!.onSelect();
    items.find((i) => i.label === "Export pages as images")!.onSelect();
    expect(exports).toEqual([
      [[0, 2], "pdf"],
      [[0, 2], "image"],
    ]);
  });

  it("one page: the singular entry, that page", () => {
    const o = ops(threePages());
    const items = o.menuItems([2]);
    expect(items.some((i) => i.label === "Export pages as images")).toBe(false);
    items.find((i) => i.label === "Extract pages")!.onSelect();
    items.find((i) => i.label === "Export page as image")!.onSelect();
    expect(exports).toEqual([
      [[2], "pdf"],
      [[2], "image"],
    ]);
  });
});
