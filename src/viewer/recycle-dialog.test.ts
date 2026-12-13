// "Move to Recycle Bin?" against a small fake DOM (vitest runs in node): what
// it says, where focus opens, and that every way out answers once and lets
// go of the trap, the key listener and the placement.

import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  trapReleases: 0,
  placeReleases: 0,
  focused: [] as { container: unknown; selector?: string }[],
  frames: [] as (() => void)[],
}));
vi.mock("../ui/focus", () => ({
  trapTab: () => () => void m.trapReleases++,
  focusFirst: (container: unknown, selector?: string) => {
    m.focused.push({ container, selector });
    return true;
  },
}));
vi.mock("../ui/errors", () => ({
  placeOverlay: (node: El) => {
    body.appendChild(node);
    return () => void m.placeReleases++;
  },
}));
vi.mock("../ui/icons", () => ({ icon: (n: string) => `<svg data-i="${n}"></svg>` }));

type Handler = (e: unknown) => void;
class Listeners {
  private map = new Map<string, Set<Handler>>();
  addEventListener(t: string, fn: Handler): void {
    if (!this.map.has(t)) this.map.set(t, new Set());
    this.map.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.map.get(t)?.delete(fn);
  }
  fire(t: string, e: unknown): void {
    for (const fn of [...(this.map.get(t) ?? [])]) fn(e);
  }
  count(t: string): number {
    return this.map.get(t)?.size ?? 0;
  }
}
class El extends Listeners {
  readonly tagName: string;
  children: El[] = [];
  parentNode: El | null = null;
  className = "";
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  type = "";
  title = "";
  /** Markup set as markup: only the icon may ever arrive this way. */
  innerHTML = "";
  private text = "";
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  set textContent(v: string) {
    this.children = [];
    this.text = v;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join("");
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  appendChild(c: El): El {
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs: El[]): void {
    for (const c of cs) this.appendChild(c);
  }
  remove(): void {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  find(pred: (e: El) => boolean): El[] {
    const out: El[] = [];
    const walk = (e: El): void => {
      for (const c of e.children) {
        if (pred(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  click(): void {
    this.fire("click", { target: this });
  }
}
const body = new El("body");
const doc = Object.assign(new Listeners(), { body, createElement: (tag: string) => new El(tag) });
vi.stubGlobal("document", doc);
vi.stubGlobal("requestAnimationFrame", (fn: () => void) => m.frames.push(fn));

const { askRecycle, RECYCLE_TITLE } = await import("./recycle-dialog");

const backdrop = (): El | undefined => body.children.find((c) => c.className === "modal-backdrop");
const byAct = (act: string): El => backdrop()!.find((e) => e.dataset.act === act)[0]!;
const runFrames = (): void => {
  for (const f of m.frames.splice(0)) f();
};

beforeEach(() => {
  body.children = [];
  m.trapReleases = 0;
  m.placeReleases = 0;
  m.focused = [];
  m.frames = [];
});

describe("askRecycle", () => {
  it("says what will happen to which file, the name as text", () => {
    const name = `<img src=x onerror=alert(1)> "q".jpg`;
    const ask = askRecycle(name);
    const b = backdrop()!;
    expect(b.find((e) => e.className === "modal__header")[0]!.textContent).toBe(RECYCLE_TITLE);
    expect(RECYCLE_TITLE).toBe("Move to Recycle Bin?");
    expect(b.find((e) => e.className === "modal__text")[0]!.textContent).toBe(`"${name}" will be moved to the Recycle Bin.`);
    // Nothing but the X's icon went in as markup.
    expect(b.find((e) => e.innerHTML !== "").map((e) => e.innerHTML)).toEqual([`<svg data-i="x"></svg>`]);
    const buttons = b.find((e) => e.tagName === "BUTTON" && e.textContent !== "");
    expect(buttons.map((e) => e.textContent)).toEqual(["Cancel", "Move to Recycle Bin"]);
    // The primary, not the red of a permanent delete.
    expect(byAct("recycle").className).toBe("btn btn--primary");
    ask.cancel();
  });

  it("opens with focus on Move to Recycle Bin", () => {
    const ask = askRecycle("a.png");
    runFrames();
    expect(m.focused).toEqual([{ container: backdrop(), selector: '[data-act="recycle"]' }]);
    ask.cancel();
  });

  const ways: [string, (b: El) => void, boolean][] = [
    ["Move to Recycle Bin", () => byAct("recycle").click(), true],
    ["Cancel", () => byAct("dismiss").click(), false],
    ["the X", () => byAct("cancel").click(), false],
    ["Escape", () => doc.fire("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} }), false],
    ["the backdrop", (b) => b.fire("pointerdown", { target: b }), false],
  ];
  for (const [what, act, want] of ways) {
    it(`${what} answers ${want} once and lets go of everything`, async () => {
      const ask = askRecycle("a.png");
      const b = backdrop()!;
      expect(doc.count("keydown")).toBe(1);
      act(b);
      // A second way out after the first changes nothing.
      b.fire("pointerdown", { target: b });
      ask.cancel();
      await expect(ask.result).resolves.toBe(want);
      expect(backdrop()).toBeUndefined();
      expect(m.trapReleases).toBe(1);
      expect(m.placeReleases).toBe(1);
      expect(doc.count("keydown")).toBe(0);
    });
  }

  it("a click inside the dialog is not the backdrop", () => {
    const ask = askRecycle("a.png");
    const b = backdrop()!;
    b.fire("pointerdown", { target: b.children[0] });
    expect(backdrop()).toBe(b);
    // Other keys leave it up.
    doc.fire("keydown", { key: "ArrowRight", preventDefault() {}, stopPropagation() {} });
    expect(backdrop()).toBe(b);
    ask.cancel();
  });

  it("cancel() answers false and leaves no focus behind for a later frame", async () => {
    const ask = askRecycle("a.png");
    ask.cancel();
    runFrames();
    await expect(ask.result).resolves.toBe(false);
    expect(m.focused).toEqual([]);
    expect(m.trapReleases).toBe(1);
  });
});
