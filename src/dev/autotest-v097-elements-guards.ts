// E2E blocks for 0.9.7: Elements across a save and a reopen. DEV-only:
// imported lazily by autotest-v097.ts; nothing under src/pdf, src/image or
// the Elements modules is imported statically (type-only imports are erased).
//
// Every project here is WRITTEN as a file and opened through the real load
// path, the way a person's project comes back; nothing is cut a hundred times.
//   elements-older-file-untouched — a project written the way 0.9.6 writes
//     one (no elements key) opens without a shelf node; Cut out shows the
//     empty shelf's line and no tile; another tool removes the section; an
//     edit saved writes no elements key.
//   elements-limit-reopen — a PDF project file holding 100 rectangle
//     elements (pages 2 and 3) opens with all 100 as written; two real
//     rectangle cuts on page 1 keep 100, push out the two oldest and show the
//     "keeps up to 100" notice once; the save holds exactly the session's
//     list; the saved file opened again comes back with the same 100, newest
//     first on the shelf, and no notice.
//   elements-image-file-round-trip — an image project file without the key
//     opens and saves without it (the empty line under Cut out); then one
//     with two photo elements (one plain, one ellipse squished and turned)
//     opens with them untouched; Cut out shows two tiles, Select none; an edit saved keeps
//     the elements: equal by value to what was written, and the same text
//     as the file first held.
// Lists are compared by value (jsonDiff), never as JSON text against a list
// built in the page: the Rust side writes and loads every element's keys in
// sorted order.
// The temporary projects are deleted, the remembered cut shape is put back,
// and the run ends on Home.

import { ipc, mediaUrl } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { CutShapeKind, PdfCutout, PdfElement, PhotoElement, ProjectFile } from "../core/types";
import type { ImageEditorCtx, ViewController } from "../image/context";
import type { ToolState } from "../image/tool-state";
import type { PdfEditorCtx, PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
}
/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  session: ProjectSession;
  tools: Store<ToolState>;
  view: ViewController;
  ctx: ImageEditorCtx;
}
const pdfEdDev = (): PdfEditorDev | undefined => (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;

type Pt = { x: number; y: number };
/** Page space [x, y, w, h], points, y down. */
type Box = [number, number, number, number];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** The page's own rAF, taken before any block wraps it. */
const pageRaf = window.requestAnimationFrame.bind(window);
const frames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => pageRaf(() => r()));
};
/** Poll every 20 ms; `what` is evaluated only on timeout. */
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await sleep(20);
  }
}
const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string): E[] => Array.from(document.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
/** Laid out AND painted: a box, no display:none ancestor, not visibility:hidden. */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".home") ? "home" : "?";
}

/** The shelf's tiles in order (newest first), and their descriptions. */
const tiles = (): HTMLElement[] => $$<HTMLElement>(".elem-shelf .elem-shelf__tile");
const tileText = (t: HTMLElement): string => t.querySelector(".elem-shelf__place")?.getAttribute("aria-description") ?? "";

/** One mouse event sent to the element under the point (a real pointer's target). */
function sendPointer(view: PdfView, type: string, c: Pt, buttons: number): void {
  const target = document.elementFromPoint(c.x, c.y) ?? view.el;
  target.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: c.x,
      clientY: c.y,
      button: 0,
      buttons,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
    }),
  );
}
/** A press-drag-release from a to b over eight moves, one frame per move. */
async function dragClient(view: PdfView, a: Pt, b: Pt): Promise<void> {
  sendPointer(view, "pointerdown", a, 1);
  for (let i = 1; i <= 8; i++) {
    sendPointer(view, "pointermove", { x: a.x + ((b.x - a.x) * i) / 8, y: a.y + ((b.y - a.y) * i) / 8 }, 1);
    await frames(1);
  }
  sendPointer(view, "pointerup", b, 0);
  await frames(2);
}

/** Read a saved project file back as it is on disk. */
async function readSaved(path: string): Promise<{ text: string; json: ProjectFile }> {
  const res = await fetch(mediaUrl(path), { cache: "no-store" });
  if (!res.ok) throw new Error(`reading the saved project back failed: HTTP ${res.status}`);
  const text = await res.text();
  return { text, json: JSON.parse(text) as ProjectFile };
}

