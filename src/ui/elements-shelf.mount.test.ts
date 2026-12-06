// The Elements shelf (elements-shelf.ts) over the PDF editor's small fake
// DOM. The adapter is a plain object: its tiles are a list the test edits,
// and every placement, removal and thumbnail it is asked for is recorded.
// The thumbnail observer is a fake whose callback the test calls by hand.

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FakeElement,
  FakeEvent,
  installFakeDom,
  key,
  type FakeDocument,
  type FakeWindow,
} from "../pdf/editor/fake-dom.test-util";
import { createShelf, EMPTY_TEXT, type ShelfDeps, type ShelfTile } from "./elements-shelf";

let doc: FakeDocument;
let win: FakeWindow;
let created: FakeElement[];

class FakeObserver {
  static all: FakeObserver[] = [];
  observed = new Set<unknown>();
  disconnected = false;
  constructor(
    readonly cb: (entries: any[]) => void,
    readonly opts: { root?: unknown; rootMargin?: string },
  ) {
    FakeObserver.all.push(this);
  }
  observe(t: unknown): void {
    this.observed.add(t);
  }
  unobserve(t: unknown): void {
    this.observed.delete(t);
  }
  disconnect(): void {
    this.disconnected = true;
    this.observed.clear();
  }
  /** report these tiles as on screen (or off it), `width` CSS px wide */
  report(tiles: FakeElement[], isIntersecting = true, width = 77): void {
    this.cb(tiles.map((target) => ({ target, isIntersecting, boundingClientRect: { width } })));
  }
}

