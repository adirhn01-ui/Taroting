import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Store } from "../../core/store";
import { FakeEvent, key, type FakeElement } from "../editor/fake-dom.test-util";
import { fakeDoc, installEnv, pagesOf, until, type Env } from "./dom.test-util";

vi.mock("./pdfjs", async () => (await import("./dom.test-util")).pdfjsModule());

const { createThumbRail } = await import("./thumbs");

let env: Env;
beforeEach(() => {
  env = installEnv();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function mount(n: number) {
  const doc = fakeDoc(n);
  const onPick = vi.fn();
  const rail = createThumbRail({ onPick });
  env.doc.body.appendChild(rail.el as unknown as FakeElement);
  rail.setPages(pagesOf(doc));
  const el = rail.el as unknown as FakeElement;
  const rows = el.querySelectorAll(".pdfv-thumb");
  const near = (...slots: number[]): void =>
    env.io[env.io.length - 1]!.cb(slots.map((i) => ({ target: rows[i]!, isIntersecting: true })));
  return { doc, rail, el, rows, near, onPick };
}

describe("thumbnail rail", () => {
  it("releases pdf.js page data once a thumbnail is painted", async () => {
    const { doc, near, rail } = mount(3);
    near(0);
    await until(() => (doc.proxies.get(1)?.render.mock.calls.length ?? 0) > 0);
    await until(() => doc.proxies.get(1)!.cleanup.mock.calls.length > 0);
    rail.dispose();
  });

  it("keys it handles never reach the window's shortcuts (ArrowRight = next file)", () => {
    const { el, rail } = mount(5);
    const seen: string[] = [];
    env.win.addEventListener("keydown", (e: { key: string }) => seen.push(e.key));
    for (const k of ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End", "Enter", " "]) key(el, k);
    expect(seen).toEqual([]);
    // a key the rail does not handle still does
    key(el, "F5");
    expect(seen).toEqual(["F5"]);
    rail.dispose();
  });

  it("asks page sizes only for items near the rail's viewport", () => {
    const { doc, near, rail } = mount(2000);
    expect(doc.pageInfo).not.toHaveBeenCalled();
    near(0, 1, 2);
    expect(doc.pageInfo.mock.calls.map((c) => c[0])).toEqual([0, 1, 2]);
    near(1);
    expect(doc.pageInfo).toHaveBeenCalledTimes(3);
    rail.dispose();
  });

  it("following the current page touches only the old and new items", () => {
    const { rows, rail } = mount(500);
    rail.setCurrent(3);
    const spies = rows.map((r) => vi.spyOn(r, "setAttribute"));
    const classes = rows.map((r) => vi.spyOn(r.classList, "toggle"));
    rail.setCurrent(4);
    const touched = rows.filter((_, i) => spies[i]!.mock.calls.length > 0 || classes[i]!.mock.calls.length > 0);
    expect(touched.length).toBeLessThanOrEqual(2);
    expect(rows[3]!.getAttribute("aria-selected")).toBe("false");
    expect(rows[4]!.getAttribute("aria-selected")).toBe("true");
    expect(rows[4]!.classList.contains("pdfv-thumb--current")).toBe(true);
    expect(rows[3]!.classList.contains("pdfv-thumb--current")).toBe(false);
    rail.dispose();
  });
});

describe("thumbnail rail as a chooser (toggle, 0.9.6)", () => {
  function mountSel(n: number, toggle: boolean, initial: number[] = []) {
    const doc = fakeDoc(n);
    const onPick = vi.fn();
    const selection = new Store<number[]>(initial);
    const rail = createThumbRail({ onPick, selection, toggle });
    env.doc.body.appendChild(rail.el as unknown as FakeElement);
    rail.setPages(pagesOf(doc));
    const el = rail.el as unknown as FakeElement;
    const rows = (): FakeElement[] => el.querySelectorAll(".pdfv-thumb");
    /** a real press: pointerdown then pointerup on the row's picture */
    const press = (i: number, shift = false): void => {
      const target = rows()[i]!.querySelector(".pdfv-thumb__img")!;
      const init = { button: 0, pointerId: 1, clientX: 50, clientY: 60, shiftKey: shift, ctrlKey: false, metaKey: false };
      target.dispatchEvent(new FakeEvent("pointerdown", init));
      target.dispatchEvent(new FakeEvent("pointerup", init));
    };
    return { rail, el, rows, press, onPick, selection };
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it("a plain press adds or removes a page and never picks one", () => {
    const { press, selection, onPick, rail } = mountSel(5, true);
    press(0);
    press(2);
    expect(selection.get()).toEqual([0, 2]);
    press(0);
    expect(selection.get()).toEqual([2]);
    expect(onPick).not.toHaveBeenCalled();
    rail.dispose();
  });

  it("Shift+press adds every page in between to what is already chosen", () => {
    const { press, selection, rail } = mountSel(6, true, [0]);
    press(2);
    expect(selection.get()).toEqual([0, 2]);
    press(4, true);
    // the editor's rail would REPLACE the choice with 2..4
    expect(selection.get()).toEqual([0, 2, 3, 4]);
    rail.dispose();
  });

  it("Enter and Space toggle the focused page; Shift+arrow adds the run", () => {
    const { el, press, selection, onPick, rail } = mountSel(6, true, [0]);
    press(3);
    expect(selection.get()).toEqual([0, 3]);
    key(el, "ArrowDown", { shiftKey: true });
    expect(selection.get()).toEqual([0, 3, 4]);
    key(el, "Enter");
    expect(selection.get()).toEqual([0, 3]);
    key(el, " ");
    expect(selection.get()).toEqual([0, 3, 4]);
    expect(onPick).not.toHaveBeenCalled();
    rail.dispose();
  });

  it("marks one chosen page as chosen (the editor's rail still does not mark a single selection)", async () => {
    const chooser = mountSel(3, true, [1]);
    await settle();
    expect(chooser.rows().map((r) => r.classList.contains("pdfv-thumb--selected"))).toEqual([false, true, false]);
    chooser.selection.set([0, 1]);
    await settle();
    expect(chooser.rows().map((r) => r.classList.contains("pdfv-thumb--selected"))).toEqual([true, true, false]);
    chooser.rail.dispose();

    const editor = mountSel(3, false, [1]);
    await settle();
    expect(editor.rows().map((r) => r.classList.contains("pdfv-thumb--selected"))).toEqual([false, false, false]);
    editor.rail.dispose();
  });

  it("forgets the Shift anchor when the pages are swapped (another file); the editor's rail keeps it", () => {
    const other = fakeDoc(5, { id: "d2" });
    const chooser = mountSel(5, true);
    chooser.press(3);
    chooser.rail.setPages(pagesOf(other));
    chooser.selection.set([]);
    chooser.press(1, true);
    expect(chooser.selection.get()).toEqual([1]);
    chooser.rail.dispose();

    const editor = mountSel(5, false);
    editor.press(3);
    expect(editor.onPick).toHaveBeenCalledWith(3);
    editor.rail.setPages(pagesOf(other));
    editor.press(1, true);
    expect(editor.selection.get()).toEqual([1, 2, 3]);
    editor.rail.dispose();
  });
});
