// "Move to Recycle Bin?" for the viewer's Delete row. Imported only when the
// row is picked. The app's modal pattern (src/ui/temp-project.ts askKeepTemp):
// .modal-backdrop + .modal, the Tab trap, focus on the primary, Escape, the
// backdrop and the X cancel, placed over a fullscreen viewer when there is
// one. Built with createElement so the file name only ever goes in as text.
// Not red: the file can be restored from the bin.

import { placeOverlay } from "../ui/errors";
import { focusFirst, trapTab } from "../ui/focus";
import { icon } from "../ui/icons";

export interface RecycleAsk {
  /** true: move it; false: any way out (Cancel, X, Escape, the backdrop, cancel()). */
  readonly result: Promise<boolean>;
  /** Close the dialog as a cancel (the viewer went away or moved on). */
  cancel(): void;
}

export const RECYCLE_TITLE = "Move to Recycle Bin?";

export function askRecycle(name: string): RecycleAsk {
  let close: (yes: boolean) => void = () => {};
  const result = new Promise<boolean>((resolve) => {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] => {
      const e = document.createElement(tag);
      e.className = cls;
      if (text !== undefined) e.textContent = text;
      return e;
    };
    const backdrop = el("div", "modal-backdrop");
    const modal = el("div", "modal");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", RECYCLE_TITLE);
    const header = el("div", "modal__header");
    const xBtn = el("button", "btn btn--ghost btn--icon btn--sm");
    xBtn.type = "button";
    xBtn.dataset.act = "cancel";
    xBtn.title = "Cancel";
    xBtn.setAttribute("aria-label", "Cancel");
    xBtn.innerHTML = icon("x", 14);
    header.append(el("span", "", RECYCLE_TITLE), xBtn);
    const body = el("div", "modal__body");
    body.append(el("div", "modal__text", `"${name}" will be moved to the Recycle Bin.`));
    const footer = el("div", "modal__footer");
    const cancelBtn = el("button", "btn", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.dataset.act = "dismiss";
    const okBtn = el("button", "btn btn--primary", "Move to Recycle Bin");
    okBtn.type = "button";
    okBtn.dataset.act = "recycle";
    footer.append(cancelBtn, okBtn);
    modal.append(header, body, footer);
    backdrop.append(modal);
    const releasePlacement = placeOverlay(backdrop);
    const releaseTrap = trapTab(backdrop);

    let closed = false;
    // Every way out funnels through here, so the trap, the key listener and
    // the placement go on all of them and the answer is given once.
    close = (yes: boolean): void => {
      if (closed) return;
      closed = true;
      releaseTrap();
      document.removeEventListener("keydown", onKey, true);
      releasePlacement();
      backdrop.remove();
      resolve(yes);
    };
    function onKey(e: KeyboardEvent): void {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close(false);
    }
    document.addEventListener("keydown", onKey, true);
    backdrop.addEventListener("pointerdown", (e) => {
      if (e.target === backdrop) close(false);
    });
    xBtn.addEventListener("click", () => close(false));
    cancelBtn.addEventListener("click", () => close(false));
    okBtn.addEventListener("click", () => close(true));
    // Deferred a frame so the modal is laid out (focusFirst skips anything
    // with no box). Until then focus may still be behind it, which is why the
    // viewer's keys go by the backdrop's presence, not by focus.
    requestAnimationFrame(() => {
      if (!closed) focusFirst(backdrop, '[data-act="recycle"]');
    });
  });
  return { result, cancel: () => close(false) };
}
