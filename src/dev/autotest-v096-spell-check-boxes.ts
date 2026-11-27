// E2E blocks for 0.9.6: Check spelling in the text boxes. DEV-only: imported
// lazily by autotest-v096.ts.
//
// Settings' "Check spelling" reaches every box the user types content into:
// a PDF text box, the Fill forms fields, an image text and both video text
// fields, while names and page numbers stay unchecked. The setting is changed
// in memory only (settingsStore.set, never written to disk) and put back in
// every finally.
//
// What these blocks can see: the `spellcheck` the engine reports for the box
// (for a Fill forms input, the value it inherits from its layer), that the
// box is the element on top at its centre, that a right press on it keeps the
// native menu (the app suppresses it everywhere else), and that pictures of
// the page or the canvas are the same with the checker on and off. What they
// cannot see: the squiggles themselves and the native menu, which are paint
// only and need a focused, visible window (CHECK IN APP).
//
// NOTHING under src/pdf, src/image or src/editor is imported statically:
// each block reaches what it drives with `await import(...)` (type-only
// imports are erased). Every block works on its own temporary project and
// ends on Home with it deleted.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { addGeneratedMedia, createProject, insertClip, makeClip, topVideoTrack } from "../core/project";
import { currentSession, settingsStore, type ProjectSession } from "../core/session";
import type { Store } from "../core/store";
import type { PdfAnnot } from "../core/types";
import type { ImageEditorCtx, ViewController } from "../image/context";
import type { Layer } from "../image/layers";
import type { ToolState } from "../image/tool-state";
import type { PdfDoc, PdfEditorCtx, PdfView } from "../pdf/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { DevHook } from "./autotest";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the PDF editor publishes on window while mounted (shell.ts, DEV). */
interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
  docs: ReadonlyMap<string, PdfDoc>;
}
/** What the image editor publishes on window while mounted (image-editor.ts, DEV). */
interface ImageDev {
  session: ProjectSession;
  tools: Store<ToolState>;
  view: ViewController;
  selection: Store<string | null>;
  canvas: HTMLCanvasElement;
  ctx: ImageEditorCtx;
  renderNow(): void;
  layers(): readonly Layer[];
}
/** The video editor's hook, with the member DevHook does not type. */
type VideoDev = DevHook & { timeline: { select(id: string | null): void } };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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

const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E[] => Array.from(root.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

const pdfEdDev = (): PdfEditorDev | undefined => (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
const imageDev = (): ImageDev | undefined => (window as unknown as { __tarotingImageDev?: ImageDev }).__tarotingImageDev;
const videoDev = (): VideoDev | undefined => (window as unknown as { __tarotingDev?: VideoDev }).__tarotingDev;

/** The element hit at an element's own centre. */
function hitAtCentreOf(el: Element): Element | null {
  const r = el.getBoundingClientRect();
  return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
}

/** A user's click on a control: pointer/mouse down and up at its centre, then
 *  the click, after a hit test that it is on top. */
function pressEl(el: HTMLElement, what: string, assert: Wave1Ctx["assert"]): void {
  el.scrollIntoView({ block: "nearest" });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  assert(hit !== null && el.contains(hit), `${what}: its centre shows ${describeEl(hit)}, not the control`);
  const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
  el.dispatchEvent(new PointerEvent("pointerdown", { ...o, buttons: 1 }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...o, buttons: 1, detail: 1 }));
  el.dispatchEvent(new PointerEvent("pointerup", o));
  el.dispatchEvent(new MouseEvent("mouseup", { ...o, detail: 1 }));
  el.dispatchEvent(new MouseEvent("click", { ...o, detail: 1 }));
}

/** A left press at a client point, delivered to what is THERE. */
function pressAt(x: number, y: number): Element | null {
  const hit = document.elementFromPoint(x, y);
  if (!hit) return null;
  const init: PointerEventInit = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", isPrimary: true };
  hit.dispatchEvent(new PointerEvent("pointerdown", init));
  hit.dispatchEvent(new PointerEvent("pointerup", { ...init, buttons: 0 }));
  return hit;
}

/** A key as the keyboard sends it, at `target`. */
function keyOn(target: EventTarget, key: string): KeyboardEvent {
  const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
  const e = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, composed: true });
  target.dispatchEvent(e);
  target.dispatchEvent(new KeyboardEvent("keyup", { key, code, bubbles: true, cancelable: true, composed: true }));
  return e;
}

