import { afterEach, describe, expect, it } from "vitest";
import { sanitizeSettings, settingsStore } from "./session";
import { applySpellCheck, spellCheckOn } from "./spell-check";
import { DEFAULT_SETTINGS } from "./types";
import type { Settings } from "./types";

// "Check spelling" (Settings): ON by default, only a real `false` turns it
// off, and every content text box reads it once, when it is built.

const before = settingsStore.get();
afterEach(() => settingsStore.set(before));

describe("the spellCheck setting", () => {
  it("is on by default and on for a settings file without the key", () => {
    expect(DEFAULT_SETTINGS.spellCheck).toBe(true);
    expect(sanitizeSettings({}).spellCheck).toBe(true);
  });

  it("is off only for a real false", () => {
    expect(sanitizeSettings({ spellCheck: false }).spellCheck).toBe(false);
    expect(sanitizeSettings({ spellCheck: true }).spellCheck).toBe(true);
    // A hand-edited or corrupt value is the default, never "off".
    for (const junk of ["false", 0, null, {}, [], "off"]) {
      expect(sanitizeSettings({ spellCheck: junk }).spellCheck).toBe(true);
    }
  });

  it("keeps the rest of a valid settings object unchanged beside it", () => {
    const valid: Settings = { ...DEFAULT_SETTINGS, spellCheck: false, snapCenterGuides: false };
    expect(sanitizeSettings(valid)).toEqual(valid);
  });
});

describe("applySpellCheck", () => {
  it("follows the store at the moment a box is built", () => {
    // The starting value is the opposite of what each call must write, so a
    // call that wrote nothing (or a constant) fails one of the two halves.
    const box = { spellcheck: false } as HTMLElement;
    settingsStore.set({ ...DEFAULT_SETTINGS });
    applySpellCheck(box);
    expect(box.spellcheck).toBe(true);
    expect(spellCheckOn()).toBe(true);

    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: false });
    applySpellCheck(box);
    expect(box.spellcheck).toBe(false);
    expect(spellCheckOn()).toBe(false);

    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: true });
    applySpellCheck(box);
    expect(box.spellcheck).toBe(true);
  });

  it("reads a store without the field as on", () => {
    const { spellCheck: _drop, ...rest } = DEFAULT_SETTINGS;
    settingsStore.set(rest as Settings);
    const box = { spellcheck: false } as HTMLElement;
    applySpellCheck(box);
    expect(box.spellcheck).toBe(true);
  });

  it("does not touch the element again after it is built", () => {
    // Read once: a later flip of the setting leaves an open box as it was
    // (Settings is its own screen, so no box is open while it flips).
    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: false });
    const box = { spellcheck: true } as HTMLElement;
    applySpellCheck(box);
    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: true });
    expect(box.spellcheck).toBe(false);
  });
});