/**
 * Where two JSON values first differ ("$[98].cut[2]: 260.1 vs 260.2"), or
 * null when they hold the same data. Key order is not data: the app's Rust
 * side keeps `elements` as an opaque JSON value in a sorted map, so a project
 * file it writes, and a project it loads, lists every element's keys
 * alphabetically, while one built in the page lists them as written. A key
 * holding undefined counts as absent, as it does in JSON. Numbers match
 * within `rel` of their size: 0 for numbers that are exact in any JSON
 * (integers, short decimals); a cut drawn by a drag holds full 17-digit
 * doubles, which the Rust side's JSON reader may land one bit off.
 */
function jsonDiff(a: unknown, b: unknown, rel = 0, at = "$"): string | null {
  if (typeof a === "number" && typeof b === "number") {
    return a === b || Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b)) ? null : `${at}: ${a} vs ${b}`;
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return a === b ? null : `${at}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${at}: a list vs an object`;
    if (a.length !== b.length) return `${at}: ${a.length} vs ${b.length} entries`;
    for (let i = 0; i < a.length; i++) {
      const d = jsonDiff(a[i], b[i], rel, `${at}[${i}]`);
      if (d !== null) return d;
    }
    return null;
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)].filter((k) => ra[k] !== undefined || rb[k] !== undefined));
  for (const k of [...keys].sort()) {
    const d = jsonDiff(ra[k], rb[k], rel, `${at}.${k}`);
    if (d !== null) return d;
  }
  return null;
}
/** The relative slack for numbers that crossed the Rust side's JSON reader:
 *  far past its last-bit rounding (about 2e-16), far under any size a
 *  person could see. */
const PARSE_SLACK = 1e-12;

