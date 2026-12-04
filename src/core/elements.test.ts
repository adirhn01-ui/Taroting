import { describe, expect, it } from "vitest";
import { cutShapePoints } from "./cut-shape";
import { clearElements, elementPoints, elementsOf, ELEMENTS_FULL_NOTICE, keepElement, removeElement } from "./elements";
import { createProject } from "./project";
import { ELEMENTS_MAX, type CutShape, type PdfElement, type PhotoElement, type ProjectElement, type ProjectFile } from "./types";

/* ---------------- fixtures ---------------- */

/** A well-formed outline of `n` points (4 bytes each), as the stored form
 *  holds it. The bytes vary with `seed` so two outlines of one length differ. */
function outline(k: "lasso" | "polygon", n: number, seed = 1): CutShape {
  let s = "";
  for (let i = 0; i < n * 4; i++) s += String.fromCharCode((i * 37 + seed * 11) & 255);
  return { k, p: btoa(s) };
}

/** A PDF element; every element gets its own non-square cut away from 0. */
function pdf(id: string, shape?: CutShape, i = 0): PdfElement {
  const e: PdfElement = { id, t: "pdf", src: "s1", page: 2 + i, cut: [31 + i, 47 + 2 * i, 120 + i, 65 + 3 * i] };
  if (shape) e.shape = shape;
  return e;
}

function photo(id: string, shape?: CutShape): PhotoElement {
  const e: PhotoElement = {
    id,
    t: "photo",
    media: { path: "D:/pics/cat.jpg", size: 4096, mtimeMs: 1700, width: 1600, height: 900 },
    box: [210, 95, 340, 180],
    look: { scale: 0.75, sy: 1.4, rotate: 90, flipH: true },
  };
  if (shape) e.shape = shape;
  return e;
}

function withElements(list?: ProjectElement[]): ProjectFile {
  const p = createProject("Elements");
  return list === undefined ? p : { ...p, elements: list };
}

const ids = (p: ProjectFile): string[] => elementsOf(p).map((e) => e.id);
const never = (): boolean => false;

/* ---------------- tests ---------------- */

describe("elementsOf / elementPoints", () => {
  it("reads an absent shelf as empty and counts only outline points", () => {
    expect(elementsOf(withElements())).toEqual([]);
    const list = [pdf("a", outline("lasso", 7)), pdf("b"), pdf("c", { k: "ellipse" }), photo("d", outline("polygon", 4))];
    expect(elementPoints(list)).toBe(11);
    expect(elementPoints([])).toBe(0);
  });

  it("names the limit in the notice", () => {
    expect(ELEMENTS_MAX).toBe(100);
    expect(ELEMENTS_FULL_NOTICE).toBe("Elements keeps up to 100 pieces. The oldest one was removed to make room.");
  });
});

