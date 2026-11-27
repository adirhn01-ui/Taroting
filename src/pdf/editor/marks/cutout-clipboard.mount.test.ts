// Copy / paste / duplicate of cut-outs (0.9.6), through the real tool row's
// bound chords: a pasted piece is a copy (no fill), turns with the page it
// lands on, and brings its source PDF into a project that lacks it (opened
// through ctx.openSource first; refused when it can't be).

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PdfAnnot, PdfCutFill, PdfCutout, ProjectFile } from "../../../core/types";
import { DEFAULT_SETTINGS } from "../../../core/types";
import { pageAnnots } from "../../model";
import type { PdfDoc } from "../../types";
import { FakeElement, makeKit, project, type Kit } from "./testkit.test-util";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("../../../ui/toast", () => ({
  toast: {
    error: (m: string) => toasts.push(`error:${m}`),
    refuse: (m: string) => toasts.push(`refuse:${m}`),
    info: (m: string) => toasts.push(`info:${m}`),
  },
}));
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const { settingsStore } = await import("../../../core/session");
const { toolsPart } = await import("../tools");
const { setCutIo } = await import("./cut-render");
const { CUT_PASTE_SOURCE, resetMarkClipboard } = await import("./clipboard");

const quietIo = {
  page: async () => ({
    getViewport: (o: { scale: number }) => ({ width: 612 * o.scale, height: 792 * o.scale }),
    render: () => ({ promise: Promise.resolve(), cancel() {} }),
    cleanup() {},
  }),
  disabled: async () => 0,
  dpr: () => 1,
  canvas: () => new FakeElement("canvas") as unknown as HTMLCanvasElement,
};

let kit: Kit;
let part: { dispose(): void } | null = null;

async function mount(p: ProjectFile): Promise<void> {
  part?.dispose();
  kit = makeKit(p);
  part = toolsPart(kit.ctx, kit.hosts);
  await kit.flush();
}
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  await kit.flush();
}
const marks = (key = "P1"): readonly PdfAnnot[] => pageAnnots(kit.session.project, key);
const piece = (extra: Partial<PdfCutout> = {}): PdfCutout => ({ id: "c", t: "cutout", x: 100, y: 100, w: 200, h: 60, src: "src", page: 0, cut: [100, 100, 200, 60], ...extra });
const fill: PdfCutFill = { id: "f", t: "cutfill", x: 100, y: 100, w: 200, h: 60, of: "c", c: "#ffffff" };
const select = async (key: string, id: string): Promise<void> => {
  kit.ctx.selection.set([{ key, id }]);
  await kit.flush();
};
const withRot = (p: ProjectFile, key: string, rotate: 90): ProjectFile => ({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.map((pg) => (pg.id === key ? { ...pg, rotate } : pg)) } });
/** Another project whose PDF is another file ("C:\b.pdf", same source id "src"). */
function projectB(): ProjectFile {
  const p = project();
  return { ...p, pdf: { ...p.pdf!, sources: p.pdf!.sources.map((s) => ({ ...s, path: "C:\\b.pdf", size: 77 })) } };
}
function fakeDoc(id: string, numPages: number): PdfDoc {
  return { id, path: "C:\\a.pdf", doc: null, numPages, pageInfo: async () => ({ w: 612, h: 792, rotate: 0 }), destroy: async () => {} };
}
/** ctx.openSource that answers when `answer` is called. */
function holdOpen(): { fn: ReturnType<typeof vi.fn>; answer(d: PdfDoc | null): void } {
  let res: ((d: PdfDoc | null) => void) | null = null;
  const fn = vi.fn(() => new Promise<PdfDoc | null>((r) => (res = r)));
  return {
    fn,
    answer(d) {
      res?.(d);
    },
  };
}

beforeEach(() => {
  toasts.length = 0;
  settingsStore.set({ ...DEFAULT_SETTINGS, pdfSignatures: [] });
  resetMarkClipboard();
  setCutIo(quietIo as any);
});
afterEach(() => {
  part?.dispose();
  part = null;
  setCutIo(null);
  vi.unstubAllGlobals();
});

