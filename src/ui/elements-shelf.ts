// The Elements shelf: every piece cut with Cut out is kept here and can be
// placed again. This module is only the section's DOM and its gestures
// (tiles, thumbnails as they come into view, click / keyboard / mouse drag
// to place, remove, Clear all, the empty line). It knows nothing about PDFs
// or photos: each editor's adapter hands it the tiles and does the placing,
// so the same shelf behaves the same in both editors.
//
// It is loaded lazily with Cut out and exists only while Cut out is the
// tool. It subscribes to nothing itself (the adapter calls refresh), the
// thumbnail observer lives only while there is a tile, and the drag's window
// listeners only between a press and its release.

import "./elements-shelf.css";
import { icon } from "./icons";

export interface ShelfTile {
  id: string;
  /** the shape word, the Cut out chooser's label: "Lasso" (the drag ghost's label) */
  shape: string;
  /** accessible description: "Lasso, page 3" */
  describe: string;
  /** null = can be placed; else the reason shown as the tooltip */
  blocked: string | null;
}

export interface ShelfDeps {
  /** the scroll container the section lives in (the right-hand panel); the
   *  thumbnail observer's root */
  scroller: HTMLElement;
  /** the tiles, newest first; re-read on `refresh()` */
  tiles(): readonly ShelfTile[];
  /** draw element `id`'s thumbnail fitted into side × side device px; null =
   *  cannot be drawn (the tile shows empty, and `tiles()` is re-read so the
   *  adapter can mark it blocked) */
  thumb(id: string, side: number): Promise<HTMLCanvasElement | null>;
  /** place element `id`; `at` = the drop point (client px) or null for a
   *  click. Resolves false when it was refused (the adapter said why). */
  place(id: string, at: { clientX: number; clientY: number } | null): boolean | Promise<boolean>;
  /** can a drop land at this client point (PDF: over a page; image: over the stage) */
  canDrop(clientX: number, clientY: number): boolean;
  remove(id: string): void;
  clearAll(): void;
}

export interface Shelf {
  /** the section; the adapter puts it in place */
  readonly el: HTMLElement;
  /** re-read tiles(): keyed by id, nodes reused */
  refresh(): void;
  /** ends a drag, disconnects the observer, removes el */
  dispose(): void;
}

export const EMPTY_TEXT = "Every piece you cut is kept here, so you can place it again.";
const TITLE = "Elements";
const CLEAR_TEXT = "Clear all";
const CLEAR_TIP = "Remove every element. Undo brings them back";
const PLACE_TIP = "Click to place it, or drag it into place";
const REMOVE_TIP = "Remove element";
/** The largest thumbnail drawn, in device px: a tile is about 77 CSS px. */
const THUMB_MAX = 160;
/** A press that moves less than this on both axes is still a click (the
 *  video editor's media drag uses the same rule). */
const DRAG_PX = 4;
/** The drag ghost sits this far below and right of the pointer, as the media drag's does. */
const GHOST_OFFSET = 12;
/** The ghost's thumbnail box, in CSS px (`.media-drag-ghost__thumb`). */
const GHOST_W = 40;
const GHOST_H = 24;

interface TileNodes {
  tile: HTMLElement;
  place: HTMLButtonElement;
  /** what the place button shows now, so a refresh writes only what changed */
  data: ShelfTile;
}

function freeCanvas(c: HTMLCanvasElement): void {
  // A detached canvas keeps its backing store until it is collected; zeroing
  // it gives the memory back now (a full shelf holds up to 100 of them).
  c.width = 0;
  c.height = 0;
  c.remove();
}