describe("keepElement", () => {
  it("keepElement adds the newest element last", () => {
    const a = pdf("a", undefined, 0);
    const b = pdf("b", outline("polygon", 3), 1);
    const p = withElements([a, b]);
    const c = pdf("c", outline("lasso", 9), 2);
    const r = keepElement(p, c, never, 1000);
    expect(ids(r.project)).toEqual(["a", "b", "c"]);
    expect(elementsOf(r.project)[2]).toBe(c);
    expect(r.pushedOut).toBe(0);
    // The project it was given is left as it was (history keeps it).
    expect(ids(p)).toEqual(["a", "b"]);
    expect(r.project).not.toBe(p);
    // A project with no shelf gets one holding just the new element.
    const fresh = keepElement(withElements(), photo("x"), never, 1000);
    expect(ids(fresh.project)).toEqual(["x"]);
  });

  it("keepElement moves the same element to the end under its old id", () => {
    const shape = outline("lasso", 5);
    const p = withElements([pdf("a", undefined, 0), pdf("b", shape, 1), pdf("c", undefined, 2)]);
    const again = pdf("new-id", shape, 1);
    const same = (o: ProjectElement): boolean =>
      o.t === "pdf" && o.page === again.page && o.cut.every((v, i) => v === again.cut[i]);
    const r = keepElement(p, again, same, 1000);
    expect(ids(r.project)).toEqual(["a", "c", "b"]);
    expect(elementsOf(r.project)[2]).toEqual({ ...again, id: "b" });
    expect(r.pushedOut).toBe(0);
    // The element handed in is not changed.
    expect(again.id).toBe("new-id");
  });

  it("keepElement at 100 pushes out the oldest and reports it", () => {
    const full = Array.from({ length: ELEMENTS_MAX }, (_, i) => pdf(`e${i}`, undefined, i % 7));
    const p = withElements(full);
    const r = keepElement(p, photo("x"), never, Infinity);
    const got = ids(r.project);
    expect(got.length).toBe(ELEMENTS_MAX);
    expect(got[0]).toBe("e1");
    expect(got[ELEMENTS_MAX - 1]).toBe("x");
    expect(r.pushedOut).toBe(1);
    // Moving an element that is already there loses nothing.
    const moved = keepElement(p, pdf("y"), (o) => o.id === "e40", Infinity);
    expect(ids(moved.project).length).toBe(ELEMENTS_MAX);
    expect(ids(moved.project)[0]).toBe("e0");
    expect(ids(moved.project)[ELEMENTS_MAX - 1]).toBe("e40");
    expect(moved.pushedOut).toBe(0);
  });

  it("keepElement over the outline budget pushes out oldest until it fits", () => {
    // a 10 + b 0 + c 20 + d 5 + new 30 = 65 points against 50 left: a goes
    // (55), then b, the oldest, though it costs nothing (55), then c (35).
    const p = withElements([
      pdf("a", outline("lasso", 10), 0),
      pdf("b", undefined, 1),
      pdf("c", outline("polygon", 20), 2),
      pdf("d", outline("lasso", 5), 3),
    ]);
    const r = keepElement(p, pdf("n", outline("lasso", 30, 2), 4), never, 50);
    expect(ids(r.project)).toEqual(["d", "n"]);
    expect(r.pushedOut).toBe(3);
    expect(elementPoints(elementsOf(r.project))).toBe(35);
    expect(cutShapePoints(elementsOf(r.project)[1]?.shape)).toBe(30);
    // At exactly the budget nothing goes.
    const exact = keepElement(p, pdf("n", outline("lasso", 30, 2), 4), never, 65);
    expect(ids(exact.project)).toEqual(["a", "b", "c", "d", "n"]);
    expect(exact.pushedOut).toBe(0);
  });

  it("keepElement with no room even for the new outline keeps it as its box", () => {
    const p = withElements([pdf("a", outline("lasso", 10), 0), photo("b")]);
    const big = photo("n", outline("lasso", 30, 3));
    const r = keepElement(p, big, never, 20);
    expect(ids(r.project)).toEqual(["a", "b", "n"]);
    expect(r.pushedOut).toBe(0);
    const kept = elementsOf(r.project)[2] ?? {};
    expect("shape" in kept).toBe(false);
    expect(kept).toEqual({ ...big, shape: undefined, id: "n" });
    expect(big.shape).toBeDefined();
    // A budget the pieces already passed, or not a number, leaves no room.
    for (const left of [-5, Number.NaN]) {
      const k = keepElement(withElements(), pdf("m", outline("polygon", 3)), never, left);
      expect("shape" in (elementsOf(k.project)[0] ?? {})).toBe(false);
    }
  });

  it("keepElement of a rectangle element ignores the budget", () => {
    // The shelf already holds more points than are left (a later piece used
    // them up): keeping a rectangle or an ellipse costs nothing, so nothing
    // is pushed out for it.
    const p = withElements([pdf("a", outline("lasso", 10), 0), pdf("b", outline("lasso", 12, 4), 1)]);
    for (const e of [pdf("r", undefined, 2), pdf("o", { k: "ellipse" }, 3)]) {
      const r = keepElement(p, e, never, 5);
      expect(ids(r.project)).toEqual(["a", "b", e.id]);
      expect(r.pushedOut).toBe(0);
      expect(elementsOf(r.project)[2]).toBe(e);
    }
  });
});

describe("removeElement / clearElements", () => {
  it("removeElement keeps the others in order", () => {
    const p = withElements([pdf("a"), photo("b"), pdf("c")]);
    const r = removeElement(p, "b");
    expect(ids(r)).toEqual(["a", "c"]);
    expect(ids(p)).toEqual(["a", "b", "c"]);
  });

  it("removeElement deletes the key when the last one goes", () => {
    const p = withElements([photo("only")]);
    const r = removeElement(p, "only");
    expect("elements" in r).toBe(false);
    expect(r.name).toBe(p.name);
    expect(ids(p)).toEqual(["only"]);
  });

  it("removeElement with an unknown id returns the same project", () => {
    const p = withElements([pdf("a"), pdf("b")]);
    expect(removeElement(p, "zz")).toBe(p);
    const none = withElements();
    expect(removeElement(none, "a")).toBe(none);
  });

  it("clearElements returns the same project when there are none", () => {
    const none = withElements();
    expect(clearElements(none)).toBe(none);
    const p = withElements([pdf("a"), photo("b")]);
    const r = clearElements(p);
    expect("elements" in r).toBe(false);
    expect(r.id).toBe(p.id);
    expect(ids(p)).toEqual(["a", "b"]);
  });
});
