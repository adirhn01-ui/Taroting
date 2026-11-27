// The video editor's two side-panel shortcuts (0.9.6): the media bin on F4 and
// the inspector on Shift+F4, the chords the image and PDF editors already use
// for their panels. They may share those chords only because no screen has
// two of them; and an upgrade must never hand F4 to the new action when the
// user had already put F4 on something in the video editor.

import { describe, expect, it } from "vitest";
import { sanitizeShortcuts } from "./session";
import { findConflicts } from "./shortcuts";
import { ACTION_MODES, DEFAULT_SHORTCUTS } from "./types";

/** A shortcut map as 0.9.5 stored it: every action except the 0.9.6 ones. */
function shortcuts095(overrides: Record<string, string> = {}): Record<string, unknown> {
  const map: Record<string, unknown> = { ...DEFAULT_SHORTCUTS };
  for (const a of ["closeGaps", "editorMedia", "editorProperties", "pdfCutOut"]) delete map[a];
  return { ...map, ...overrides };
}

describe("the video editor's panel shortcuts", () => {
  it("default to F4 and Shift+F4, in the video editor only", () => {
    expect(DEFAULT_SHORTCUTS.editorMedia).toBe("F4");
    expect(DEFAULT_SHORTCUTS.editorProperties).toBe("Shift+F4");
    expect(ACTION_MODES.editorMedia).toEqual(["editor"]);
    expect(ACTION_MODES.editorProperties).toEqual(["editor"]);
  });

  it("clash with nothing on any screen by default", () => {
    expect(findConflicts(DEFAULT_SHORTCUTS)).toEqual([]);
  });

  it("would clash if they shared a screen with the image editor's panel chords", () => {
    // The guard above is only worth something if a shared mode is seen: the
    // same chords on the image editor's actions are no clash only because the
    // modes differ.
    const both = { ...DEFAULT_SHORTCUTS, toggleLoop: "F4" };
    expect(findConflicts(both)).toEqual([{ chord: "F4", mode: "editor", actions: ["toggleLoop", "editorMedia"] }]);
  });

  it("are filled in for a settings file written before they existed", () => {
    const out = sanitizeShortcuts(shortcuts095());
    expect(out.editorMedia).toBe("F4");
    expect(out.editorProperties).toBe("Shift+F4");
  });

  it("leave F4 alone when the user already put it on a video editor action", () => {
    const out = sanitizeShortcuts(shortcuts095({ toggleLoop: "F4" }));
    expect(out.editorMedia).toBe("");
    expect(out.toggleLoop).toBe("F4");
    // the other one is still free, so it gets its default
    expect(out.editorProperties).toBe("Shift+F4");
  });

  it("are not held back by a chord the user chose on another screen", () => {
    const out = sanitizeShortcuts(shortcuts095({ imageLayers: "F6", pdfPages: "F4" }));
    expect(out.editorMedia).toBe("F4");
    expect(out.imageLayers).toBe("F6");
  });

  it("keep the user's own binding for them", () => {
    const out = sanitizeShortcuts({ ...shortcuts095(), editorMedia: "Ctrl+B", editorProperties: "" });
    expect(out.editorMedia).toBe("Ctrl+B");
    expect(out.editorProperties).toBe("");
  });
});
