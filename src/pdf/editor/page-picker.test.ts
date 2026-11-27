import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shortcutsBlocked } from "../../core/shortcuts";
import { fakeDoc, installEnv, until, type Env } from "../view/dom.test-util";
import { FakeEvent, key, type FakeElement } from "./fake-dom.test-util";

// "Insert pages from PDF" chooser (0.9.6): the strings, the choice per file,
// every way out, the limit, and the rail let go of before the answer.

vi.mock("../view/pdfjs", async () => (await import("../view/dom.test-util")).pdfjsModule());
const focus = vi.hoisted(() => ({ traps: 0, released: 0 }));
vi.mock("../../ui/focus", () => ({
  trapTab: () => {
    focus.traps++;
    return () => void focus.released++;
  },
  focusFirst: (root: FakeElement, sel: string) => {
    root.querySelector(sel)?.focus();
    return true;
  },
}));

const { askPdfPages, fileOptionText, insertLabel, pickSummary, roomNote, PICK_HINT, PICK_NONE_TITLE, PICK_TITLE } = await import(
  "./page-picker"
);

let env: Env;
// every dialog a test opened, closed afterwards: a test that fails with its
// dialog still open must not leave the shortcut block held for the next one
let opened: (() => void)[] = [];
beforeEach(() => {
  env = installEnv();
  focus.traps = 0;
  focus.released = 0;
});
afterEach(() => {
  for (const close of opened) close();
  opened = [];
  vi.unstubAllGlobals();
});

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const $ = (sel: string): FakeElement | null => env.doc.querySelector(sel);
const rows = (): FakeElement[] => env.doc.querySelectorAll(".pdfed-pick .pdfv-thumb");
const press = (i: number, shift = false): void => {
  const t = rows()[i]!.querySelector(".pdfv-thumb__img")!;
  const init = { button: 0, pointerId: 1, clientX: 5, clientY: 5, shiftKey: shift, ctrlKey: false, metaKey: false };
  t.dispatchEvent(new FakeEvent("pointerdown", init));
  t.dispatchEvent(new FakeEvent("pointerup", init));
};
const click = (el: FakeElement | null): void => void el!.click();

function open(files: { name: string; n: number }[], room = 10_000) {
  const overlays: (() => void)[] = [];
  let unregistered = 0;
  const host = {
    registerOverlay(close: () => void) {
      overlays.push(close);
      opened.push(close);
      return () => void unregistered++;
    },
  };
  const docs = files.map((f, i) => {
    const d = fakeDoc(f.n, { id: `d${i}` });
    (d as { path: string }).path = `C:\\in\\${f.name}`;
    return d;
  });
  const keydowns0 = env.doc.listenerCount("keydown");
  const answer = askPdfPages(
    host,
    files.map((f, i) => ({ name: f.name, doc: docs[i]! })),
    room,
  );
  return { answer, docs, overlays, unregistered: () => unregistered, keydowns0 };
}

describe("strings", () => {
  it("say the choice, the files and the button briefly", () => {
    expect(PICK_TITLE).toBe("Insert pages from PDF");
    expect(PICK_HINT).toBe("Click pages to choose them. Shift+click chooses every page in between.");
    expect(PICK_NONE_TITLE).toBe("Choose at least one page");
    expect(pickSummary([0, 1, 2], 3)).toBe("All 3 pages");
    expect(pickSummary([0, 2, 4, 5, 6], 12)).toBe("5 of 12 pages: 1, 3, 5-7");
    expect(pickSummary([], 12)).toBe("No pages");
    expect(pickSummary([0], 1)).toBe("1 page");
    expect(pickSummary([], 1)).toBe("No pages");
    expect(fileOptionText("report.pdf", 5, 12)).toBe("report.pdf (5 of 12)");
    expect(insertLabel(0)).toBe("Insert");
    expect(insertLabel(1)).toBe("Insert 1 page");
    expect(insertLabel(5)).toBe("Insert 5 pages");
    expect(roomNote(37)).toBe("A PDF project holds up to 10,000 pages. Choose 37 or fewer.");
  });
});