beforeEach(() => {
  ({ doc, win } = installFakeDom((n, v) => vi.stubGlobal(n, v)));
  created = [];
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const e = make(tag);
    created.push(e);
    return e;
  };
  FakeObserver.all = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tile = (id: string, shape = "Lasso", blocked: string | null = null): ShelfTile => ({
  id,
  shape,
  describe: `${shape}, page ${id.length + 2}`,
  blocked,
});

interface Rig {
  list: ShelfTile[];
  /** the adapter; every member is a vi.fn the test reads back */
  deps: ShelfDeps & Record<"tiles" | "thumb" | "place" | "canDrop" | "remove" | "clearAll", any>;
  scroller: FakeElement;
}

function rig(list: ShelfTile[] = []): Rig {
  const scroller = doc.createElement("aside");
  doc.body.appendChild(scroller);
  const r = { list, scroller } as Rig;
  r.deps = {
    scroller: scroller as unknown as HTMLElement,
    tiles: vi.fn(() => r.list),
    thumb: vi.fn(async () => null),
    place: vi.fn(() => true),
    // the drop place is the band x >= 200
    canDrop: vi.fn((x: number) => x >= 200),
    remove: vi.fn(),
    clearAll: vi.fn(),
  };
  return r;
}

function mount(r: Rig) {
  const shelf = createShelf(r.deps);
  (r.scroller as any).appendChild(shelf.el);
  return shelf;
}

const el = (shelf: { el: HTMLElement }) => shelf.el as unknown as FakeElement;
const tiles = (shelf: { el: HTMLElement }) => el(shelf).querySelectorAll(".elem-shelf__tile");
const placeOf = (t: FakeElement) => t.querySelector(".elem-shelf__place")!;
const ghost = () => doc.querySelector(".media-drag-ghost");

function press(target: FakeElement, x: number, y: number, pointerType = "mouse", button = 0): void {
  target.dispatchEvent(new FakeEvent("pointerdown", { pointerType, button, clientX: x, clientY: y }));
}
function move(x: number, y: number): void {
  win.dispatchEvent(new FakeEvent("pointermove", { clientX: x, clientY: y }));
}
function release(x: number, y: number): void {
  win.dispatchEvent(new FakeEvent("pointerup", { clientX: x, clientY: y }));
}
const dragListeners = () =>
  win.listenerCount("pointermove") + win.listenerCount("pointerup") + win.listenerCount("pointercancel") + win.listenerCount("keydown");

describe("the Elements shelf", () => {
  it("empty state shows the text, no Clear all and creates no observer", () => {
    const r = rig();
    const shelf = mount(r);
    const root = el(shelf);
    expect(root.tagName).toBe("SECTION");
    expect(root.classList.contains("insp-section")).toBe(true);
    expect(root.querySelector(".insp-section__title")!.textContent).toBe("Elements");
    expect(root.querySelector(".elem-shelf__empty")!.textContent).toBe(EMPTY_TEXT);
    expect(EMPTY_TEXT).toBe("Every piece you cut is kept here, so you can place it again.");
    expect(root.querySelector(".elem-shelf__clear")).toBeNull();
    expect(root.querySelector(".elem-shelf__grid")).toBeNull();
    expect(root.querySelectorAll("button")).toHaveLength(0);
    expect(FakeObserver.all).toHaveLength(0);
    expect(dragListeners()).toBe(0);
  });

  it("tiles are newest first and reuse nodes on refresh", () => {
    const r = rig([tile("b"), tile("a")]);
    const shelf = mount(r);
    const [b0, a0] = tiles(shelf);
    expect(tiles(shelf).map((t) => placeOf(t).getAttribute("aria-description"))).toEqual(["Lasso, page 3", "Lasso, page 3"]);
    const clear = el(shelf).querySelector(".elem-shelf__clear")!;
    expect(clear.textContent).toBe("Clear all");
    expect(clear.title).toBe("Remove every element. Undo brings them back");
    expect(el(shelf).querySelector(".elem-shelf__empty")).toBeNull();
    const io = FakeObserver.all[0]!;
    expect(FakeObserver.all).toHaveLength(1);
    expect(io.opts.root).toBe(r.scroller);
    expect(io.opts.rootMargin).toBe("64px");

    // a new element in front, one blocked: the old nodes stay, moved into order
    r.list = [tile("cc", "Polygon"), tile("b", "Lasso", "The PDF this element comes from can't be opened"), tile("a")];
    shelf.refresh();
    const now = tiles(shelf);
    expect(now).toHaveLength(3);
    expect(now[1]).toBe(b0);
    expect(now[2]).toBe(a0);
    expect(placeOf(now[0]!).getAttribute("aria-description")).toBe("Polygon, page 4");
    const pb = placeOf(now[1]!);
    expect(pb.getAttribute("aria-disabled")).toBe("true");
    expect(pb.classList.contains("elem-shelf__place--blocked")).toBe(true);
    expect(pb.title).toBe("The PDF this element comes from can't be opened");
    expect(FakeObserver.all).toHaveLength(1);
    expect(io.observed.size).toBe(3);

    // order changes: nodes move, nothing is rebuilt
    r.list = [tile("a"), tile("cc", "Polygon")];
    shelf.refresh();
    expect(tiles(shelf)).toEqual([a0, now[0]]);
    expect(b0!.parentNode).toBeNull();
    expect(io.observed.has(b0)).toBe(false);
    expect(placeOf(a0!).getAttribute("aria-disabled")).toBeNull();

    // the last one goes: back to the empty line, no grid, no observer
    r.list = [];
    shelf.refresh();
    expect(el(shelf).querySelector(".elem-shelf__grid")).toBeNull();
    expect(el(shelf).querySelector(".elem-shelf__clear")).toBeNull();
    expect(el(shelf).querySelector(".elem-shelf__empty")!.textContent).toBe(EMPTY_TEXT);
    expect(io.disconnected).toBe(true);
  });

  it("a tile holds two sibling buttons, never a button inside a button", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const t = tiles(shelf)[0]!;
    expect(t.tagName).toBe("DIV");
    expect(t.getAttribute("role")).toBeNull();
    expect(t.children.map((c) => c.tagName)).toEqual(["BUTTON", "BUTTON"]);
    const [place, remove] = t.children as [FakeElement, FakeElement];
    expect(place.classList.contains("elem-shelf__place")).toBe(true);
    expect(place.querySelectorAll("button")).toHaveLength(0);
    expect(remove.querySelectorAll("button")).toHaveLength(0);
    expect(place.type).toBe("button");
    expect(place.title).toBe("Click to place it, or drag it into place");
    expect(place.getAttribute("aria-label")).toBe("Click to place it, or drag it into place");
    expect(remove.className).toBe("btn btn--ghost btn--icon btn--sm elem-shelf__remove");
    expect(remove.title).toBe("Remove element");
    expect(remove.getAttribute("aria-label")).toBe("Remove element");
    expect(remove.innerHTML).toContain("<svg");

    remove.click();
    expect(r.deps.remove).toHaveBeenCalledWith("a");
    expect(r.deps.place).not.toHaveBeenCalled();
    el(shelf).querySelector(".elem-shelf__clear")!.click();
    expect(r.deps.clearAll).toHaveBeenCalledTimes(1);
  });

  it("a press moved under 4 px on both axes is a click", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[0]!);
    press(place, 100, 100);
    move(103, 97);
    expect(ghost()).toBeNull();
    release(103, 97);
    place.click();
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    expect(r.deps.place).toHaveBeenCalledWith("a", null);
    expect(dragListeners()).toBe(0);
    // 4 px on one axis is a drag
    press(place, 100, 100);
    move(100, 104);
    expect(ghost() !== null).toBe(true);
    key(win, "Escape");
  });

  it("a drag over a drop place lands at the release point; the ghost carries media-drag-ghost; Escape cancels and leaves no listener", () => {
    const r = rig([tile("a", "Ellipse")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[0]!);
    press(place, 100, 100);
    expect(dragListeners()).toBe(4);
    move(120, 100); // past the threshold, not over a drop place
    const g = ghost()!;
    expect(g.parentNode).toBe(doc.body);
    expect(g.className).toContain("media-drag-ghost");
    expect(g.classList.contains("media-drag-ghost--no")).toBe(true);
    expect(g.querySelector(".media-drag-ghost__thumb")).not.toBeNull();
    expect(g.querySelector("span")!.textContent).toBe("Ellipse");
    expect(g.style.left).toBe("132px");
    expect(g.style.top).toBe("112px");
    move(260, 140);
    expect(g.classList.contains("media-drag-ghost--no")).toBe(false);
    expect(g.style.left).toBe("272px");
    release(250, 150);
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    expect(r.deps.place).toHaveBeenCalledWith("a", { clientX: 250, clientY: 150 });
    expect(ghost()).toBeNull();
    expect(dragListeners()).toBe(0);

    // released where nothing can land: nothing placed
    press(place, 100, 100);
    move(300, 100);
    release(150, 100);
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    expect(dragListeners()).toBe(0);

    // Escape mid-drag: nothing placed, the editor never sees the key
    press(place, 100, 100);
    move(300, 100);
    const esc = key(win, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(esc.stopped).toBe(true);
    expect(ghost()).toBeNull();
    expect(dragListeners()).toBe(0);
    release(300, 100);
    expect(r.deps.place).toHaveBeenCalledTimes(1);

    // Escape before the threshold belongs to the editor
    press(place, 100, 100);
    const early = key(win, "Escape");
    expect(early.defaultPrevented).toBe(false);
    release(100, 100);
    expect(dragListeners()).toBe(0);
  });

  it("the click that ends a drag places nothing", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[0]!);
    press(place, 100, 100);
    move(250, 100);
    release(250, 100);
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    place.click(); // the click the browser sends after the release
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    // the next press starts afresh
    press(place, 10, 10);
    release(10, 10);
    place.click();
    expect(r.deps.place).toHaveBeenCalledTimes(2);
    expect(r.deps.place).toHaveBeenLastCalledWith("a", null);
    // a keyboard click (detail 0) right after a drag still places
    press(place, 100, 100);
    move(250, 100);
    release(250, 100);
    place.dispatchEvent(new FakeEvent("click", { detail: 0 }));
    expect(r.deps.place).toHaveBeenCalledTimes(4);
  });

  it("a mouse click, a drag and a tap leave no focus on the tile; a keyboard click keeps it", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[0]!);
    // A mouse press focuses a button. Left there, the next Space (hold to
    // pan in an editor) would press the tile again and place one more copy.
    place.focus();
    press(place, 100, 100);
    release(100, 100);
    place.click();
    expect(doc.activeElement).toBe(doc.body);
    expect(r.deps.place).toHaveBeenCalledTimes(1);
    // a drag that ends over the picture sends the tile no click
    place.focus();
    press(place, 100, 100);
    move(250, 100);
    release(250, 100);
    expect(doc.activeElement).toBe(doc.body);
    expect(r.deps.place).toHaveBeenCalledTimes(2);
    // a tap starts no drag: its click gives the focus back
    place.focus();
    press(place, 100, 100, "touch");
    place.click();
    expect(doc.activeElement).toBe(doc.body);
    expect(r.deps.place).toHaveBeenCalledTimes(3);
    // the keyboard stays where the user put it, so Enter places again
    place.focus();
    place.dispatchEvent(new FakeEvent("click", { detail: 0 }));
    expect(doc.activeElement).toBe(place);
    expect(r.deps.place).toHaveBeenCalledTimes(4);
  });

  it("a touch press never starts a drag", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[0]!);
    for (const kind of ["touch", "pen"]) {
      press(place, 100, 100, kind);
      expect(dragListeners()).toBe(0);
      move(300, 100);
      expect(ghost()).toBeNull();
    }
    // a right button press is no drag either
    press(place, 100, 100, "mouse", 2);
    expect(dragListeners()).toBe(0);
    // a tap is a click
    place.click();
    expect(r.deps.place).toHaveBeenCalledWith("a", null);
  });

  it("dispose during a drag removes the ghost and every listener", () => {
    const r = rig([tile("a")]);
    const shelf = mount(r);
    const io = FakeObserver.all[0]!;
    const place = placeOf(tiles(shelf)[0]!);
    press(place, 100, 100);
    move(300, 100);
    expect(ghost() !== null).toBe(true);
    shelf.dispose();
    expect(ghost()).toBeNull();
    expect(dragListeners()).toBe(0);
    expect(io.disconnected).toBe(true);
    expect(el(shelf).parentNode).toBeNull();
    release(300, 100);
    place.click();
    expect(r.deps.place).not.toHaveBeenCalled();
  });

  it("a refresh that removes the dragged element ends the drag without placing", () => {
    const r = rig([tile("b"), tile("a")]);
    const shelf = mount(r);
    press(placeOf(tiles(shelf)[1]!), 100, 100);
    move(300, 100);
    r.list = [tile("b")];
    shelf.refresh();
    expect(ghost()).toBeNull();
    expect(dragListeners()).toBe(0);
    release(300, 100);
    expect(r.deps.place).not.toHaveBeenCalled();
  });

  it("thumbnails are asked only for tiles the observer reports, one at a time, and freed when the element leaves", async () => {
    win.devicePixelRatio = 2;
    const r = rig([tile("c"), tile("b"), tile("a")]);
    const waiting: { id: string; side: number; resolve: (c: FakeElement | null) => void }[] = [];
    r.deps.thumb.mockImplementation(
      (id: string, side: number) => new Promise((resolve) => waiting.push({ id, side, resolve })),
    );
    const shelf = mount(r);
    const io = FakeObserver.all[0]!;
    const [tc, tb, ta] = tiles(shelf) as [FakeElement, FakeElement, FakeElement];
    expect(r.deps.thumb).not.toHaveBeenCalled();

    // b reported before c, both on screen: newest first, one at a time
    io.report([tb]);
    io.report([tc], true, 100);
    await Promise.resolve();
    expect(waiting.map((w) => w.id)).toEqual(["b"]);
    expect(waiting[0]!.side).toBe(154); // 77 CSS px at 2 device px each
    const cb = doc.createElement("canvas");
    cb.width = 120;
    cb.height = 60;
    waiting[0]!.resolve(cb);
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    expect(placeOf(tb).querySelector("canvas")).toBe(cb);
    expect(waiting[1]!.id).toBe("c");
    expect(waiting[1]!.side).toBe(160); // capped
    // c could not be drawn: the tiles are read again, the tile stays empty
    const reads = r.deps.tiles.mock.calls.length;
    waiting[1]!.resolve(null);
    await vi.waitFor(() => expect(r.deps.tiles.mock.calls.length).toBe(reads + 1));
    expect(placeOf(tc).querySelector("canvas")).toBeNull();
    // a was never on screen: never asked
    expect(r.deps.thumb.mock.calls.map((c: unknown[]) => c[0])).toEqual(["b", "c"]);
    // b reported again: drawn once, not asked again
    io.report([tb]);
    await Promise.resolve();
    expect(r.deps.thumb).toHaveBeenCalledTimes(2);

    // a tile that leaves view before its turn is skipped
    io.report([ta]);
    await Promise.resolve();
    expect(waiting.map((w) => w.id)).toEqual(["b", "c", "a"]);
    io.report([tc]); // queued behind a's render
    io.report([tc], false);
    const ca = doc.createElement("canvas");
    ca.width = ca.height = 50;
    waiting[2]!.resolve(ca);
    await new Promise((res) => setTimeout(res, 0));
    expect(r.deps.thumb).toHaveBeenCalledTimes(3);

    // the drag ghost shows a copy of the thumbnail, the tile keeps its own
    press(placeOf(tb), 0, 0);
    move(300, 0);
    const copy = ghost()!.querySelector("canvas")!;
    expect(copy).not.toBe(cb);
    expect([copy.width, copy.height]).toEqual([80, 48]);
    expect(placeOf(tb).querySelector("canvas")).toBe(cb);
    key(win, "Escape");

    // b leaves the shelf: its canvas is freed
    r.list = [tile("c"), tile("a")];
    shelf.refresh();
    expect(cb.width).toBe(0);
    expect(cb.height).toBe(0);
    expect(cb.parentNode).toBeNull();
    // dispose frees the rest
    shelf.dispose();
    expect(ca.width).toBe(0);
  });

  it("a drag asks canDrop before it moves the ghost, so a measure never follows a style write", () => {
    const r = rig([tile("a")]);
    const seen: string[] = [];
    r.deps.canDrop.mockImplementation((x: number) => {
      const g = ghost();
      seen.push(g ? (g.style.left ?? "") : "no ghost");
      return x >= 200;
    });
    const shelf = mount(r);
    press(placeOf(tiles(shelf)[0]!), 100, 100);
    move(120, 100);
    move(260, 140);
    // each call sees the ghost where the previous move left it
    expect(seen).toEqual(["", "132px"]);
    expect(ghost()!.style.left).toBe("272px");
    key(win, "Escape");
  });

  it("a tile on screen that could not be drawn while blocked is drawn once it can be placed", async () => {
    const r = rig([tile("a", "Lasso", "The picture this element comes from is missing or has changed")]);
    const shelf = mount(r);
    const t = tiles(shelf)[0]!;
    FakeObserver.all[0]!.report([t], true, 50);
    await vi.waitFor(() => expect(r.deps.thumb).toHaveBeenCalledTimes(1));
    await new Promise((res) => setTimeout(res, 0));
    // still blocked on a refresh: not asked again
    shelf.refresh();
    await new Promise((res) => setTimeout(res, 0));
    expect(r.deps.thumb).toHaveBeenCalledTimes(1);
    // the file was located: the tile is asked again at the side it was seen at
    const c = doc.createElement("canvas");
    c.width = c.height = 40;
    r.deps.thumb.mockImplementation(async () => c);
    r.list = [tile("a")];
    shelf.refresh();
    await vi.waitFor(() => expect(placeOf(t).querySelector("canvas")).toBe(c));
    expect(r.deps.thumb).toHaveBeenLastCalledWith("a", 50);
    shelf.dispose();
  });

  it("a thumbnail that arrives after dispose is freed and never shown", async () => {
    const r = rig([tile("a")]);
    let finish: (c: FakeElement | null) => void = () => {};
    r.deps.thumb.mockImplementation(() => new Promise((res) => (finish = res)));
    const shelf = mount(r);
    FakeObserver.all[0]!.report([tiles(shelf)[0]!]);
    await Promise.resolve();
    expect(r.deps.thumb).toHaveBeenCalledTimes(1);
    const place = placeOf(tiles(shelf)[0]!);
    shelf.dispose();
    const late = doc.createElement("canvas");
    late.width = late.height = 40;
    finish(late);
    await new Promise((res) => setTimeout(res, 0));
    expect(late.width).toBe(0);
    expect(place.querySelector("canvas")).toBeNull();
  });

  it("a second click on a tile still placing waits for the first, then places once more", async () => {
    const r = rig([tile("a"), tile("b")]);
    const done: ((v: boolean) => void)[] = [];
    r.deps.place.mockImplementation(() => new Promise<boolean>((res) => done.push(res)));
    const shelf = mount(r);
    const [pa, pb] = tiles(shelf).map(placeOf) as [FakeElement, FakeElement];
    pa.click();
    pa.click();
    pb.click(); // another tile does not wait
    expect(r.deps.place.mock.calls.map((c: unknown[]) => c[0])).toEqual(["a", "b"]);
    done[0]!(true);
    await vi.waitFor(() => expect(r.deps.place).toHaveBeenCalledTimes(3));
    expect(r.deps.place.mock.calls.map((c: unknown[]) => c[0])).toEqual(["a", "b", "a"]);
  });

  it("no style attribute is written", () => {
    const r = rig([tile("b", "Polygon", "The picture this element comes from is missing or has changed"), tile("a")]);
    const shelf = mount(r);
    const place = placeOf(tiles(shelf)[1]!);
    press(place, 100, 100);
    move(300, 100);
    move(150, 120);
    const g = ghost()!;
    expect(created.includes(g)).toBe(true);
    for (const n of created) {
      expect(n.getAttribute("style")).toBeNull();
      expect(n.innerHTML).not.toMatch(/style=/i);
    }
    key(win, "Escape");
    r.list = [];
    shelf.refresh();
    for (const n of created) expect(n.getAttribute("style")).toBeNull();
  });
});