describe("in one project", () => {
  it("copy and paste on the same page: a new cut-out, no new fill, the copy selected", async () => {
    await mount(project({ P1: [fill, piece()] }));
    await select("P1", "c");
    kit.action("copy");
    kit.action("paste");
    await settle();
    expect(kit.session.steps).toBe(1);
    const list = marks();
    expect(list.filter((a) => a.t === "cutfill")).toEqual([fill]);
    const copies = list.filter((a): a is PdfCutout => a.t === "cutout" && a.id !== "c");
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ x: 110, y: 110, w: 200, h: 60, src: "src", page: 0, cut: [100, 100, 200, 60] });
    expect(kit.ctx.selection.get()).toEqual([{ key: "P1", id: copies[0]!.id }]);
  });

  it("a paste onto a page shown turned 90 turns the piece by 90 (w / h swapped)", async () => {
    await mount(withRot(project({ P1: [fill, piece()] }), "P2", 90));
    await settle();
    await select("P1", "c");
    kit.action("copy");
    kit.view.state.set({ ...kit.view.state.get(), current: 1 });
    kit.action("paste");
    await settle();
    const pasted = marks("P2").find((a) => a.t === "cutout") as PdfCutout;
    expect(pasted.r).toBe(90);
    expect([pasted.w, pasted.h]).toEqual([60, 200]);
    expect(marks("P2").some((a) => a.t === "cutfill")).toBe(false);
  });

  it("duplicate makes a copy with no second fill", async () => {
    await mount(project({ P1: [fill, piece()] }));
    await select("P1", "c");
    kit.action("duplicate");
    expect(marks().filter((a) => a.t === "cutfill")).toHaveLength(1);
    expect(marks().filter((a) => a.t === "cutout")).toHaveLength(2);
  });

  it("with the piece's PDF not open, Ctrl+C / Ctrl+V still lands the copy (as Duplicate does), opening nothing", async () => {
    await mount(project({ P1: [fill, piece()] }));
    const open = vi.fn(async () => null);
    (kit.ctx as any).openSource = open;
    (kit.ctx.docs as Map<string, PdfDoc>).delete("src");
    await select("P1", "c");
    kit.action("copy");
    kit.action("paste");
    await settle();
    expect(open).not.toHaveBeenCalled();
    expect(marks().filter((a) => a.t === "cutout")).toHaveLength(2);
    expect(toasts).toEqual([]);
  });
});

describe("into another project", () => {
  async function copyFromA(p: ProjectFile = project({ P1: [fill, piece()] })): Promise<void> {
    await mount(p);
    await select("P1", "c");
    kit.action("copy");
  }

  it("opens A's PDF through ctx.openSource, then lands the piece with its source added", async () => {
    await copyFromA();
    const a = kit.session.project.pdf!.sources[0]!;
    await mount(projectB());
    const h = holdOpen();
    (kit.ctx as any).openSource = h.fn;
    kit.action("paste");
    await kit.flush();
    expect(h.fn).toHaveBeenCalledTimes(1);
    const [asked, need] = h.fn.mock.calls[0] as unknown as [{ id: string; path: string; size: number; mtimeMs: number }, number];
    expect(asked).toMatchObject({ path: a.path, size: a.size, mtimeMs: a.mtimeMs });
    // B already has a source called "src" (another file): A's gets a new id
    expect(asked.id).not.toBe("src");
    expect(need).toBe(1);
    expect(kit.session.steps).toBe(0);
    h.answer(fakeDoc(asked.id, 2));
    await settle();
    expect(kit.session.steps).toBe(1);
    const p = kit.session.project.pdf!;
    expect(p.sources.map((s) => s.path)).toEqual(["C:\\b.pdf", a.path]);
    const landed = marks().find((x) => x.t === "cutout") as PdfCutout;
    expect(landed.src).toBe(asked.id);
    expect(marks().some((x) => x.t === "cutfill")).toBe(false);
    expect(toasts).toEqual([]);
  });

  it("refuses with a toast, changing nothing, when A's PDF can't be opened", async () => {
    await copyFromA();
    await mount(projectB());
    const before = kit.session.project;
    (kit.ctx as any).openSource = vi.fn(async () => null);
    kit.action("paste");
    await settle();
    expect(kit.session.project).toBe(before);
    expect(toasts).toEqual([`refuse:${CUT_PASTE_SOURCE}`]);
  });

  it("asks for as many pages as the furthest page a copied piece reads", async () => {
    const p = project({ P1: [fill, piece({ page: 4 })] });
    await copyFromA({ ...p, pdf: { ...p.pdf!, sources: p.pdf!.sources.map((s) => ({ ...s, pages: 5 })) } });
    await mount(projectB());
    const open = vi.fn(async (_src: unknown, _need?: number) => null);
    (kit.ctx as any).openSource = open;
    kit.action("paste");
    await settle();
    expect(open.mock.calls[0]![1]).toBe(5);
  });

  it("lands nothing and says nothing when the editor closed while the PDF opened", async () => {
    await copyFromA();
    await mount(projectB());
    const before = kit.session.project;
    const h = holdOpen();
    (kit.ctx as any).openSource = h.fn;
    kit.action("paste");
    await kit.flush();
    part!.dispose();
    h.answer(fakeDoc("x", 2));
    await settle();
    expect(kit.session.project).toBe(before);
    expect(toasts).toEqual([]);
  });

  it("lands nothing and says nothing when the target page went while the PDF opened", async () => {
    await copyFromA();
    await mount(projectB());
    const h = holdOpen();
    (kit.ctx as any).openSource = h.fn;
    kit.action("paste");
    await kit.flush();
    // page P1 deleted meanwhile
    kit.session.commit((p) => ({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.filter((pg) => pg.id !== "P1") } }));
    const after = kit.session.project;
    h.answer(fakeDoc("x", 2));
    await settle();
    expect(kit.session.project).toBe(after);
    expect(toasts).toEqual([]);
  });
});