describe("the chooser", () => {
  it("opens on every page with Insert focused; a press takes a page out; Insert answers and lets the rail go first", async () => {
    const o = open([{ name: "a.pdf", n: 3 }]);
    expect($("#pdfed-pick-title")!.textContent).toBe("Insert pages from PDF");
    expect($(".pdfed-pick__file")!.textContent).toBe("a.pdf");
    expect($(".pdfed-pick__file")!.title).toBe("C:\\in\\a.pdf");
    expect($("#pdfed-pick-file")).toBeNull();
    expect($("#pdfed-pick-count")!.textContent).toBe("All 3 pages");
    const insert = $("#pdfed-pick-insert")!;
    expect(insert.textContent).toBe("Insert 3 pages");
    expect(env.doc.activeElement).toBe(insert);
    expect(rows()).toHaveLength(3);
    expect($(".pdfed-pick__rail")!.getAttribute("aria-label")).toBe("Pages of a.pdf");
    expect(shortcutsBlocked()).toBe(true);
    // the thumbnails paint (the rail's own lazy path)
    env.io[env.io.length - 1]!.cb(rows().map((r) => ({ target: r, isIntersecting: true })));
    await until(() => env.doc.querySelectorAll(".pdfed-pick .pdfv-thumb__canvas").length === 3);
    const canvases = env.doc.querySelectorAll(".pdfed-pick .pdfv-thumb__canvas");
    expect(canvases.every((c) => c.width > 0)).toBe(true);

    press(1);
    await settle();
    expect($("#pdfed-pick-count")!.textContent).toBe("2 of 3 pages: 1, 3");
    expect(insert.textContent).toBe("Insert 2 pages");
    expect(rows().map((r) => r.classList.contains("pdfv-thumb--selected"))).toEqual([true, false, true]);
    click(insert);
    expect(await o.answer).toEqual([[0, 2]]);
    expect($(".modal-backdrop")).toBeNull();
    // the canvases were zeroed before the answer (the caller may destroy the docs)
    expect(canvases.every((c) => c.width === 0 && c.height === 0)).toBe(true);
    expect(shortcutsBlocked()).toBe(false);
    expect(focus.released).toBe(focus.traps);
    expect(o.unregistered()).toBe(1);
    expect(env.doc.listenerCount("keydown")).toBe(o.keydowns0);
  });

  it("Select none disables Insert and says why; Select all brings it back", async () => {
    const o = open([{ name: "a.pdf", n: 3 }]);
    const insert = $("#pdfed-pick-insert")!;
    click($("#pdfed-pick-none"));
    await settle();
    expect($("#pdfed-pick-count")!.textContent).toBe("No pages");
    expect(insert.disabled).toBe(true);
    expect(insert.textContent).toBe("Insert");
    expect(insert.title).toBe("Choose at least one page");
    // Enter in the dialog does nothing while nothing is chosen
    key($(".pdfed-pick__hint")!, "Enter");
    expect($(".modal-backdrop")).not.toBeNull();
    click($("#pdfed-pick-all"));
    await settle();
    expect(insert.disabled).toBe(false);
    expect(insert.title).toBe("");
    expect($("#pdfed-pick-count")!.textContent).toBe("All 3 pages");
    // Enter anywhere but a button, the list or the rail is Insert
    key($(".pdfed-pick__hint")!, "Enter");
    expect(await o.answer).toEqual([[0, 1, 2]]);
  });

  it("keeps each file's choice when switching files in the File list", async () => {
    const o = open([
      { name: "a.pdf", n: 3 },
      { name: "b.pdf", n: 3 },
    ]);
    const select = $("#pdfed-pick-file")!;
    expect(select.querySelectorAll("option").map((op) => op.textContent)).toEqual(["a.pdf (3 of 3)", "b.pdf (3 of 3)"]);
    expect($("#pdfed-pick-insert")!.textContent).toBe("Insert 6 pages");
    select.value = "1";
    select.dispatchEvent(new FakeEvent("change"));
    expect($(".pdfed-pick__rail")!.getAttribute("aria-label")).toBe("Pages of b.pdf");
    press(0);
    press(2);
    await settle();
    expect($("#pdfed-pick-count")!.textContent).toBe("1 of 3 pages: 2");
    expect(select.querySelectorAll("option").map((op) => op.textContent)).toEqual(["a.pdf (3 of 3)", "b.pdf (1 of 3)"]);
    expect($("#pdfed-pick-insert")!.textContent).toBe("Insert 4 pages");
    select.value = "0";
    select.dispatchEvent(new FakeEvent("change"));
    await settle();
    expect($("#pdfed-pick-count")!.textContent).toBe("All 3 pages");
    expect(rows().map((r) => r.classList.contains("pdfv-thumb--selected"))).toEqual([true, true, true]);
    click($("#pdfed-pick-insert"));
    expect(await o.answer).toEqual([[0, 1, 2], [1]]);
  });

  it("a Shift+press on the next file does not range from a page of the last one", async () => {
    const o = open([
      { name: "a.pdf", n: 5 },
      { name: "b.pdf", n: 5 },
    ]);
    press(3); // a.pdf: page 4 out, the anchor on it
    const select = $("#pdfed-pick-file")!;
    select.value = "1";
    select.dispatchEvent(new FakeEvent("change"));
    click($("#pdfed-pick-none"));
    await settle();
    press(1, true);
    await settle();
    expect($("#pdfed-pick-count")!.textContent).toBe("1 of 5 pages: 2");
    click($("#pdfed-pick-insert"));
    expect(await o.answer).toEqual([[0, 1, 2, 4], [1]]);
  });

  it("holds Insert back past the project's room and says how many fit", async () => {
    const o = open([{ name: "a.pdf", n: 3 }], 2);
    const insert = $("#pdfed-pick-insert")!;
    const note = $("#pdfed-pick-note")!;
    expect(insert.disabled).toBe(true);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toBe(roomNote(2));
    press(0);
    await settle();
    expect(insert.disabled).toBe(false);
    expect(note.hidden).toBe(true);
    click(insert);
    expect(await o.answer).toEqual([[1, 2]]);
  });

  const ways: [string, (o: ReturnType<typeof open>) => void][] = [
    ["Escape", () => void key($(".pdfed-pick__hint")!, "Escape")],
    ["X", () => click($(".modal__header button"))],
    ["Cancel", () => click(env.doc.querySelectorAll(".modal__footer button").find((b) => b.textContent === "Cancel")!)],
    ["the backdrop", () => void $(".modal-backdrop")!.dispatchEvent(new FakeEvent("pointerdown"))],
    ["the editor going away", (o) => o.overlays[0]!()],
  ];
  for (const [what, leave] of ways) {
    it(`${what} answers null and releases everything`, async () => {
      const o = open([{ name: "a.pdf", n: 3 }]);
      expect(focus.traps).toBe(1);
      leave(o);
      expect(await o.answer).toBeNull();
      expect($(".modal-backdrop")).toBeNull();
      expect(focus.released).toBe(1);
      expect(shortcutsBlocked()).toBe(false);
      expect(o.unregistered()).toBe(1);
      expect(env.doc.listenerCount("keydown")).toBe(o.keydowns0);
    });
  }

  it("a press inside the modal is not the backdrop; Enter on the rail toggles its page, not Insert", async () => {
    const o = open([{ name: "a.pdf", n: 3 }]);
    $(".pdfed-pick")!.dispatchEvent(new FakeEvent("pointerdown"));
    expect($(".modal-backdrop")).not.toBeNull();
    key($(".pdfed-pick__rail")!, "Enter");
    await settle();
    expect($(".modal-backdrop")).not.toBeNull();
    expect($("#pdfed-pick-count")!.textContent).toBe("2 of 3 pages: 2-3");
    click($("#pdfed-pick-insert"));
    expect(await o.answer).toEqual([[1, 2]]);
  });

  it("no files: nothing shown, nothing to insert", async () => {
    expect(await askPdfPages({ registerOverlay: () => () => {} }, [], 10)).toEqual([]);
    expect($(".modal-backdrop")).toBeNull();
    expect(shortcutsBlocked()).toBe(false);
  });
});
