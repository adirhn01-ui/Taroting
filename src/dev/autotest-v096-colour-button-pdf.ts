// E2E blocks for 0.9.6: colour-button-pdf. DEV-only: imported lazily by
// autotest-v096.ts.
//
// The PDF inspector's colour button, read off the screen: a selected text
// box's Color row ends with a button that shows the hex and that a pointer
// reaches; it opens the shared picker with the hex field focused and its text
// selected, the eyedropper beside it; a typed code recolours the box's
// rendered text before any history step, Enter lands one step, Done keeps it
// and adds it to the recent colours; Escape after a preview puts the rendered
// colour back with no step. Each block opens its own temporary project on
// plain_3p.pdf with one text box, and goes back Home (discarding it) in
// `finally`; the recent colours are put back as they were.
//
// Nothing under src/pdf is imported statically (the PDF editor and pdf.js are
// lazy chunks); type-only imports are erased.

import { invoke } from "@tauri-apps/api/core";
import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { currentSession, settingsStore, updateSettings, type ProjectSession } from "../core/session";
import type { PdfAnnot } from "../core/types";
import { closeMenu } from "../ui/menu";
import { discardTempSession } from "../ui/temp-project";
import type { PdfEditorCtx, PdfView } from "../pdf/types";
import type { Wave1Ctx } from "./autotest-wave1";