/** Two cuts on page 1, clear of each other and of the header line, neither square. */
const CUT_A: Box = [55, 50, 260, 120];
const CUT_B: Box = [110, 460, 240, 110];

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const SRC = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const PHOTO = `${fixturesDir}\\photo_o6_late.png`;
  const savedShape: CutShapeKind = settingsStore.get().cutShape;
  const made: string[] = [];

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
      console.error("elements autotest: cleanup did not finish", e);
    }
  };

  /** A PDF project of plain_3p.pdf, built the way New from a PDF builds one. */
  const basePdf = async (name: string): Promise<ProjectFile> => {
    assert(await ipc.pathExists(SRC).catch(() => false), "fixture missing (pdf/plain_3p.pdf) — run npm run fixtures");
    const stat = await ipc.fileStat(SRC);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    return createPdfProject(name, { path: SRC, size: stat!.size, mtimeMs: stat!.mtimeMs, pages: await countPages(SRC) });
  };

  /** Write `p` as a temporary project file and open it in its editor. */
  const writeAndOpen = async <D extends { session: ProjectSession }>(p: ProjectFile, dev: () => D | undefined, root: string): Promise<{ d: D; path: string }> => {
    await backHome();
    const path = await ipc.tempProjectPath(p.name);
    made.push(path);
    await ipc.saveProject(path, p);
    const prev = dev();
    navigate({ view: "editor", projectPath: path, temp: true });
    const d = await until(
      () => {
        const x = dev();
        return x && x !== prev && $(root) && x.session.project.name === p.name ? x : null;
      },
      8_000,
      () => `the editor on "${p.name}" — on screen: ${onScreen()}`,
    );
    return { d, path };
  };
  const openPdf = async (p: ProjectFile): Promise<{ d: PdfEditorDev; path: string; p1: string }> => {
    const o = await writeAndOpen(p, pdfEdDev, ".pdfed");
    const p1 = o.d.session.project.pdf!.pages[0]!.id;
    await until(() => o.d.view.overlay(p1) && rendered($(`#pdfed-stage .pdfv-page[data-key="${p1}"] > canvas.pdfv-canvas`)), 5_000, () => "page 1 painted");
    return { ...o, p1 };
  };
  /** Cut out with the rectangle, ready once the cross cursor says a press can cut. */
  const pdfCutout = async (d: PdfEditorDev): Promise<void> => {
    d.ctx.tools.update((s) => ({ ...s, tool: "cutout", cutShape: "rect" }));
    await frames(2);
    await until(() => d.view.el.classList.contains("pdfmk-cur-cross"), 2_000, () => "the cross cursor (the cut code loaded)");
  };
  /** One rectangle cut over `b` on page `key` by a real drag. */
  const cutBox = async (d: PdfEditorDev, key: string, b: Box): Promise<void> => {
    d.view.reveal(key, [...b]);
    await frames(2);
    const a = d.view.pageToClient(key, b[0], b[1]);
    const z = d.view.pageToClient(key, b[0] + b[2], b[1] + b[3]);
    assert(a !== null && z !== null, `the cut box ${b.join(", ")} is not on screen`);
    await dragClient(d.view, a!, z!);
  };

  try {
    await test("elements-older-file-untouched", async () => {
      const t0 = performance.now();
      const { EMPTY_TEXT } = await import("../ui/elements-shelf");
      const base = await basePdf(`Autotest elements older ${Date.now().toString(36)}`);
      assert(!("elements" in base), "a new PDF project already carries an elements key");
      const { d, path } = await openPdf(base);
      assert(!("elements" in d.session.project), "opening a project without elements added the key");
      assert($(".elem-shelf") === null, "a shelf node exists while Select is the tool");

      // Cut out: the section with its one line, no tile and no Clear all
      await pdfCutout(d);
      const empty = await until(() => $<HTMLElement>(".elem-shelf .elem-shelf__empty"), 3_000, () => `the empty shelf's line (shelf: ${$(".elem-shelf") ? "there" : "none"})`);
      assert(rendered(empty), "the empty shelf's line is not rendered (is the right-hand panel collapsed?)");
      assert(empty.textContent === EMPTY_TEXT, `the empty shelf reads "${empty.textContent}"`);
      assert(tiles().length === 0 && $(".elem-shelf .elem-shelf__clear") === null, `the empty shelf shows ${tiles().length} tiles and ${$(".elem-shelf .elem-shelf__clear") ? "a" : "no"} Clear all`);
      // any other tool takes the section away again
      d.ctx.tools.update((s) => ({ ...s, tool: "select" }));
      await frames(2);
      await until(() => $(".elem-shelf") === null, 2_000, () => "the shelf to go with Select");

      // an edit saved: the file has it, and still no elements key
      const p2 = d.session.project.pdf!.pages[1]!.id;
      d.session.commit((p) => ({ ...p, pdf: { ...p.pdf!, pages: p.pdf!.pages.map((pg) => (pg.id === p2 ? { ...pg, rotate: 90 as const } : pg)) } }));
      await d.session.save();
      const saved = await readSaved(path);
      assert(saved.json.pdf?.pages[1]?.rotate === 90, "the saved file does not hold the edit: the save did not happen");
      assert(!saved.text.includes('"elements"'), "a project nobody cut in saved an elements key");
      return `no shelf at rest; Cut out shows "${EMPTY_TEXT.slice(0, 24)}…" and no tile; Select removes it; the saved edit holds no elements key — ${ms(t0)}`;
    });

    await test("elements-limit-reopen", async () => {
      const t0 = performance.now();
      const { ELEMENTS_FULL_NOTICE } = await import("../core/elements");
      const base = await basePdf(`Autotest elements limit ${Date.now().toString(36)}`);
      const src = base.pdf!.sources[0]!.id;
      // 100 rectangles from pages 2 and 3, every box different and none square
      const written: PdfElement[] = Array.from({ length: 100 }, (_, i) => ({
        id: `e2e-el-${String(i).padStart(3, "0")}`,
        t: "pdf",
        src,
        page: 1 + (i % 2),
        cut: [20 + i, 560 + (i % 7) * 10, 61 + (i % 5), 31 + (i % 3)],
      }));
      const { d, path, p1 } = await openPdf({ ...base, elements: written });
      const els = (): readonly PdfElement[] => (d.session.project.elements ?? []) as readonly PdfElement[];
      const loaded = jsonDiff(els(), written);
      assert(loaded === null, `the 100 elements came back as ${els().length}, changed at ${loaded}: the load repaired a clean list`);

      // count every "keeps up to 100" notice from here on
      let notices = 0;
      const watch = new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.addedNodes) if (n instanceof HTMLElement && n.classList.contains("toast") && n.textContent === ELEMENTS_FULL_NOTICE) notices++;
        }
      });
      watch.observe(document.body, { childList: true, subtree: true });
      try {
        await pdfCutout(d);
        await until(() => tiles().length === 100, 3_000, () => `100 tiles on the shelf (${tiles().length})`);

        // the first cut: still 100, the oldest gone, the new one last
        await cutBox(d, p1, CUT_A);
        const pieceA = await until(
          () => (d.session.project.pdf!.annots[p1] ?? []).find((m): m is PdfCutout => m.t === "cutout"),
          3_000,
          () => "a cut-out on page 1",
        );
        const afterA = await until(() => (els().length === 100 && !els()[99]!.id.startsWith("e2e-el-") ? els() : null), 3_000, () => `the cut's element (${els().length} elements, newest ${els()[els().length - 1]?.id})`);
        assert(afterA[0]!.id === "e2e-el-001" && !afterA.some((e) => e.id === "e2e-el-000"), `after one cut the oldest is ${afterA[0]!.id}`);
        const newest = afterA[99]!;
        assert(newest.src === src && newest.page === pieceA.page && JSON.stringify(newest.cut) === JSON.stringify(pieceA.cut) && newest.shape === undefined, `the newest element ${JSON.stringify(newest)} is not the piece's cut ${JSON.stringify(pieceA.cut)}`);
        await until(() => notices >= 1, 2_000, () => "the notice after the 101st element");

        // the second cut: the next oldest goes, and no second notice
        await cutBox(d, p1, CUT_B);
        const afterB = await until(() => (els().length === 100 && els()[0]!.id === "e2e-el-002" ? els() : null), 3_000, () => `the second cut's element (oldest ${els()[0]?.id}, ${els().length} elements)`);
        assert(!afterB[98]!.id.startsWith("e2e-el-") && !afterB[99]!.id.startsWith("e2e-el-"), "the two newest elements are not the two cuts");
        await frames(2);
        assert(notices === 1, `the notice was shown ${notices} times for two cuts at the limit`);
        await until(() => tiles().length === 100, 2_000, () => `100 tiles after the cuts (${tiles().length})`);
        assert(tileText(tiles()[0]!).startsWith("Rectangle, page 1"), `the first tile reads "${tileText(tiles()[0]!)}", not the newest cut's`);

        // saved: exactly the session's list
        // (the two cuts' boxes come from a drag: full doubles, see jsonDiff)
        const kept = afterB;
        await d.session.save();
        const saved = await readSaved(path);
        const onDisk = jsonDiff(saved.json.elements, kept, PARSE_SLACK);
        assert(onDisk === null, `the saved file holds ${saved.json.elements?.length ?? 0} elements, not the session's 100: first difference ${onDisk}`);

        // the saved file opened again: the same 100, newest first, no notice
        const again = await openPdf(saved.json);
        const back = (again.d.session.project.elements ?? []) as readonly PdfElement[];
        const reopened = jsonDiff(back, kept, PARSE_SLACK);
        assert(reopened === null, `after the reopen ${back.length} elements, not the 100 that were saved: first difference ${reopened}`);
        assert($(".elem-shelf") === null, "the reopened editor shows a shelf while Select is the tool");
        await pdfCutout(again.d);
        await until(() => tiles().length === 100, 3_000, () => `100 tiles after the reopen (${tiles().length})`);
        const first = tiles()[0]!;
        assert(rendered(first), "the reopened shelf's first tile is not rendered (is the right-hand panel collapsed?)");
        assert(tileText(first).startsWith("Rectangle, page 1") && tileText(tiles()[2]!).startsWith("Rectangle, page "), `the reopened shelf starts "${tileText(first)}", "${tileText(tiles()[2]!)}"`);
        assert(notices === 1, `the reopen showed the notice again (${notices})`);
        again.d.ctx.tools.update((s) => ({ ...s, tool: "select" }));
        await frames(2);
        return `100 written → two cuts keep 100 (oldest now e2e-el-002), one notice; saved and reopened: the same 100, newest tile "${tileText(first)}" — ${ms(t0)}`;
      } finally {
        watch.disconnect();
      }
    });

    await test("elements-image-file-round-trip", async () => {
      const t0 = performance.now();
      const info = await ipc.probeMedia(PHOTO).catch(() => null);
      assert(info !== null && info.kind === "image" && info.width !== undefined && info.height !== undefined, "fixture missing (photo_o6_late.png) — run npm run fixtures");
      const { createBlankImageProject } = await import("../core/image-project");
      const { addPhotoLayer, renameLayer } = await import("../image/layers");
      const name = `Autotest elements image ${Date.now().toString(36)}`;
      const made1 = addPhotoLayer(createBlankImageProject(name, 300, 200, "transparent"), info!);

      // first as 0.9.6 writes it: no elements key, no shelf at rest, the
      // empty line under Cut out, and an edit saved writes no key
      const { EMPTY_TEXT } = await import("../ui/elements-shelf");
      assert(!("elements" in made1.project), "a new image project already carries an elements key");
      const older = await writeAndOpen(made1.project, imageDev, ".imged");
      assert(!("elements" in older.d.session.project), "opening an image project without elements added the key");
      assert($(".elem-shelf") === null, "a shelf node exists in the image editor while Select is the tool (older file)");
      older.d.tools.update((s) => ({ ...s, tool: "cutout" }));
      await frames(2);
      const empty = await until(() => $<HTMLElement>(".elem-shelf .elem-shelf__empty"), 3_000, () => `the image shelf's empty line (tool ${older.d.tools.get().tool})`);
      assert(rendered(empty) && empty.textContent === EMPTY_TEXT && tiles().length === 0, `the empty image shelf reads "${empty.textContent}" with ${tiles().length} tiles`);
      older.d.tools.update((s) => ({ ...s, tool: "select" }));
      await frames(2);
      await until(() => $(".elem-shelf") === null, 2_000, () => "the empty image shelf to go with Select");
      older.d.session.commit((p) => renameLayer(p, made1.trackId, "Older photo"));
      await older.d.session.save();
      const olderSaved = await readSaved(older.path);
      assert(olderSaved.text.includes('"Older photo"'), "the older image file's save did not happen");
      assert(!olderSaved.text.includes('"elements"'), "an image project nobody cut in saved an elements key");

      const media = { path: info!.path, size: info!.size, mtimeMs: info!.mtimeMs, width: info!.width!, height: info!.height! };
      const written: PhotoElement[] = [
        { id: "e2e-ph-plain", t: "photo", media, box: [4, 3, 40, 24], look: { scale: 1.5, rotate: 0 } },
        { id: "e2e-ph-ellipse", t: "photo", media, box: [10, 6, 30, 20], look: { scale: 0.75, sy: 1.4, rotate: 90, flipH: true }, shape: { k: "ellipse" } },
      ];
      const { d, path } = await writeAndOpen({ ...made1.project, elements: written }, imageDev, ".imged");
      // every number here is exact in JSON: no slack
      const opened = jsonDiff(d.session.project.elements, written);
      assert(opened === null, `the photo elements came back changed at ${opened}: ${JSON.stringify(d.session.project.elements)}`);
      // the file as the app first wrote it, for the byte compare below
      const first = await readSaved(path);
      assert($(".elem-shelf") === null, "a shelf node exists in the image editor while Select is the tool");

      d.tools.update((s) => ({ ...s, tool: "cutout" }));
      await frames(2);
      await until(() => tiles().length === 2, 3_000, () => `two tiles on the image shelf (${tiles().length}; tool ${d.tools.get().tool})`);
      assert(rendered(tiles()[0]!), "the image shelf's first tile is not rendered");
      d.tools.update((s) => ({ ...s, tool: "select" }));
      await frames(2);
      await until(() => $(".elem-shelf") === null, 2_000, () => "the image shelf to go with Select");

      d.session.commit((p) => renameLayer(p, made1.trackId, "Kept photo"));
      await d.session.save();
      const saved = await readSaved(path);
      assert(saved.text.includes('"Kept photo"'), "the saved file does not hold the rename: the save did not happen");
      const resaved = jsonDiff(saved.json.elements, written);
      assert(resaved === null, `the saved elements changed at ${resaved}: ${JSON.stringify(saved.json.elements)}`);
      // both files were written by the same Rust side, keys in the same order:
      // the edit's save left the elements' text exactly as it was
      assert(JSON.stringify(saved.json.elements) === JSON.stringify(first.json.elements), "the edit's save rewrote the elements' text");
      return `an image file without elements opens and saves without the key; two photo elements opened untouched, two tiles under Cut out and none under Select, saved unchanged (by value, and as text against the file first written) — ${ms(t0)}`;
    });
  } finally {
    closeMenu();
    await backHome();
    for (const p of made) await ipc.deleteProject(p).catch(() => {});
    if (settingsStore.get().cutShape !== savedShape) await updateSettings({ cutShape: savedShape }).catch(() => {});
  }
}
