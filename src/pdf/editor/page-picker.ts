// "Insert pages from PDF" (0.9.6): after the files are picked, which of their
// pages come in. The file being inserted is not on screen, so its pages are
// SHOWN: the page rail's thumbnails in a grid, in its chooser mode (`toggle`),
// so the pictures render lazily, one at a time from idle, from the rail's own
// small cache, and are all freed when the dialog closes. Every page starts
// chosen and focus sits on Insert: Enter keeps the one-step whole-file insert.
//
// The app's modal pattern, whole (as pictures-dialog.ts): .modal-backdrop +
// .modal, trapTab and the shortcut block released on EVERY close path
// (Escape, the backdrop, X, Cancel, Insert, the editor going away through
// registerOverlay). Loaded with import() on the first insert: its code and
// stylesheet are their own chunk.

import "./page-picker.css";
import { Store } from "../../core/store";
import { blockShortcuts } from "../../core/shortcuts";
import { PDF_MAX_PAGES } from "../../core/types";
import { focusFirst, trapTab } from "../../ui/focus";
import { icon } from "../../ui/icons";
import type { PdfDoc, PdfViewPage } from "../types";
import { createThumbRail } from "../view/thumbs";
import { formatPageList } from "./page-list";

export interface PdfPagePickFile {
  /** shown name (file name with extension) */
  name: string;
  doc: PdfDoc;
}

export interface PdfPagePickHost {
  /** the editor's overlay registry: it closes the dialog when the editor goes */
  registerOverlay(close: () => void): () => void;
}

export const PICK_TITLE = "Insert pages from PDF";
export const PICK_HINT = "Click pages to choose them. Shift+click chooses every page in between.";
export const PICK_NONE_TITLE = "Choose at least one page";

/** The chosen pages of one file (0-based), said briefly. */
export function pickSummary(chosen: readonly number[], total: number): string {
  if (total === 1) return chosen.length > 0 ? "1 page" : "No pages";
  if (chosen.length === 0) return "No pages";
  if (chosen.length >= total) return `All ${total} pages`;
  return `${chosen.length} of ${total} pages: ${formatPageList(chosen.map((i) => i + 1))}`;
}

/** A file in the File list: "report.pdf (5 of 12)". */
export function fileOptionText(name: string, chosen: number, total: number): string {
  return `${name} (${chosen} of ${total})`;
}

/** The Insert button: "Insert 5 pages" / "Insert 1 page" / "Insert" (none). */
export function insertLabel(n: number): string {
  if (n <= 0) return "Insert";
  return n === 1 ? "Insert 1 page" : `Insert ${n} pages`;
}

/** Shown while more pages are chosen than the project can still take. */
export function roomNote(room: number): string {
  return `A PDF project holds up to ${PDF_MAX_PAGES.toLocaleString()} pages. Choose ${room.toLocaleString()} or fewer.`;
}

/** Every page of `doc`, as the rail shows them. */
function railPages(doc: PdfDoc): PdfViewPage[] {
  return Array.from({ length: doc.numPages }, (_, i) => ({ key: `p${i}`, doc, index: i, rotate: 0 }));
}

const allOf = (doc: PdfDoc): number[] => Array.from({ length: doc.numPages }, (_, i) => i);

/** Per file, the 0-based pages to insert (ascending; [] = none), or null for
 *  every way out but Insert. `room` = how many more pages the project holds.
 *  The rail is disposed BEFORE the promise settles (the caller may destroy
 *  the documents right after). */
