// E2E blocks for 0.9.6: pdf-format. DEV-only: imported lazily by
// autotest-v096.ts; nothing under src/pdf is imported statically (every
// runtime module the block drives is reached with `await import(...)`).
//
// One block, pdf-format-hostile-load: a TEMPORARY project made from
// plain_3p.pdf is saved through ipc with the 0.9.6 fields written the way a
// crafted or damaged .trt could hold them — opacities out of range or not
// numbers, a whiteout with an opacity, a shape look with bad values, cut-outs
// naming a source that is not there, a page past the end or a cut with no
// area, fills whose cut-out is gone — beside good ones. It is opened in the
// PDF editor (the real load path: load_project, then the sanitizer). Asserted:
// the editor mounts and page 1 is painted; the model holds exactly what
// loading keeps (each mark compared key for key; a 0.9.5-shaped mark comes
// back with exactly its keys); the result passes checkPdfInvariants; the kept
// marks have nodes drawn on the page. The project is deleted in finally and
// the run ends on Home.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, type ProjectSession } from "../core/session";
import type { PdfAnnot, ProjectFile } from "../core/types";
import type { PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfEditorDev {
  session: ProjectSession;
  view: PdfView;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const pageRaf = window.requestAnimationFrame.bind(window);
const frames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => pageRaf(() => r()));
};
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await sleep(20);
  }
}
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
}
const onScreen = (): string => ($(".pdfed") ? "PDF editor" : $(".home") ? "home" : $("#vw") ? "viewer" : "?");

/** Pixels of a canvas that are not paper (any channel under 230), read
 *  through a small scratch copy (autotest-pdf.ts inkPixels, copied: it is
 *  local to that file). */
function inkPixels(src: HTMLCanvasElement): number {
  if (src.width === 0 || src.height === 0) return 0;
  const k = Math.min(1, 256 / Math.max(src.width, src.height));
  const w = Math.max(1, Math.round(src.width * k));
  const h = Math.max(1, Math.round(src.height * k));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d", { willReadFrequently: true });
  if (!g) return 0;
  g.drawImage(src, 0, 0, w, h);
  const d = g.getImageData(0, 0, w, h).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (Math.min(d[i]!, d[i + 1]!, d[i + 2]!) < 230) n++;
  c.width = 0;
  return n;
}