export function createShelf(deps: ShelfDeps): Shelf {
  const el = document.createElement("section");
  el.className = "insp-section elem-shelf";
  const head = document.createElement("div");
  head.className = "elem-shelf__head";
  const title = document.createElement("div");
  title.className = "insp-section__title";
  title.textContent = TITLE;
  head.appendChild(title);
  el.appendChild(head);

  let disposed = false;
  let order: ShelfTile[] = [];
  const nodes = new Map<string, TileNodes>();
  /** drawn thumbnails, by element id; freed when the element leaves */
  const thumbs = new Map<string, HTMLCanvasElement>();
  /** the tile node → its id, for the observer's entries */
  const idOf = new WeakMap<Element, string>();

  // The parts that exist only in one of the two states (empty / tiles).
  let empty: HTMLElement | null = null;
  let grid: HTMLElement | null = null;
  let clear: HTMLButtonElement | null = null;
  let observer: IntersectionObserver | null = null;

  /* ---------------------------- thumbnails ---------------------------- */

  /** ids the observer last reported on screen, with the side to draw them at */
  const visible = new Map<string, number>();
  /** ids waiting for their thumbnail, with the side to draw at */
  const queued = new Map<string, number>();
  let drawing = false;

  const onIntersect = (entries: IntersectionObserverEntry[]): void => {
    if (disposed) return;
    for (const entry of entries) {
      const id = idOf.get(entry.target);
      if (id === undefined || !nodes.has(id)) continue;
      if (!entry.isIntersecting) {
        visible.delete(id);
        continue;
      }
      // The size comes off the entry itself: the shelf never measures.
      const dpr = window.devicePixelRatio || 1;
      const side = Math.max(1, Math.min(THUMB_MAX, Math.ceil(entry.boundingClientRect.width * dpr)));
      visible.set(id, side);
      if (thumbs.has(id) || queued.has(id)) continue;
      queued.set(id, side);
    }
    void pump();
  };

  /** Draw the queued thumbnails one at a time (each is a page render or a
   *  decode), newest tile first; a tile that left view or was removed before
   *  its turn is skipped (the observer queues it again when it comes back). */
  const pump = async (): Promise<void> => {
    if (drawing) return;
    drawing = true;
    try {
      for (;;) {
        if (disposed) return;
        let next: string | null = null;
        for (const t of order) {
          if (queued.has(t.id)) {
            next = t.id;
            break;
          }
        }
        if (next === null) {
          queued.clear(); // whatever is left belongs to removed tiles
          return;
        }
        const side = queued.get(next)!;
        queued.delete(next);
        if (!visible.has(next) || thumbs.has(next)) continue;
        let c: HTMLCanvasElement | null = null;
        try {
          c = await deps.thumb(next, side);
        } catch {
          c = null;
        }
        const n = nodes.get(next);
        if (disposed || !n || thumbs.has(next)) {
          if (c) freeCanvas(c);
          continue;
        }
        if (c) {
          thumbs.set(next, c);
          n.place.appendChild(c);
        } else {
          // Could not be drawn: the adapter may now know why (a missing file).
          refresh();
        }
      }
    } finally {
      drawing = false;
    }
  };

  /* ------------------------------ placing ----------------------------- */

  /** a placement still awaiting (an image decode), by id: the next click on
   *  the same tile waits for it, so each click places once, in order */
  const pending = new Map<string, Promise<unknown>>();

  const runPlace = (id: string, at: { clientX: number; clientY: number } | null): void => {
    if (disposed) return;
    const prev = pending.get(id);
    const go = (): boolean | Promise<boolean> => (disposed ? false : deps.place(id, at));
    // Nothing waiting: place in this very event, so a placement that is
    // synchronous lands before the next input is handled.
    const result = prev ? prev.then(go, go) : go();
    if (!(result instanceof Promise)) return;
    const p: Promise<unknown> = result.finally(() => {
      if (pending.get(id) === p) pending.delete(id);
    });
    pending.set(id, p);
  };

  /* ------------------------------- drag ------------------------------- */

  /** set when a press passed the drag threshold; the click that may follow
   *  the release must not place a second copy. Cleared by the next press. */
  let dragged = false;
  /** the drag in progress (press seen, release not yet), or null */
  let drag: { id: string; end(): void } | null = null;

  const startPress = (id: string, e: PointerEvent): void => {
    drag?.end();
    const downX = e.clientX;
    const downY = e.clientY;
    let dragging = false;
    let ghost: HTMLElement | null = null;

    const buildGhost = (): void => {
      const g = document.createElement("div");
      g.className = "media-drag-ghost";
      const box = document.createElement("div");
      box.className = "media-drag-ghost__thumb";
      const src = thumbs.get(id);
      if (src && src.width > 0 && src.height > 0) {
        // A copy, not the tile's own canvas: the tile keeps showing it.
        const dpr = window.devicePixelRatio || 1;
        const c = document.createElement("canvas");
        c.width = Math.round(GHOST_W * dpr);
        c.height = Math.round(GHOST_H * dpr);
        const k = Math.min(c.width / src.width, c.height / src.height);
        const w = src.width * k;
        const h = src.height * k;
        c.getContext("2d")?.drawImage(src, (c.width - w) / 2, (c.height - h) / 2, w, h);
        box.appendChild(c);
      }
      const label = document.createElement("span");
      label.textContent = nodes.get(id)?.data.shape ?? "";
      g.append(box, label);
      document.body.appendChild(g);
      ghost = g;
    };

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.abs(ev.clientX - downX) < DRAG_PX && Math.abs(ev.clientY - downY) < DRAG_PX) return;
        dragging = true;
        dragged = true;
        buildGhost();
      }
      if (!ghost) return;
      // Ask before moving the ghost: canDrop may measure, and a measure right
      // after a style write would force a layout on every move.
      const ok = deps.canDrop(ev.clientX, ev.clientY);
      ghost.style.left = `${ev.clientX + GHOST_OFFSET}px`;
      ghost.style.top = `${ev.clientY + GHOST_OFFSET}px`;
      ghost.classList.toggle("media-drag-ghost--no", !ok);
    };
    const onUp = (ev: PointerEvent): void => {
      const drop = dragging && deps.canDrop(ev.clientX, ev.clientY);
      end();
      if (drop) runPlace(id, { clientX: ev.clientX, clientY: ev.clientY });
    };
    const onCancel = (): void => end();
    const onKey = (ev: KeyboardEvent): void => {
      // Before the threshold the press is still a click: Escape is the editor's.
      if (ev.key !== "Escape" || !dragging) return;
      // The editor must not also take this Escape (it would deselect).
      ev.preventDefault();
      ev.stopPropagation();
      end();
    };
    // The single exit of a drag: release, cancel, Escape, the tile going
    // away and dispose all come here.
    const end = (): void => {
      if (drag !== self) return;
      drag = null;
      // A mouse press focused the tile. Give the focus back: a drag sends no
      // click to do it, and in an editor a focused button takes the next
      // Space (hold to pan) as a click, which would place one more copy.
      nodes.get(id)?.place.blur();
      ghost?.remove();
      ghost = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
    };
    const self = { id, end };
    drag = self;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
  };

  /* ------------------------------- tiles ------------------------------ */

  const paintPlace = (n: TileNodes, t: ShelfTile): void => {
    const b = n.place;
    const blocked = t.blocked;
    b.title = blocked ?? PLACE_TIP;
    b.setAttribute("aria-label", PLACE_TIP);
    // The reason is in the tooltip; a screen reader hears it after the description.
    b.setAttribute("aria-description", blocked ? `${t.describe}. ${blocked}` : t.describe);
    if (blocked) b.setAttribute("aria-disabled", "true");
    else b.removeAttribute("aria-disabled");
    b.classList.toggle("elem-shelf__place--blocked", !!blocked);
    n.data = t;
  };

  const makeTile = (t: ShelfTile): TileNodes => {
    const id = t.id;
    const tile = document.createElement("div");
    tile.className = "elem-shelf__tile";
    // Two sibling buttons, never one inside the other: a button in a button
    // is invalid and breaks keyboard focus.
    const place = document.createElement("button");
    place.type = "button";
    place.className = "elem-shelf__place";
    place.addEventListener("pointerdown", (e) => {
      dragged = false;
      // A touch or pen drag scrolls the panel: dragging is a mouse gesture.
      if (e.pointerType === "mouse" && e.button === 0) startPress(id, e);
    });
    place.addEventListener("click", (e) => {
      // A pointer click (a tap too) gives the focus back, for the reason the
      // drag's end does; a keyboard click keeps it where the user put it, so
      // Enter places again.
      if (e.detail > 0) place.blur();
      // A keyboard click (detail 0) always places; a pointer click that
      // ended a drag does not.
      if (dragged && e.detail !== 0) {
        dragged = false;
        return;
      }
      // A blocked tile asks too: the adapter checks again (the file may have
      // been located since) and either places or says why not.
      runPlace(id, null);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn btn--ghost btn--icon btn--sm elem-shelf__remove";
    remove.title = REMOVE_TIP;
    remove.setAttribute("aria-label", REMOVE_TIP);
    remove.innerHTML = icon("x", 12);
    remove.addEventListener("click", () => {
      if (!disposed) deps.remove(id);
    });
    tile.append(place, remove);
    idOf.set(tile, id);
    const n: TileNodes = { tile, place, data: t };
    paintPlace(n, t);
    return n;
  };

  const dropTile = (id: string): void => {
    const n = nodes.get(id);
    if (!n) return;
    nodes.delete(id);
    observer?.unobserve(n.tile);
    n.tile.remove();
    visible.delete(id);
    queued.delete(id);
    const c = thumbs.get(id);
    if (c) {
      thumbs.delete(id);
      freeCanvas(c);
    }
    if (drag?.id === id) drag.end();
  };

  const showEmpty = (): void => {
    observer?.disconnect();
    observer = null;
    grid?.remove();
    grid = null;
    clear?.remove();
    clear = null;
    if (!empty) {
      empty = document.createElement("p");
      empty.className = "elem-shelf__empty";
      empty.textContent = EMPTY_TEXT;
      el.appendChild(empty);
    }
  };

  const showGrid = (): HTMLElement => {
    if (empty) {
      empty.remove();
      empty = null;
    }
    if (!clear) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn btn--ghost btn--sm elem-shelf__clear";
      b.textContent = CLEAR_TEXT;
      b.title = CLEAR_TIP;
      b.addEventListener("click", () => {
        if (!disposed) deps.clearAll();
      });
      head.appendChild(b);
      clear = b;
    }
    if (!grid) {
      grid = document.createElement("div");
      grid.className = "elem-shelf__grid";
      el.appendChild(grid);
      observer = new IntersectionObserver(onIntersect, { root: deps.scroller, rootMargin: "64px" });
    }
    return grid;
  };

  function refresh(): void {
    if (disposed) return;
    const next = deps.tiles();
    const keep = new Set<string>();
    for (const t of next) keep.add(t.id);
    for (const id of [...nodes.keys()]) if (!keep.has(id)) dropTile(id);
    order = next.slice();
    if (order.length === 0) {
      showEmpty();
      return;
    }
    const g = showGrid();
    let i = 0;
    let unblocked = false;
    for (const t of order) {
      let n = nodes.get(t.id);
      if (!n) {
        n = makeTile(t);
        nodes.set(t.id, n);
        observer!.observe(n.tile);
      } else if (
        n.data.blocked !== t.blocked ||
        n.data.describe !== t.describe ||
        n.data.shape !== t.shape
      ) {
        // A tile on screen that could not be drawn while it was blocked is
        // asked again once it can be placed (its file was located since):
        // the observer would not report it again until it is scrolled away.
        const side = visible.get(t.id);
        if (n.data.blocked !== null && t.blocked === null && side !== undefined && !thumbs.has(t.id) && !queued.has(t.id)) {
          queued.set(t.id, side);
          unblocked = true;
        }
        paintPlace(n, t);
      } else {
        n.data = t;
      }
      // Move a node only when it is out of place: focus and thumbnails stay put.
      const at = g.childNodes[i] ?? null;
      if (at !== n.tile) g.insertBefore(n.tile, at);
      i++;
    }
    if (unblocked) void pump();
  }

  refresh();

  return {
    el,
    refresh,
    dispose(): void {
      if (disposed) return;
      drag?.end();
      disposed = true;
      observer?.disconnect();
      observer = null;
      for (const c of thumbs.values()) freeCanvas(c);
      thumbs.clear();
      queued.clear();
      visible.clear();
      nodes.clear();
      pending.clear();
      el.remove();
    },
  };
}
