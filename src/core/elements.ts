// The Elements shelf's list rules, shared by the PDF and the image editor:
// every cut keeps a small record of what was cut, so the piece can be placed
// again after it is deleted. Pure and small: no DOM, nothing from either
// editor. It loads only with Cut out, never at start-up.
//
// The list is stored oldest first (the newest is last, so a shelf shows it
// reversed). Every function returns a fresh project and never changes the
// one it is given, so history can keep the old one by reference.

import { cutShapePoints } from "./cut-shape";
import { ELEMENTS_MAX, type ProjectElement, type ProjectFile } from "./types";

const NONE: readonly ProjectElement[] = Object.freeze([]);

/** Shown once per editor mount when a cut pushes an old element out. */
export const ELEMENTS_FULL_NOTICE = "Elements keeps up to 100 pieces. The oldest one was removed to make room.";

/** The shelf, oldest first; [] when absent. */
export function elementsOf(p: ProjectFile): readonly ProjectElement[] {
  return p.elements ?? NONE;
}

/** Outline points the list holds (a rectangle or an ellipse holds none). */
export function elementPoints(list: readonly ProjectElement[]): number {
  let n = 0;
  for (const e of list) n += cutShapePoints(e.shape);
  return n;
}

/** `e` without its outline: kept as the box it was cut from. */
function asBox(e: ProjectElement): ProjectElement {
  const copy = { ...e };
  delete copy.shape;
  return copy;
}

/** p with `e` kept as the newest element.
 *
 *  An entry `same(old)` is true for is taken out first, and `e` takes its
 *  id: cutting the same thing again moves that element to the front rather
 *  than keeping a second copy of it.
 *
 *  `pointsLeft` is what the project's pieces and spots leave of the outline
 *  budget. Only an element that holds outline points spends it: a rectangle
 *  or an ellipse never costs a point, so it never pushes anything out on
 *  the budget's account. An outline that would not fit even on an empty
 *  shelf is dropped and the element is kept as its box, rather than
 *  emptying the shelf for nothing. Otherwise the oldest elements go until
 *  the list fits, and also while there are more than ELEMENTS_MAX.
 *
 *  Returns the new project and how many old elements were pushed out (a
 *  moved element is not counted: nothing was lost). */
export function keepElement(
  p: ProjectFile,
  e: ProjectElement,
  same: (old: ProjectElement) => boolean,
  pointsLeft: number,
): { project: ProjectFile; pushedOut: number } {
  // NaN or a negative budget (pieces already over it) leaves no room.
  const left = pointsLeft > 0 ? pointsLeft : 0;
  let kept: ProjectElement = e;
  let cost = cutShapePoints(e.shape);
  if (cost > left) {
    kept = asBox(kept);
    cost = 0;
  }
  const list: ProjectElement[] = [];
  let oldId: string | undefined;
  for (const o of elementsOf(p)) {
    if (same(o)) {
      if (oldId === undefined) oldId = o.id;
    } else list.push(o);
  }
  if (oldId !== undefined && oldId !== kept.id) kept = { ...kept, id: oldId };
  list.push(kept);

  // The walk over the outlines runs only when the new element spends
  // points; a count over the limit needs none of it.
  let points = cost > 0 ? elementPoints(list) : 0;
  let drop = 0;
  while (list.length - drop > 1 && (list.length - drop > ELEMENTS_MAX || points > left)) {
    points -= cutShapePoints(list[drop]?.shape);
    drop++;
  }
  const out = drop > 0 ? list.slice(drop) : list;
  return { project: { ...p, elements: out }, pushedOut: drop };
}

/** p without element `id`; the key is deleted when the list empties (a
 *  project never stores an empty shelf). Unknown id → p itself. */
export function removeElement(p: ProjectFile, id: string): ProjectFile {
  const list = elementsOf(p);
  const at = list.findIndex((e) => e.id === id);
  if (at < 0) return p;
  if (list.length === 1) return clearElements(p);
  return { ...p, elements: [...list.slice(0, at), ...list.slice(at + 1)] };
}

/** p with no `elements` key; p itself when it has none. */
export function clearElements(p: ProjectFile): ProjectFile {
  if (p.elements === undefined) return p;
  const { elements: _gone, ...rest } = p;
  return rest;
}