export function askPdfPages(host: PdfPagePickHost, files: readonly PdfPagePickFile[], room: number): Promise<number[][] | null> {
  if (files.length === 0) return Promise.resolve([]);
  const cap = Number.isFinite(room) ? Math.max(0, Math.floor(room)) : Infinity;
  return new Promise((resolve) => {
    const picks: number[][] = files.map((f) => allOf(f.doc));
    let cur = 0;
    let closed = false;

    const backdrop = document.createElement("div");
    backdrop.className = "modal-backdrop";
    const modal = document.createElement("div");
    modal.className = "modal pdfed-pick";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "pdfed-pick-title");

    const header = document.createElement("div");
    header.className = "modal__header";
    const heading = document.createElement("span");
    heading.id = "pdfed-pick-title";
    heading.textContent = PICK_TITLE;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "btn btn--ghost btn--icon btn--sm";
    x.title = "Close";
    x.setAttribute("aria-label", "Close");
    x.innerHTML = icon("x", 14);
    header.append(heading, x);

    const body = document.createElement("div");
    body.className = "modal__body pdfed-pick__body";

    const fileRow = document.createElement("div");
    fileRow.className = "field";
    const fileLabel = document.createElement("label");
    fileLabel.textContent = "File";
    let select: HTMLSelectElement | null = null;
    const options: HTMLOptionElement[] = [];
    if (files.length === 1) {
      const name = document.createElement("span");
      name.className = "pdfed-pick__file";
      name.textContent = files[0]!.name;
      name.title = files[0]!.doc.path;
      fileRow.append(fileLabel, name);
    } else {
      select = document.createElement("select");
      select.className = "select";
      select.id = "pdfed-pick-file";
      fileLabel.htmlFor = select.id;
      files.forEach((f, i) => {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = fileOptionText(f.name, picks[i]!.length, f.doc.numPages);
        select!.appendChild(opt);
        options.push(opt);
      });
      select.value = "0";
      fileRow.append(fileLabel, select);
    }

    const bar = document.createElement("div");
    bar.className = "pdfed-pick__bar";
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "btn btn--ghost btn--sm";
    allBtn.id = "pdfed-pick-all";
    allBtn.textContent = "Select all";
    const noneBtn = document.createElement("button");
    noneBtn.type = "button";
    noneBtn.className = "btn btn--ghost btn--sm";
    noneBtn.id = "pdfed-pick-none";
    noneBtn.textContent = "Select none";
    const count = document.createElement("span");
    count.className = "pdfed-pick__count";
    count.id = "pdfed-pick-count";
    bar.append(allBtn, noneBtn, count);

    const sel = new Store<number[]>(picks[0]!.slice());
    const rail = createThumbRail({ onPick: () => {}, selection: sel, toggle: true });
    rail.el.classList.add("pdfed-pick__rail");
    rail.el.setAttribute("aria-label", `Pages of ${files[0]!.name}`);

    const hint = document.createElement("div");
    hint.className = "pdfed-pick__hint";
    hint.textContent = PICK_HINT;
    const note = document.createElement("div");
    note.className = "pdfed-pick__note";
    note.id = "pdfed-pick-note";
    note.hidden = true;
    body.append(fileRow, bar, rail.el, hint, note);

    const footer = document.createElement("div");
    footer.className = "modal__footer";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn";
    cancel.textContent = "Cancel";
    const insert = document.createElement("button");
    insert.type = "button";
    insert.className = "btn btn--primary";
    insert.id = "pdfed-pick-insert";
    footer.append(cancel, insert);
    modal.append(header, body, footer);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
    rail.setPages(railPages(files[0]!.doc));

    /** Everything that follows the choice: the count, the file's entry in the
     *  list, the Insert button and the limit note. */
    const paint = (): void => {
      const f = files[cur]!;
      count.textContent = pickSummary(picks[cur]!, f.doc.numPages);
      const opt = options[cur];
      if (opt) opt.textContent = fileOptionText(f.name, picks[cur]!.length, f.doc.numPages);
      let total = 0;
      for (const p of picks) total += p.length;
      insert.textContent = insertLabel(total);
      insert.disabled = total === 0 || total > cap;
      insert.title = total === 0 ? PICK_NONE_TITLE : "";
      const over = total > cap;
      note.hidden = !over;
      note.textContent = over ? roomNote(cap) : "";
    };
    paint();
    const unsubSel = sel.subscribe((v) => {
      if (closed) return;
      picks[cur] = v.slice();
      paint();
    });

    select?.addEventListener("change", () => {
      const next = Number(select!.value);
      if (!Number.isInteger(next) || next < 0 || next >= files.length || next === cur) return;
      // the store notifies on a microtask: keep what this file had first
      picks[cur] = sel.get().slice();
      cur = next;
      sel.set(picks[cur]!.slice());
      rail.setPages(railPages(files[cur]!.doc));
      rail.el.scrollTop = 0;
      rail.el.setAttribute("aria-label", `Pages of ${files[cur]!.name}`);
      paint();
    });
    allBtn.addEventListener("click", () => sel.set(allOf(files[cur]!.doc)));
    noneBtn.addEventListener("click", () => sel.set([]));

    const releaseTrap = trapTab(backdrop);
    const releaseKeys = blockShortcuts();
    let unregister: () => void = () => {};
    const close = (answer: number[][] | null): void => {
      if (closed) return;
      closed = true;
      // the documents may be destroyed as soon as this resolves: the rail
      // lets go of them (and zeroes its canvases) first
      rail.dispose();
      unsubSel();
      unregister();
      releaseTrap();
      releaseKeys();
      document.removeEventListener("keydown", onKey, true);
      backdrop.remove();
      resolve(answer);
    };
    const doInsert = (): void => {
      if (insert.disabled) return;
      picks[cur] = sel.get().slice();
      close(picks.map((p) => [...p]));
    };
    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close(null);
        return;
      }
      if (e.key !== "Enter") return;
      const t = e.target as HTMLElement | null;
      // the rail toggles its focused page, a button presses itself, the list
      // opens: Enter belongs to them
      if (t && (rail.el.contains(t) || t.tagName === "SELECT" || t.tagName === "BUTTON")) return;
      e.preventDefault();
      e.stopPropagation();
      doInsert();
    }
    document.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) close(null);
    });
    x.addEventListener("click", () => close(null));
    cancel.addEventListener("click", () => close(null));
    insert.addEventListener("click", doInsert);
    unregister = host.registerOverlay(() => close(null));
    focusFirst(backdrop, "#pdfed-pick-insert");
  });
}