interface PdfEditorDev {
  session: ProjectSession;
  ctx: PdfEditorCtx;
  view: PdfView;
}
function pdfEdDev(): PdfEditorDev | undefined {
  return (window as unknown as { __tarotingPdfDev?: PdfEditorDev }).__tarotingPdfDev;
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
const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;

/** Laid out AND painted: a box, no display:none ancestor, not visibility:hidden. */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${id}${cls}`;
}
const centre = (r: DOMRect): { x: number; y: number } => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
const undoDepth = (s: ProjectSession): number => (s.history as unknown as { undoStack: unknown[] }).undoStack.length;
const rgb = (hex: string): string => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

/** The box's colour and the one typed: no channel in common, so a stale
 *  paint can never pass for the new one. */
const START = "#1f4fd1";
const TYPED = "#12ab34";
const PREVIEW = "#c83ea1";
const BOX_TEXT = "Colour button check";
const MARK_ID = "cbtn-text";

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const src = `${fixturesDir}\\pdf\\plain_3p.pdf`;
  const stamp = Date.now().toString(36);
  let edPath = "";

  const backHome = async (): Promise<void> => {
    try {
      // a picker left open by a failure: Escape is its cancel
      if ($(".cp")) document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      closeMenu();
      const s = currentSession.get();
      if (s && s.temp.get()) await discardTempSession(s);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".editor"), 5_000, () => "Home");
    } catch (e) {
      console.error("pdf colour button autotest: cleanup did not finish", e);
    }
    // a project saved but never opened (a failure before navigate) is not a
    // session, so the discard above cannot have taken it
    if (edPath) {
      try {
        if (await ipc.pathExists(edPath)) await invoke<void>("debug_remove_test_file", { path: edPath });
      } catch (e) {
        console.error("pdf colour button autotest: the temporary project could not be removed", e);
      }
      edPath = "";
    }
  };

  /** A temporary project on plain_3p.pdf with one text box on page 1, open,
   *  the box selected and its Color row's button on screen. */
  const openWithBox = async (name: string): Promise<{ d: PdfEditorDev; key: string; btn: HTMLButtonElement }> => {
    await backHome();
    assert(await ipc.pathExists(src).catch(() => false), "plain_3p.pdf is missing — run npm run fixtures");
    const stat = await ipc.fileStat(src);
    assert(stat !== null, "plain_3p.pdf could not be stat'ed");
    const { countPages } = await import("../pdf/view/loader");
    const { createPdfProject } = await import("../core/pdf-project");
    const pages = await countPages(src);
    const base = createPdfProject(name, { path: src, size: stat!.size, mtimeMs: stat!.mtimeMs, pages });
    const key = base.pdf!.pages[0]!.id;
    const box: PdfAnnot = {
      id: MARK_ID,
      t: "text",
      x: 72,
      y: 72,
      w: 320,
      h: 30,
      text: BOX_TEXT,
      font: "Segoe UI",
      size: 24,
      c: START,
      bold: false,
      italic: false,
      align: "left",
    };
    const annots = Object.create(null) as Record<string, PdfAnnot[]>;
    annots[key] = [box];
    const project = { ...base, pdf: { ...base.pdf!, annots } };
    edPath = await ipc.tempProjectPath(name);
    await ipc.saveProject(edPath, project);
    const prev = pdfEdDev();
    navigate({ view: "editor", projectPath: edPath, temp: true });
    const d = await until(
      () => {
        const x = pdfEdDev();
        return x && x !== prev && $(".pdfed") && x.session.project.name === name ? x : null;
      },
      8_000,
      () => "the PDF editor on plain_3p.pdf",
    );
    // an earlier block may have left the properties panel shut
    if (!rendered($("#pdfed-inspector"))) $<HTMLButtonElement>("#pdfed-insp-toggle")?.click();
    await until(() => lineOf(d, key), 6_000, () => "the text box's rendered line");
    d.ctx.tools.update((s) => (s.tool === "select" ? s : { ...s, tool: "select" }));
    d.ctx.selection.set([{ key, id: MARK_ID }]);
    const btn = await until(
      () =>
        Array.from(document.querySelectorAll<HTMLButtonElement>("#pdfed-inspector .colorbtn")).find(
          (b) => rendered(b) && (b.getAttribute("aria-label") ?? "").startsWith("Mark color, "),
        ) ?? null,
      2_000,
      () => `the Mark color button (${document.querySelectorAll("#pdfed-inspector .colorbtn").length} colour buttons in the panel)`,
    );
    return { d, key, btn };
  };

  /** The box's first rendered line (the marks layer's own node for it). */
  const lineOf = (d: PdfEditorDev, key: string): HTMLElement | null => {
    const node = d.view.overlay(key)?.querySelector(`.pdfmk-marks [data-id="${MARK_ID}"]`);
    const line = node?.querySelector<HTMLElement>(".pdfmk-text__line") ?? null;
    return rendered(line) ? line : null;
  };
  const markColor = (d: PdfEditorDev, key: string): string | null => {
    const a = (d.session.project.pdf?.annots[key] ?? []).find((x) => x.id === MARK_ID);
    return a && a.t === "text" ? a.c : null;
  };
  const openPicker = async (btn: HTMLButtonElement): Promise<{ cp: HTMLElement; hex: HTMLInputElement }> => {
    btn.click();
    const cp = await until(() => (rendered($(".cp")) ? $<HTMLElement>(".cp") : null), 2_000, () => "the colour picker");
    const hex = await until(() => $<HTMLInputElement>(".cp__hex"), 500, () => "the picker's hex field");
    return { cp, hex };
  };
  const typeHex = (hex: HTMLInputElement, v: string): void => {
    hex.value = v;
    hex.dispatchEvent(new Event("input", { bubbles: true }));
  };

  await test("v096-colour-button-pdf-hex-in-front", async () => {
    const t0 = performance.now();
    const inkBefore = [...(settingsStore.get().inkColors ?? [])];
    try {
      const { d, key, btn } = await openWithBox(`Autotest colour button ${stamp}`);
      const caption = (): string => btn.querySelector(".colorbtn__hex")?.textContent ?? "";

      // 1. The button is on screen, reached at its centre, and shows the hex.
      const bc = centre(btn.getBoundingClientRect());
      const atBtn = document.elementFromPoint(bc.x, bc.y);
      assert(!!atBtn && btn.contains(atBtn), `at the colour button's centre the pointer reaches ${describeEl(atBtn)}`);
      assert(caption() === START, `the button reads "${caption()}", the box is ${START}`);
      assert(rendered(btn.querySelector(".colorbtn__face")), "the button's colour face is not rendered");
      assert(
        !Array.from(document.querySelectorAll("#pdfed-inspector button")).some((b) => b.getAttribute("aria-label") === "More colors"),
        'a "More colors" button is still in the panel',
      );
      const line = lineOf(d, key)!;
      assert(getComputedStyle(line).color === rgb(START), `the box's text is drawn in ${getComputedStyle(line).color}, not ${rgb(START)}`);

      // 2. The picker opens over everything, on its hex field, text selected.
      const depth0 = undoDepth(d.session);
      const { cp, hex } = await openPicker(btn);
      const cc = centre(cp.getBoundingClientRect());
      const atCp = document.elementFromPoint(cc.x, cc.y);
      assert(!!atCp && cp.contains(atCp), `at the picker's centre the pointer reaches ${describeEl(atCp)}`);
      await until(() => document.activeElement === hex, 500, () => `focus on the picker's hex field (focus is on ${describeEl(document.activeElement)})`);
      assert(hex.value === START, `the hex field opened on "${hex.value}", the box is ${START}`);
      assert(hex.selectionStart === 0 && hex.selectionEnd === 7, `the hex field's text is selected ${hex.selectionStart}..${hex.selectionEnd}, not 0..7`);
      const eye = $<HTMLButtonElement>(".cp__eyedropper");
      let eyeNote = "no eyedropper in this build";
      if (eye) {
        // present means usable: beside the field, on screen, reachable
        assert(rendered(eye), "the eyedropper is in the picker but not rendered");
        const er = eye.getBoundingClientRect();
        const hr = hex.getBoundingClientRect();
        assert(er.left >= hr.right - 1 && Math.abs(centre(er).y - centre(hr).y) <= hr.height, `the eyedropper (${Math.round(er.left)}, ${Math.round(er.top)}) is not beside the hex field (ends ${Math.round(hr.right)})`);
        const ec = centre(er);
        const atEye = document.elementFromPoint(ec.x, ec.y);
        assert(!!atEye && eye.contains(atEye), `at the eyedropper's centre the pointer reaches ${describeEl(atEye)}`);
        eyeNote = "eyedropper beside it";
      }

      // 3. A typed code recolours the rendered text before any step.
      typeHex(hex, TYPED);
      await until(() => (getComputedStyle(lineOf(d, key) ?? line).color === rgb(TYPED) ? true : null), 1_500, () => `the box's text in ${rgb(TYPED)} (it is ${getComputedStyle(lineOf(d, key) ?? line).color})`);
      assert(undoDepth(d.session) === depth0, `typing a code landed ${undoDepth(d.session) - depth0} history step(s) before Enter`);
      assert(caption() === TYPED, `the button reads "${caption()}" while ${TYPED} is previewed`);

      // 4. Enter lands one step; Done keeps it and remembers the colour.
      hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      assert(undoDepth(d.session) === depth0 + 1, `Enter landed ${undoDepth(d.session) - depth0} history step(s), not 1`);
      assert(markColor(d, key) === TYPED, `after Enter the box is ${markColor(d, key)}, not ${TYPED}`);
      assert(rendered($(".cp")), "Enter closed the picker");
      $<HTMLButtonElement>(".cp__done")!.click();
      await frames(2);
      assert(!$(".cp"), "Done left the picker on screen");
      assert(undoDepth(d.session) === depth0 + 1, `Done added a history step (${undoDepth(d.session) - depth0} in all)`);
      const after = await until(
        () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("#pdfed-inspector .colorbtn")).find((b) =>
            (b.getAttribute("aria-label") ?? "").startsWith("Mark color, "),
          ) ?? null,
        1_000,
        () => "the Mark color button after Done",
      );
      const cap = after.querySelector(".colorbtn__hex")?.textContent ?? "";
      assert(cap === TYPED, `after Done the button reads "${cap}", not ${TYPED}`);
      await until(() => (settingsStore.get().inkColors?.[0] === TYPED ? true : null), 2_000, () => `${TYPED} first in the recent colors (${JSON.stringify(settingsStore.get().inkColors)})`);
      return `button "${START}" hit at its centre; picker on the hex field, 0..7 selected, ${eyeNote}; typed ${TYPED} drew the text in ${rgb(TYPED)} with no step; Enter = 1 step, Done = 0; recent colors start with ${TYPED} — ${ms(t0)}`;
    } finally {
      await backHome();
      if (JSON.stringify(settingsStore.get().inkColors ?? []) !== JSON.stringify(inkBefore)) await updateSettings({ inkColors: inkBefore }).catch(() => {});
    }
  });

  await test("v096-colour-button-pdf-escape-cancels", async () => {
    const t0 = performance.now();
    const inkBefore = [...(settingsStore.get().inkColors ?? [])];
    try {
      const { d, key, btn } = await openWithBox(`Autotest colour escape ${stamp}`);
      const depth0 = undoDepth(d.session);
      const { hex } = await openPicker(btn);
      await until(() => document.activeElement === hex, 500, () => `focus on the picker's hex field (focus is on ${describeEl(document.activeElement)})`);
      typeHex(hex, PREVIEW);
      await until(() => (getComputedStyle(lineOf(d, key)!).color === rgb(PREVIEW) ? true : null), 1_500, () => `the previewed ${rgb(PREVIEW)} on the box's text`);
      hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      await frames(2);
      assert(!$(".cp"), "Escape left the picker on screen");
      await until(() => (getComputedStyle(lineOf(d, key)!).color === rgb(START) ? true : null), 1_500, () => `the box's text back in ${rgb(START)} (it is ${getComputedStyle(lineOf(d, key)!).color})`);
      assert(markColor(d, key) === START, `after Escape the box is ${markColor(d, key)}, not ${START}`);
      assert(undoDepth(d.session) === depth0, `Escape left ${undoDepth(d.session) - depth0} history step(s)`);
      const cap = btn.isConnected ? (btn.querySelector(".colorbtn__hex")?.textContent ?? "") : START;
      assert(cap === START, `after Escape the button reads "${cap}", not ${START}`);
      assert(
        JSON.stringify(settingsStore.get().inkColors ?? []) === JSON.stringify(inkBefore),
        `Escape changed the recent colors to ${JSON.stringify(settingsStore.get().inkColors)}`,
      );

      // A Fill at None: previews that end back ON the colour the picker
      // opened with, then Escape. Only the picker itself knows that was a
      // cancel, so this goes through the real one: the box has no fill again.
      const bgOf = (): string | undefined => {
        const a = (d.session.project.pdf?.annots[key] ?? []).find((x) => x.id === MARK_ID);
        return a && a.t === "text" ? a.bg : undefined;
      };
      const fillBtn = await until(
        () =>
          Array.from(document.querySelectorAll<HTMLButtonElement>("#pdfed-inspector .colorbtn")).find(
            (b) => rendered(b) && (b.getAttribute("aria-label") ?? "").startsWith("Text box fill"),
          ) ?? null,
        2_000,
        () => "the Text box fill button of the selected box",
      );
      const fillCaption = (): string => {
        const b = Array.from(document.querySelectorAll<HTMLButtonElement>("#pdfed-inspector .colorbtn")).find((x) => (x.getAttribute("aria-label") ?? "").startsWith("Text box fill"));
        return b?.querySelector(".colorbtn__hex")?.textContent ?? "";
      };
      assert(bgOf() === undefined && fillCaption() === "None", `the box starts with fill ${bgOf()} and the button reads "${fillCaption()}", not None`);
      const fill = await openPicker(fillBtn);
      const openedOn = fill.hex.value;
      assert(/^#[0-9a-f]{6}$/.test(openedOn) && openedOn !== PREVIEW, `the Fill picker opened on "${openedOn}"`);
      typeHex(fill.hex, PREVIEW);
      await until(() => (bgOf() === PREVIEW ? true : null), 1_500, () => `the previewed fill ${PREVIEW} (it is ${bgOf()})`);
      typeHex(fill.hex, openedOn);
      await until(() => (bgOf() === openedOn ? true : null), 1_500, () => `the fill previewed back on ${openedOn} (it is ${bgOf()})`);
      fill.hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
      await frames(2);
      assert(!$(".cp"), "Escape left the Fill picker on screen");
      await until(() => (bgOf() === undefined ? true : null), 1_500, () => `the fill back at None after Escape (it is ${bgOf()})`);
      await until(() => (fillCaption() === "None" ? true : null), 1_000, () => `the Fill button reading None after Escape (it reads "${fillCaption()}")`);
      assert(undoDepth(d.session) === depth0, `the cancelled Fill left ${undoDepth(d.session) - depth0} history step(s)`);
      return `previewed ${PREVIEW} on the rendered text, Escape → ${rgb(START)} again, 0 steps, recents unchanged; a Fill at None previewed to ${PREVIEW} and back to ${openedOn}, Escape → None, 0 steps — ${ms(t0)}`;
    } finally {
      await backHome();
      if (JSON.stringify(settingsStore.get().inkColors ?? []) !== JSON.stringify(inkBefore)) await updateSettings({ inkColors: inkBefore }).catch(() => {});
    }
  });
}
