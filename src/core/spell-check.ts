// The one place a text box decides whether the WebView's own spell checker
// underlines what is typed in it (Settings, "Check spelling"). Every box the
// user types content into calls applySpellCheck when it is built; names,
// searches and numbers set spellcheck = false themselves and never come here.
//
// Read once, at build time: Settings is a screen of its own, so no text box
// is open while the switch flips, and every box built afterwards reads the
// new value. No listener, nothing at rest.
//
// The markers are paint-only decorations of the focused editable element.
// Nothing that exports or rasterises text reads the editing DOM, so they can
// never reach a file or a picture.

import { settingsStore } from "./session";

/** Whether typed content is spell-checked. A store without the field (never
 *  the case after sanitizeSettings) reads as the default, on. */
export function spellCheckOn(): boolean {
  return settingsStore.get().spellCheck !== false;
}

/** Spell check on or off for one element the user types content into. An
 *  element inside it without its own `spellcheck` inherits the value, which
 *  is how a whole Fill forms layer follows it. */
export function applySpellCheck(el: HTMLElement): void {
  el.spellcheck = spellCheckOn();
}
