// The one colour button: a face and the colour's hex, opening the shared
// picker (./color-picker, imported on the click) anchored to itself. A
// visible "#rrggbb" says "a code goes here" without an always-shown field,
// and the picker opens with that hex field focused.
//
// PERF: at rest a mounted button is one element, two spans and one click
// listener. The picker chunk loads on the first click; every other listener
// belongs to the picker and dies with it.
//
// The colour reaches the face through the CSSOM only (see the header of
// ./color-picker.ts for why a style attribute renders blank in the packaged
// build). Also home of the shared ink shelf, so every editor's colour rows
// offer the same twelve.

import "./color-button.css";
import { describeError } from "../core/ipc";
import { INK_COLORS_MAX, normalizeHexColor, settingsStore, updateSettings } from "../core/session";
import type { ColorPickerHandle } from "./color-picker";
import { toast } from "./toast";

/** The button's tooltip: what is behind it. */
export const COLOR_BUTTON_TITLE = "Hex code, eyedropper and more colors";
/** The caption of a row whose value is "no colour" (a text box without fill). */
export const COLOR_NONE_LABEL = "None";

/** The base ink shelf (the image editor's BASE_INK_COLORS). Recents first,
 *  these fill to twelve. */
export const BASE_INK_COLORS: readonly string[] = [
  "#000000", "#ffffff", "#7f7f7f", "#e5484d", "#f76b15", "#ffd400",
  "#30a46c", "#12a594", "#0090ff", "#6e56cf", "#d6409f", "#8e4e1d",
];
const PRESET_ROW = 12;

/** Recent colours (newest first) then the base shelf, deduped, twelve. */
export function inkPresets(recent: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of [...recent.slice(0, INK_COLORS_MAX), ...BASE_INK_COLORS]) {
    const c = normalizeHexColor(raw, "");
    if (c !== "" && !out.includes(c)) out.push(c);
    if (out.length === PRESET_ROW) break;
  }
  return out;
}

/** `hex` first in the recents (deduped, at most six), or null when already first. */
export function withRecent(recent: readonly string[], hex: string): string[] | null {
  const c = normalizeHexColor(hex, "");
  if (c === "" || recent[0] === c) return null;
  return [c, ...recent.filter((x) => x !== c)].slice(0, INK_COLORS_MAX);
}

/** Save `hex` as the newest recent colour (no write when it already is). */
export function pushRecentColor(hex: string): void {
  const next = withRecent(settingsStore.get().inkColors, hex);
  if (!next) return;
  void updateSettings({ inkColors: next }).catch((e: unknown) => {
    toast.error("Couldn't save your recent colors.", { detail: describeError(e), op: "Settings", title: "Save" });
  });
}

export interface ColorButtonOptions {
  /** Accessible name of the colour and the picker's title, e.g. "Text color".
   *  Read every time the button paints or opens (never cached), so a caller
   *  may pass a getter for a label that follows its state. */
  label: string;
  /** The colour shown; null = none (a text box's fill / border "None"). */
  read(): string | null;
  /** What "Reset to default" restores, and what the picker opens on for none. */
  defaultValue: string;
  /** The picker's preset row, read when it opens. */
  presets?: () => readonly string[];
  /** The picker's contract (src/ui/color-picker.ts): every frame, repaint only. */
  onPreview(hex: string): void;
  /** Once per finished gesture and once on close (Escape: the value it opened
   *  on). As the picker: a pick passes the colour alone, the closing call adds
   *  `closing` ("cancel" for Escape, "done" for every other close). */
  onCommit(hex: string, closing?: "done" | "cancel"): void;
  /** Escape, right before its closing commit (a row at "None" goes back to it). */
  onCancel?(): void;
  /** Right before the picker shows (a panel holds its rebuilds from here). */
  onOpen?(): void;
  /** After the picker is gone, on every close path. */
  onClose?(): void;
  /** The editor's body-parked overlay registry (closes the picker on dispose). */
  registerOverlay?(close: () => void): () => void;
  /** Push the final pick to the recent colours when the picker closes on a
   *  colour other than the one it opened on. */
  recent?: boolean;
  /** Inside a dialog: when the picker closes with focus lost to <body>, put
   *  it back on this button, or the dialog's Tab trap hears nothing. In the
   *  editors a button clicked with the pointer is blurred instead (Space
   *  pans the canvas); one opened from the keyboard always gets focus back,
   *  as it had focus before. */
  returnFocus?: boolean;
  /** The toast's `op` when the picker chunk fails to load. */
  op: string;
}

export interface ColorButton {
  readonly el: HTMLButtonElement;
  /** Repaint from read(); a no-op while the picker is open (the picker's own
   *  value is what the face shows then). */
  refresh(): void;
  /** Grey out with a reason in the tooltip; closes an open picker. */
  setDisabled(disabled: boolean, reason?: string): void;
  isOpen(): boolean;
  /** Close the open picker (commits, as the picker's Done). */
  close(): void;
  /** Close the open picker putting back the colour of the last FINISHED pick
   *  (the value it opened on when there was none): a preview that was never
   *  committed is not kept. For the image editor's window-close drop. */
  dropPreview(): void;
  /** close() and drop the listener; safe to call twice. */
  dispose(): void;
}