/** Type through the browser's editing pipeline (beforeinput / input). */
function typeText(el: HTMLElement, s: string): boolean {
  if (document.activeElement !== el) el.focus();
  return document.execCommand("insertText", false, s);
}

/** A right press on `el` keeps the native menu (the window listener in
 *  main.ts cancels it everywhere but on editable text): true when nothing
 *  cancelled the event. */
function keepsNativeMenu(el: Element): boolean {
  const r = el.getBoundingClientRect();
  const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
  el.dispatchEvent(ev);
  return !ev.defaultPrevented;
}

/** The spellcheck the engine reports: an element's own, or the one it
 *  inherits from the nearest ancestor that sets it. */
const spell = (el: HTMLElement): boolean => el.spellcheck;

/** Check spelling on or off, in memory only. */
const setSpell = (on: boolean): void => settingsStore.set({ ...settingsStore.get(), spellCheck: on });

interface Luma {
  w: number;
  h: number;
  y: Uint8ClampedArray;
}
function lumaOf(data: Uint8ClampedArray, w: number, h: number): Luma {
  const y = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) y[i] = 0.299 * data[i * 4]! + 0.587 * data[i * 4 + 1]! + 0.114 * data[i * 4 + 2]!;
  return { w, h, y };
}
/** Dark pixels (< 128) inside [x0,x1)×[y0,y1). */
function darkIn(l: Luma, x0: number, y0: number, x1: number, y1: number): number {
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(l.h, y1); y++) for (let x = Math.max(0, x0); x < Math.min(l.w, x1); x++) if (l.y[y * l.w + x]! < 128) n++;
  return n;
}
/** Pixels that differ by more than 2 levels inside [x0,x1)×[y0,y1). */
function differIn(a: Luma, b: Luma, x0: number, y0: number, x1: number, y1: number): number {
  let n = 0;
  for (let y = Math.max(0, y0); y < Math.min(a.h, b.h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(a.w, b.w, x1); x++) if (Math.abs(a.y[y * a.w + x]! - b.y[y * b.w + x]!) > 2) n++;
  }
  return n;
}
/** A PNG blob, decoded. */
async function decode(blob: Blob): Promise<{ w: number; h: number; data: Uint8ClampedArray }> {
  const bmp = await createImageBitmap(blob);
  const oc = new OffscreenCanvas(bmp.width, bmp.height);
  const g = oc.getContext("2d")!;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  return { w: oc.width, h: oc.height, data: g.getImageData(0, 0, oc.width, oc.height).data };
}

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const fx = (name: string): string => `${fixturesDir}\\pdf\\${name}`;

  /** Close dialogs, discard a temp session, park on Home, delete `paths`.
   *  Never throws. */
  const backHome = async (paths: readonly string[] = []): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"], [data-cancel], [data-close], [data-close-btn]');
        if (out) out.click();
        else b.remove();
      }
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor") && !$("#vw") && !$(".settings"), 5_000, () => `Home (${onScreen()})`);
    } catch (e) {
      console.error("spell check autotest: cleanup did not finish", e);
    }
    for (const p of paths) if (p) await ipc.deleteProject(p).catch(() => {});
  };

  /* ================================================================ */
  /* The PDF editor (one mount for blocks 1 and 2)                     */
  /* ================================================================ */

  let edPath = "";
  /** form_acro.pdf's "name" field, in page space (y down): pdf-lib placed it
   *  at x 160, y 750, 300 x 22 on A4 (841.89 pt high), y up. */
  const NAME_FIELD = { x: 160, y: 841.89 - 772, w: 300, h: 22 };
  /** An empty part of form_acro.pdf's page, away from the field. */
  const BOX_AT = { x: 72, y: 300 };

  const ensureEditor = async (): Promise<PdfEditorDev> => {
    const up = pdfEdDev();
    if (up && $(".pdfed") && currentSession.get() === up.session) return up;
    await backHome();
    const src = fx("form_acro.pdf");
    const stat = await ipc.fileStat(src);
    assert(stat !== null, "form_acro.pdf could not be stat'ed (run npm run fixtures)");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const pages = await countPages(src);
    const project = createPdfProject("Autotest spell PDF", { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages });
    edPath = await ipc.tempProjectPath("Autotest spell PDF");
    await ipc.saveProject(edPath, project);
    const prev = pdfEdDev();
    navigate({ view: "editor", projectPath: edPath, temp: true });
    return until(
      () => {
        const d = pdfEdDev();
        return d && d !== prev && $(".pdfed") && $("#ed-save") ? d : null;
      },
      8_000,
      () => `the PDF editor on form_acro.pdf — ${onScreen()}`,
    );
  };
  const tearDownEditor = async (): Promise<void> => {
    await backHome(edPath ? [edPath] : []);
    edPath = "";
  };
  const firstPageId = (d: PdfEditorDev): string => d.session.project.pdf!.pages[0]!.id;
  const editDiv = (): HTMLElement | null => $(".pdfmk-text-edit");

  /** Press on page `key` at a page point with the current tool (a real
   *  pointer down / up on what is there). */
  const pressPage = async (d: PdfEditorDev, key: string, x: number, y: number): Promise<{ x: number; y: number }> => {
    d.view.reveal(key, [x, y - 20, 220, 120]);
    await frames(2);
    const c = await until(() => d.view.pageToClient(key, x, y), 2_000, () => `page point ${x},${y} to map to the screen`);
    const target = document.elementFromPoint(c.x, c.y);
    assert(target !== null && d.view.el.contains(target), `page point ${x},${y} shows ${describeEl(target)}, not the page strip`);
    const o = { bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, button: 0, pointerId: 1, pointerType: "mouse", isPrimary: true };
    target!.dispatchEvent(new PointerEvent("pointerdown", { ...o, buttons: 1 }));
    target!.dispatchEvent(new PointerEvent("pointerup", o));
    return c;
  };
  /** Re-open the text mark `id` the way a user does: Select, double-click it. */
  const reopenBox = async (d: PdfEditorDev, key: string, m: Extract<PdfAnnot, { t: "text" }>): Promise<HTMLElement> => {
    d.ctx.tools.update((s) => (s.tool === "select" ? s : { ...s, tool: "select" }));
    await frames(1);
    d.view.reveal(key, [m.x, m.y, m.w, m.h]);
    await frames(2);
    // inside the box, clear of the selection frame's edge handles
    const c = await until(() => d.view.pageToClient(key, m.x + Math.min(40, m.w / 2), m.y + m.h / 2), 2_000, () => "the box to map to the screen");
    const target = document.elementFromPoint(c.x, c.y);
    assert(target !== null && d.view.el.contains(target), `the box's place shows ${describeEl(target)}, not the page strip`);
    target!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, composed: true, clientX: c.x, clientY: c.y, button: 0, detail: 2 }));
    const div = await until(() => {
      const e = d.ctx.textEdit.get();
      const el = editDiv();
      return e && e.id === m.id && rendered(el) ? el : null;
    }, 2_000, () => `the box to open for editing on a double-click (textEdit ${d.ctx.textEdit.get()?.id ?? "null"})`);
    div.focus();
    return div;
  };
  const closeBox = async (d: PdfEditorDev, div: HTMLElement): Promise<void> => {
    keyOn(div, "Escape");
    await until(() => (!d.ctx.textEdit.get() && !editDiv() ? true : null), 1_500, () => "the text box to close on Escape");
  };
  /** Page 1 as the page picture path draws it (from the model only). */
  const pagePicture = async (d: PdfEditorDev): Promise<{ w: number; h: number; data: Uint8ClampedArray }> => {
    const { renderPageImage } = await import("../pdf/editor/page-image");
    // form_acro.pdf is A4: about one pixel per point
    return decode(await renderPageImage(d.session.project, { page: 1, w: 595, h: 842, type: "image/png", quality: 100 }));
  };

  await test("spell-check-pdf-text-box", async () => {
    const t0 = performance.now();
    const was = settingsStore.get().spellCheck;
    let restoreTools: (() => void) | null = null;
    try {
      setSpell(true);
      const d = await ensureEditor();
      const key = firstPageId(d);
      d.ctx.textEdit.get()?.commit();
      d.ctx.selection.set([]);
      const before = d.ctx.tools.get();
      restoreTools = () => d.ctx.tools.set(before);
      // A plain look that prints dark ink: Segoe UI 14 pt black, no fill / border.
      d.ctx.tools.update((s) => {
        const { fontId: _drop, ...rest } = s;
        void _drop;
        return { ...rest, tool: "text", font: "Segoe UI", sizes: { ...s.sizes, text: 14 }, colors: { ...s.colors, text: "#000000" }, textBg: null, textBorder: null, opacity: { ...s.opacity, text: 1 } };
      });
      await frames(1);

      // A new box, typed into the way the keyboard does.
      await pressPage(d, key, BOX_AT.x, BOX_AT.y);
      const open = await until(() => {
        const e = d.ctx.textEdit.get();
        const div = editDiv();
        return e && e.draft && rendered(div) ? { div: div!, id: e.id } : null;
      }, 2_000, () => `a new text box editor (.pdfmk-text-edit ${editDiv() ? "present" : "absent"})`);
      const TYPED = "Teh qiuck brwn";
      const how = typeText(open.div, TYPED) ? "execCommand" : "refused";
      await frames(1);
      const shown = (open.div.textContent ?? "").replace(/\n$/, "");
      assert(shown === TYPED, `typed "${TYPED}" (${how}) but the box holds "${shown}"`);
      assert(spell(open.div) === true, `with Check spelling on the open box reports spellcheck ${spell(open.div)}`);
      const hit = hitAtCentreOf(open.div);
      assert(hit !== null && open.div.contains(hit), `the open box's centre shows ${describeEl(hit)}, not the box`);
      assert(keepsNativeMenu(hit!), `a right press on the box was cancelled: the native menu (where suggestions appear) would not open`);
      await closeBox(d, open.div);
      const { pageAnnots } = await import("../pdf/model");
      const mark = pageAnnots(d.session.project, key).find((a) => a.id === open.id);
      assert(mark?.t === "text" && mark.text === TYPED, `after Escape the page holds ${mark ? JSON.stringify(mark).slice(0, 120) : "no box"} under ${open.id}`);
      const m = mark as Extract<PdfAnnot, { t: "text" }>;

      // The page picture with the box open and focused (squiggles allowed on
      // screen) against the same page with the checker off and no box open:
      // the picture path reads the model only, so they are the same.
      const div2 = await reopenBox(d, key, m);
      assert(spell(div2) === true, `the re-opened box reports spellcheck ${spell(div2)} with the setting on`);
      const withBox = await pagePicture(d);
      await closeBox(d, div2);
      setSpell(false);
      const plain = await pagePicture(d);
      assert(withBox.w === plain.w && withBox.h === plain.h, `the two pictures are ${withBox.w}x${withBox.h} and ${plain.w}x${plain.h}`);
      let diff = 0;
      for (let i = 0; i < withBox.data.length; i++) if (withBox.data[i] !== plain.data[i]) diff++;
      assert(diff === 0, `the page picture with the box open differs from the one with Check spelling off in ${diff} bytes`);
      const k = withBox.w / 595.28;
      const ink = darkIn(lumaOf(withBox.data, withBox.w, withBox.h), Math.floor(m.x * k), Math.floor(m.y * k), Math.ceil((m.x + m.w) * k), Math.ceil((m.y + m.h) * k));
      assert(ink > 30, `only ${ink} dark pixels inside the box on the page picture: the text did not print`);

      // Off: the box re-opened reports false.
      const div3 = await reopenBox(d, key, m);
      assert(spell(div3) === false, `with Check spelling off the re-opened box reports spellcheck ${spell(div3)}`);
      await closeBox(d, div3);

      // Not content: the page number box stays unchecked with the setting on.
      setSpell(true);
      const pageBox = $<HTMLInputElement>("#pdfed-page");
      assert(pageBox !== null, "no #pdfed-page box");
      assert(spell(pageBox!) === false, `the page number box reports spellcheck ${spell(pageBox!)} with Check spelling on`);
      return `on: the open box spellcheck true, on top at its centre (${describeEl(hit)}), right press not cancelled; page picture with the box open == checker off and closed (0 of ${withBox.data.length} bytes differ, ${ink} ink px in the box); off: re-opened box false; #pdfed-page false — ${ms(t0)}`;
    } finally {
      const d = pdfEdDev();
      try {
        d?.ctx.textEdit.get()?.commit();
      } catch {
        // gone with the editor
      }
      restoreTools?.();
      setSpell(was !== false);
      // The editor stays up for the next block.
    }
  });

  await test("spell-check-fill-forms", async () => {
    const t0 = performance.now();
    const was = settingsStore.get().spellCheck;
    let switched = false;
    const theSwitch = (): Promise<HTMLInputElement> =>
      until(() => {
        const i = $<HTMLInputElement>("#pdfed-fill-forms");
        return i && i.isConnected && rendered(i.closest(".insp-field")) && !i.disabled ? i : null;
      }, 2_000, () => "the Fill forms switch to show, enabled, in the right panel");
    const nameField = (): Promise<HTMLInputElement> =>
      until(() => {
        const i = $<HTMLInputElement>(`#pdfed-stage .annotationLayer [data-element-id="9R"]`);
        return i && rendered(i) ? i : null;
      }, 4_000, () => `the "name" widget (9R) as an input — widgets: ${$$("#pdfed-stage .annotationLayer [data-element-id]").map((e) => e.getAttribute("data-element-id")).join(",") || "none"}`);
    try {
      setSpell(true);
      const d = await ensureEditor();
      const key = firstPageId(d);
      await until(() => d.ctx.hasForms.get() || null, 4_000, () => "form_acro.pdf to be detected as fillable (hasForms)");
      d.ctx.textEdit.get()?.commit();
      d.ctx.selection.set([]);
      d.ctx.pageSelection.set([]);
      d.ctx.tools.update((t) => (t.tool === "select" ? t : { ...t, tool: "select" }));
      d.view.reveal(key, [NAME_FIELD.x, NAME_FIELD.y, NAME_FIELD.w, NAME_FIELD.h]);

      (await theSwitch()).click();
      switched = true;
      assert(d.ctx.mode.get() === "forms", `the switch was clicked but the mode is "${d.ctx.mode.get()}"`);
      const on = await nameField();
      const hit = hitAtCentreOf(on);
      assert(hit === on, `the name field's centre shows ${describeEl(hit)} — the widget is covered`);
      assert(spell(on) === true, `with Check spelling on the form field reports spellcheck ${spell(on)}`);
      assert(keepsNativeMenu(on), "a right press on the form field was cancelled");

      // Off, the setting off, on again: the layer is rebuilt and follows it.
      (await theSwitch()).click();
      switched = false;
      assert(d.ctx.mode.get() === "annotate", `the switch was clicked off but the mode is "${d.ctx.mode.get()}"`);
      setSpell(false);
      // No person clicks twice inside one task: let the panel settle after the
      // mode change, then click the switch that is in the page NOW (a switch
      // found before the wait may already have been replaced).
      await theSwitch();
      await frames(2);
      const again = $<HTMLInputElement>("#pdfed-fill-forms");
      assert(again !== null && again.isConnected && !again.disabled, "the Fill forms switch is not in the right panel after the mode went back to annotate");
      again!.click();
      switched = true;
      assert(d.ctx.mode.get() === "forms", `the switch was clicked on again but the mode is "${d.ctx.mode.get()}"`);
      // the layer built for Fill forms on is a new one: wait for ITS field
      const off = await until(() => {
        const i = $<HTMLInputElement>(`#pdfed-stage .annotationLayer [data-element-id="9R"]`);
        return i && i !== on && rendered(i) ? i : null;
      }, 4_000, () => {
        const layers = $$("#pdfed-stage .annotationLayer");
        const ids = $$("#pdfed-stage .annotationLayer [data-element-id]").map((e) => `${e.tagName.toLowerCase()}#${e.getAttribute("data-element-id")}`);
        const sw = $<HTMLInputElement>("#pdfed-fill-forms");
        return (
          `a new "name" widget (9R) after Fill forms came back on (the old one is ${on.isConnected ? "still in place" : "gone"}; ` +
          `mode ${d.ctx.mode.get()}, view forms class ${$("#pdfed-stage .pdfv--forms") ? "on" : "off"}, ` +
          `${layers.length} annotation layer(s), widgets [${ids.join(",") || "none"}], ` +
          `switch ${sw ? `checked=${sw.checked} disabled=${sw.disabled}` : "missing"})`
        );
      });
      assert(spell(off) === false, `with Check spelling off the rebuilt form field reports spellcheck ${spell(off)}`);
      return `on: 9R on top at its centre, spellcheck true, right press kept; rebuilt with the setting off: spellcheck false — ${ms(t0)}`;
    } finally {
      try {
        if (switched) $<HTMLInputElement>("#pdfed-fill-forms")?.click();
      } catch {
        // gone with the editor
      }
      setSpell(was !== false);
      await tearDownEditor();
    }
  });

  /* ================================================================ */
  /* The image editor                                                  */
  /* ================================================================ */

  const W = 301;
  const H = 203;

  /** `actual()` centres the canvas on half a device pixel when the stage's
   *  side has the other parity; move it by that half pixel through the
   *  user's own pan, so stage reads land on whole pixels. */
  const alignPan = async (dev: ImageDev): Promise<void> => {
    const v = dev.view.store.get();
    const dx = Math.round(v.panX) - v.panX;
    const dy = Math.round(v.panY) - v.panY;
    if (dx === 0 && dy === 0) return;
    dev.view.panBy(dx / v.dpr, dy / v.dpr);
    const p = dev.view.store.get();
    if (!Number.isInteger(p.panX) || !Number.isInteger(p.panY)) dev.view.store.set({ ...p, panX: Math.round(p.panX), panY: Math.round(p.panY) });
    await frames(2);
  };
  /** The stage's canvas region at zoom 1, as luma. */
  const stageLuma = (dev: ImageDev): Luma | string => {
    dev.renderNow();
    const v = dev.view.store.get();
    if (v.zoom !== 1) return `zoom ${v.zoom}, not 1 after actual()`;
    if (!Number.isInteger(v.panX) || !Number.isInteger(v.panY)) return `the canvas sits at (${v.panX}, ${v.panY}), not on whole device pixels`;
    if (v.panX < 0 || v.panY < 0 || v.panX + W > dev.canvas.width || v.panY + H > dev.canvas.height) return `the canvas at zoom 1 does not fit the ${dev.canvas.width}x${dev.canvas.height} stage`;
    return lumaOf(dev.canvas.getContext("2d")!.getImageData(v.panX, v.panY, W, H).data, W, H);
  };

  await test("spell-check-image-text", async () => {
    const t0 = performance.now();
    const was = settingsStore.get().spellCheck;
    const paths: string[] = [];
    try {
      setSpell(true);
      const { createBlankImageProject } = await import("../core/image-project");
      const name = "Autotest spell image";
      const path = await ipc.tempProjectPath(name);
      paths.push(path);
      await ipc.saveProject(path, createBlankImageProject(name, W, H, "#ffffff"));
      const prev = imageDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      const dev = await until(() => {
        const d = imageDev();
        return d && d !== prev && $(".imged") ? d : null;
      }, 8_000, () => `the image editor — on screen: ${onScreen()}`);
      await frames(2);
      dev.view.actual();
      await frames(2);
      await alignPan(dev);

      // Text tool, a click at canvas (60, 80), typed in.
      keyOn(document.body, "t");
      await frames(1);
      assert(dev.tools.get().tool === "text", `T left the tool at ${dev.tools.get().tool}`);
      const at = dev.view.canvasToClient(60, 80);
      const pressed = pressAt(at.x, at.y);
      assert(pressed !== null && pressed.classList.contains("imged-textsurface"), `the press landed on ${describeEl(pressed)}, not the Text tool's surface`);
      const ed = await until(() => $<HTMLElement>(".imged-textedit"), 1_000, () => "the in-place text editor to open");
      assert(typeText(ed, "Teh qiuck"), "execCommand insertText was refused");
      await frames(1);
      assert(spell(ed) === true, `with Check spelling on the image text reports spellcheck ${spell(ed)}`);
      const hit = hitAtCentreOf(ed);
      assert(hit !== null && ed.contains(hit), `the text's centre shows ${describeEl(hit)}, not the editor`);
      assert(keepsNativeMenu(hit!), "a right press on the image text was cancelled");
      const layer = dev.layers().find((l) => l.kind === "text");
      assert(layer !== undefined, "no text layer after typing");
      const { layerToCanvas } = await import("../image/geom");
      const mtx = layerToCanvas(layer!.transform, layer!.media.width!, layer!.media.height!, W, H);
      const box = [Math.floor(mtx[4]), Math.floor(mtx[5]), Math.ceil(mtx[4] + layer!.media.width!), Math.ceil(mtx[5] + layer!.media.height!)] as const;
      const a = stageLuma(dev);
      assert(typeof a !== "string", String(a));
      const inkA = darkIn(a as Luma, ...box);
      assert(inkA > 40, `only ${inkA} dark pixels in the text's box on the stage`);

      // Land it, the setting off, open it again with Edit text.
      const esc = keyOn(ed, "Escape");
      assert(esc.defaultPrevented, "the editor did not take its Escape");
      await until(() => !$(".imged-textedit") || null, 1_000, () => "the editor to close on Escape");
      setSpell(false);
      const editBtn = await until(() => {
        const b = $<HTMLButtonElement>(".imged-text-edit-btn");
        return b && rendered(b) && !b.disabled ? b : null;
      }, 2_000, () => "the inspector's Edit text button");
      pressEl(editBtn, "the Edit text button", assert);
      const ed2 = await until(() => {
        const e = $(".imged-textedit");
        return e && e !== ed && rendered(e) ? e : null;
      }, 1_000, () => "the text to open again from Edit text");
      assert(spell(ed2) === false, `with Check spelling off the re-opened text reports spellcheck ${spell(ed2)}`);
      await frames(1);
      const b = stageLuma(dev);
      assert(typeof b !== "string", String(b));
      const changed = differIn(a as Luma, b as Luma, ...box);
      assert(changed <= 2, `the stage over the text's box changed in ${changed} pixels between the checker on and off`);
      keyOn(ed2, "Escape");
      return `on: .imged-textedit spellcheck true, on top at its centre, right press kept, ${inkA} ink px in its box; off (opened by Edit text): spellcheck false, ${changed} px of the box differ — ${ms(t0)}`;
    } finally {
      setSpell(was !== false);
      await backHome(paths);
    }
  });

  /* ================================================================ */
  /* The video editor                                                  */
  /* ================================================================ */

  await test("spell-check-video-text", async () => {
    const t0 = performance.now();
    const was = settingsStore.get().spellCheck;
    const paths: string[] = [];
    try {
      setSpell(true);
      // A project with one text clip on the timeline.
      let p = createProject("Autotest spell video");
      const made = addGeneratedMedia(
        p,
        { type: "text", text: "Teh qiuck", fontFamily: "Arial", sizePx: 48, color: "#ffffff", bold: false, italic: false },
        220,
        60,
        "Text: Teh qiuck",
      );
      p = made.project;
      const clip = makeClip(made.media, 0);
      p = insertClip(p, topVideoTrack(p).id, clip);
      const path = await ipc.tempProjectPath("Autotest spell video");
      paths.push(path);
      await ipc.saveProject(path, p);
      const prev = videoDev();
      navigate({ view: "editor", projectPath: path, temp: true });
      const d = await until(() => {
        const h = videoDev();
        return h && h !== prev && $(".editor") && !$(".pdfed") && !$(".imged") && $("#ed-save") ? h : null;
      }, 8_000, () => `the video editor — ${onScreen()}`);

      // The Add text dialog, both ways.
      const dialogField = async (): Promise<HTMLTextAreaElement> => {
        pressEl(await until(() => {
          const b = $<HTMLButtonElement>("#ed-add-text");
          return b && rendered(b) ? b : null;
        }, 2_000, () => "the media bin's Text button"), "the Text button", assert);
        return until(() => {
          const t = $<HTMLTextAreaElement>(".modal-backdrop .gen-textarea");
          return t && rendered(t) ? t : null;
        }, 2_000, () => "the Add text dialog's text field");
      };
      const closeDialog = async (): Promise<void> => {
        $<HTMLElement>(".modal-backdrop [data-close]")?.click();
        await until(() => !$(".modal-backdrop") || null, 1_000, () => "the Add text dialog to close");
      };
      const dOn = await dialogField();
      const dHit = hitAtCentreOf(dOn);
      assert(dHit === dOn, `the dialog's text field centre shows ${describeEl(dHit)}`);
      assert(spell(dOn) === true, `with Check spelling on the Add text field reports spellcheck ${spell(dOn)}`);
      assert(keepsNativeMenu(dOn), "a right press on the Add text field was cancelled");
      await closeDialog();
      setSpell(false);
      const dOff = await dialogField();
      assert(spell(dOff) === false, `with Check spelling off the Add text field reports spellcheck ${spell(dOff)}`);
      await closeDialog();

      // The inspector's Text field for the clip, both ways (built when the
      // clip is selected).
      const inspectorField = async (old: HTMLTextAreaElement | null): Promise<HTMLTextAreaElement> => {
        d.timeline.select(null);
        await frames(1);
        d.timeline.select(clip.id);
        return until(() => {
          const t = $<HTMLTextAreaElement>("#ed-inspector .gen-textarea");
          return t && t !== old && rendered(t) ? t : null;
        }, 2_000, () => `the inspector's Text field (inspector shows: ${$$("#ed-inspector .insp-field label").map((l) => l.textContent?.trim()).join(", ") || "nothing"})`);
      };
      const iOff = await inspectorField(null);
      assert(spell(iOff) === false, `with Check spelling off the inspector's Text field reports spellcheck ${spell(iOff)}`);
      setSpell(true);
      const iOn = await inspectorField(iOff);
      assert(spell(iOn) === true, `with Check spelling on the inspector's Text field reports spellcheck ${spell(iOn)}`);
      const iHit = hitAtCentreOf(iOn);
      assert(iHit === iOn, `the inspector's Text field centre shows ${describeEl(iHit)}`);

      // Not content: the project name stays unchecked with the setting on.
      const nameEl = await until(() => {
        const n = $("#ed-name");
        return n && rendered(n) ? n : null;
      }, 1_000, () => "the project name");
      nameEl.click();
      const rename = await until(() => $<HTMLInputElement>(".editor__name-input"), 1_000, () => "the project rename field");
      assert(spell(rename) === false, `the project rename field reports spellcheck ${spell(rename)} with Check spelling on`);
      keyOn(rename, "Escape");
      return `Add text: on true, off false (on top, right press kept); inspector Text: off false, on true (on top); rename field false — ${ms(t0)}`;
    } finally {
      setSpell(was !== false);
      await backHome(paths);
    }
  });
}