/** A mark as plain data with its keys sorted, for a key-for-key comparison. */
function canon(a: unknown): string {
  return JSON.stringify(a, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, (v as Record<string, unknown>)[k]]))
      : v,
  );
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const SRC = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  let projectPath = "";

  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close], [data-close-btn], [data-continue]');
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("pdf format autotest: cleanup did not finish", e);
    }
  };

  await test("pdf-format-hostile-load", async () => {
    const t0 = performance.now();
    try {
      assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
      await backHome();
      const stat = await ipc.fileStat(SRC);
      assert(stat !== null, "plain_3p.pdf could not be stat'ed");
      const { countPages } = await import("../pdf/view/loader");
      const { createPdfProject } = await import("../core/pdf-project");
      const { checkPdfInvariants } = await import("../core/pdf-sanitize");
      const { pageAnnots } = await import("../pdf/model");
      const base: ProjectFile = createPdfProject("Autotest pdf format", { path: SRC, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(SRC) });
      const src = base.pdf!.sources[0]!.id;
      const [p1, p2] = [base.pdf!.pages[0]!.id, base.pdf!.pages[1]!.id];

      // Values differ on every axis a sanitizer could confuse.
      const rect = { t: "rect", c: "#123456", w: 6, a: [60, 70], b: [220, 160] };
      const text = { t: "text", x: 60, y: 200, w: 180, h: 40, text: "Kept", font: "Arial", size: 18, c: "#202020", bold: false, italic: true, align: "left" };
      const raw: Record<string, Record<string, unknown>[]> = {
        [p1]: [
          { id: "r0", ...rect },
          { id: "r1", ...rect, a: [70, 80], o: 7, f: "red", d: "yes", r: -1 },
          { id: "r2", ...rect, a: [80, 90], o: 0.5, f: "#00FF00", d: true, r: 0.9 },
          { id: "l1", t: "line", c: "#654321", w: 3, a: [40, 300], b: [300, 320], f: "#00ff00", r: 0.2, o: "0.5" },
          { id: "t1", ...text, o: "0.5" },
          { id: "t2", ...text, y: 260, o: 0.25 },
          { id: "w1", t: "whiteout", x: 300, y: 60, w: 50, h: 40, c: "#ffffff", o: 0.3 },
          { id: "f1", t: "cutfill", x: 320, y: 400, w: 120, h: 80, of: "c1", c: "#ABCDEF" },
          { id: "f2", t: "cutfill", x: 20, y: 400, w: 60, h: 60, of: "c2", c: "#ffffff" },
          { id: "f3", t: "cutfill", x: 20, y: 480, w: 60, h: 60, of: "zz" },
          { id: "f4", t: "cutfill", x: 20, y: 560, w: 60, h: 60, of: "r0", c: "#ffffff" },
          { id: "c2", t: "cutout", x: 20, y: 400, w: 60, h: 60, src: "nope", page: 0, cut: [20, 400, 60, 60] },
          { id: "c3", t: "cutout", x: 90, y: 400, w: 60, h: 60, src, page: 99, cut: [20, 400, 60, 60] },
          { id: "c4", t: "cutout", x: 160, y: 400, w: 60, h: 60, src, page: 0, cut: [20, 400, 1e-300, 60] },
        ],
        [p2]: [{ id: "c1", t: "cutout", x: 100, y: 120, w: 240, h: 160, src, page: 0, cut: [320, 400, 120, 80], r: 45 }],
      };
      const hostile = { ...base, pdf: { ...base.pdf!, annots: raw as unknown as Record<string, PdfAnnot[]> } };
      projectPath = await ipc.tempProjectPath("Autotest pdf format");
      await ipc.saveProject(projectPath, hostile);

      const prev = pdfEdDev();
      navigate({ view: "editor", projectPath, temp: true });
      const d = await until(
        () => {
          const x = pdfEdDev();
          return x && x !== prev && $(".pdfed") ? x : null;
        },
        8_000,
        () => `the PDF editor — ${onScreen()}`,
      );

      // What loading keeps, mark by mark.
      const want: Record<string, unknown[]> = {
        [p1]: [
          { id: "r0", ...rect },
          { id: "r1", ...rect, a: [70, 80] },
          { id: "r2", ...rect, a: [80, 90], o: 0.5, f: "#00ff00", d: true, r: 0.5 },
          { id: "l1", t: "line", c: "#654321", w: 3, a: [40, 300], b: [300, 320] },
          { id: "t1", ...text },
          { id: "t2", ...text, y: 260, o: 0.25 },
          { id: "w1", t: "whiteout", x: 300, y: 60, w: 50, h: 40, c: "#ffffff" },
          { id: "f1", t: "cutfill", x: 320, y: 400, w: 120, h: 80, of: "c1", c: "#abcdef" },
        ],
        [p2]: [{ id: "c1", t: "cutout", x: 100, y: 120, w: 240, h: 160, src, page: 0, cut: [320, 400, 120, 80] }],
      };
      const project = d.session.project;
      for (const key of [p1, p2]) {
        const got = pageAnnots(project, key);
        assert(
          got.length === want[key]!.length && got.every((a, i) => canon(a) === canon(want[key]![i])),
          `page ${key === p1 ? 1 : 2} loaded as ${got.map(canon).join(" | ")}; expected ${want[key]!.map(canon).join(" | ")}`,
        );
      }
      const r0 = pageAnnots(project, p1)[0]!;
      assert(Object.keys(r0).sort().join(",") === "a,b,c,id,t,w", `a 0.9.5 shape came back with keys ${Object.keys(r0).join(",")}`);
      const errors = checkPdfInvariants(project);
      assert(errors.length === 0, `the loaded project breaks the invariants: ${errors.join("; ")}`);

      // The editor really shows it: page 1 painted, the kept marks drawn.
      d.view.scrollToPage(0);
      const canvas = await until(
        () => {
          const c = $<HTMLCanvasElement>(`#pdfed-stage .pdfv-page[data-key="${p1}"] > canvas.pdfv-canvas`);
          return c && rendered(c) && inkPixels(c) > 3 ? c : null;
        },
        5_000,
        () => "page 1 painted",
      );
      const overlay = await until(() => d.view.overlay(p1), 2_000, () => "page 1's mark layer");
      await frames(2);
      const missing = ["r0", "r1", "r2", "l1", "t1", "t2", "w1"].filter((id) => !rendered(overlay.querySelector(`[data-id="${id}"]`)));
      assert(missing.length === 0, `kept marks with no drawn node on page 1: ${missing.join(", ")}`);
      const gone = ["c2", "c3", "c4", "f2", "f3", "f4"].filter((id) => overlay.querySelector(`[data-id="${id}"]`) !== null);
      assert(gone.length === 0, `marks loading dropped still have nodes: ${gone.join(", ")}`);
      return `editor up, page 1 ${canvas.width}x${canvas.height} painted; 8 + 1 marks kept exactly as loading keeps them (6 dropped), invariants clean — ${ms(t0)}`;
    } finally {
      closeMenu();
      await backHome();
      if (projectPath) await ipc.deleteProject(projectPath).catch(() => {});
      projectPath = "";
    }
  });
}