export function mountColorButton(o: ColorButtonOptions): ColorButton {
  const el = document.createElement("button");
  el.type = "button";
  el.className = "btn btn--sm colorbtn";
  el.title = COLOR_BUTTON_TITLE;
  el.setAttribute("aria-haspopup", "dialog");
  el.setAttribute("aria-expanded", "false");
  const face = document.createElement("span");
  face.className = "colorbtn__face";
  face.setAttribute("aria-hidden", "true");
  const caption = document.createElement("span");
  caption.className = "colorbtn__hex mono";
  el.appendChild(face);
  el.appendChild(caption);

  let handle: ColorPickerHandle | null = null;
  let unregister: (() => void) | null = null;
  let loading = false;
  let disposed = false;
  /** the value this open began on, the last finished pick, the last value given */
  let opened = "#000000";
  let committed = "#000000";
  let last = "#000000";
  /** true only inside dropPreview(): the closing commit keeps `committed` */
  let dropping = false;
  /** this open came from Enter / Space on the button (a click with detail 0) */
  let viaKeys = false;

  const fallback = (): string => normalizeHexColor(o.defaultValue, "#000000");
  /** what read() says, validated: the face never receives an unchecked string */
  const shown = (): string | null => {
    const v = o.read();
    return v === null ? null : normalizeHexColor(v, fallback());
  };

  function paint(v: string | null): void {
    face.className = v === null ? "colorbtn__face colorbtn__face--none" : "colorbtn__face";
    face.style.background = v ?? "";
    caption.textContent = v ?? COLOR_NONE_LABEL;
    el.setAttribute("aria-label", `${o.label}, ${v ?? COLOR_NONE_LABEL}`);
  }

  function open(openColorPicker: typeof import("./color-picker").openColorPicker): void {
    opened = shown() ?? fallback();
    committed = last = opened;
    o.onOpen?.();
    let h: ColorPickerHandle;
    try {
      h = openColorPicker({
        anchor: el,
        value: opened,
        defaultValue: o.defaultValue,
        label: o.label,
        presets: o.presets?.(),
        onPreview: (hex) => {
          paint(normalizeHexColor(hex, opened));
          o.onPreview(hex);
        },
        onCommit: (hex, closing) => {
          last = dropping ? committed : normalizeHexColor(hex, opened);
          committed = last;
          paint(last);
          // a pick keeps its one argument (callers and tests count on it)
          if (closing === undefined) o.onCommit(last);
          else o.onCommit(last, closing);
        },
        onCancel: () => o.onCancel?.(),
        onClose: () => {
          handle = null;
          el.setAttribute("aria-expanded", "false");
          unregister?.();
          unregister = null;
          // once per open, not per gesture
          if (o.recent && last !== opened) pushRecentColor(last);
          o.onClose?.();
          paint(shown());
          if ((o.returnFocus || viaKeys) && el.isConnected !== false) {
            const active = document.activeElement;
            // `!active`: the test fakes' documents have no activeElement at all
            if (!active || active === document.body) el.focus({ preventScroll: true });
          }
        },
      });
    } catch (err) {
      // a hold taken in onOpen is never stranded
      o.onClose?.();
      throw err;
    }
    handle = h;
    el.setAttribute("aria-expanded", "true");
    unregister = o.registerOverlay?.(() => h.close()) ?? null;
  }

  const onClick = (e: Event): void => {
    // in an editor a focused button would take the next Space (hold to pan)
    if (!o.returnFocus && (e as MouseEvent).detail > 0) el.blur();
    if (handle) {
      handle.close();
      return;
    }
    if (loading || disposed || el.disabled) return;
    viaKeys = (e as MouseEvent).detail === 0;
    loading = true;
    import("./color-picker")
      .then(({ openColorPicker }) => {
        loading = false;
        // strict false: a fake element without isConnected still opens
        if (disposed || handle || el.disabled || el.isConnected === false) return;
        open(openColorPicker);
      })
      .catch((err: unknown) => {
        loading = false;
        toast.error("Couldn't open the color picker.", { detail: describeError(err), op: o.op });
      });
  };
  el.addEventListener("click", onClick);
  paint(shown());

  const close = (): void => {
    handle?.close();
  };

  return {
    el,
    refresh() {
      if (handle) return;
      paint(shown());
    },
    setDisabled(off, reason) {
      el.disabled = off;
      el.title = off && reason ? reason : COLOR_BUTTON_TITLE;
      if (off) close();
    },
    isOpen: () => handle !== null,
    close,
    dropPreview() {
      dropping = true;
      try {
        handle?.close();
      } finally {
        dropping = false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      close();
      el.removeEventListener("click", onClick);
    },
  };
}
