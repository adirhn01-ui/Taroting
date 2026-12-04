import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, normalizeSettingsRead, type SettingsRead } from "./ipc";
import { createProject } from "./project";
import {
  CARD_RESCUE_RATIO,
  contrastRatioHex,
  CUSTOM_THEME_VARS,
  deriveCustomTheme,
  initSettings,
  NAV_RESCUE_RATIO,
  needsAppearanceRescue,
  needsChromeRescue,
  needsNavRescue,
  normalizeHexColor,
  currentSession,
  leaveBlockedReason,
  ProjectSession,
  SAFE_APPEARANCE,
  SAFE_THEME_VARS,
  sanitizeSettings,
  sanitizeShortcuts,
  settingsLoadFailure,
  settingsStore,
  settingsWritesSettled,
  updateSettings,
} from "./session";
import { confirmLeaveCurrentSession, flushOrAsk } from "./app-close";
import { createOpenRouter } from "./open-route";
import { findConflicts, normalizeChord } from "./shortcuts";
import { Store } from "./store";
import {
  ACTION_MODES,
  DEFAULT_CUSTOM_THEME,
  DEFAULT_SETTINGS,
  DEFAULT_SHORTCUTS,
  TIMELINE_HEIGHT_MAX,
  TIMELINE_HEIGHT_MIN,
} from "./types";
import type { ActionId, CustomTheme, ProjectFile, Settings } from "./types";

/** Settings are persisted opaquely by the Rust side (serde_json::Value), so the
 *  frontend is the ONLY sanitizer between a hand-edited or corrupted
 *  settings.json and app mount. Each hostile value below was verified to break
 *  something real under the old defaults-spread. */
describe("sanitizeSettings", () => {
  /** One hostile value per field, plus a shortcuts map with a non-string
   *  binding, a null binding and an unknown extra action. */
  const hostile: unknown = {
    schema: "one",
    theme: { dark: true }, // cosmetic breakage
    autosaveSeconds: "soon", // Math.max(1, NaN) → setInterval(fn, NaN) = 4 ms
    defaultExportDir: 42, // escapeHtml's s.replace throws
    lastExportDir: [], // ditto
    hardwareAccel: "false", // truthy string reads as ON
    cacheLimitMB: null,
    proxyMedia: "true",
    snapCenterGuides: 0,
    openWith: 7, // junk new key and no legacy `true` → the viewer
    monitorVolume: "loud",
    timelineHeight: { px: 400 }, // a CSS length built from this is "[object Object]px"
    customTheme: { background: 0xff0000, accent: "javascript:alert(1)", text: ["#fff"] },
    inkColors: "#e5484d", // a string where a list belongs: iterating it yields characters
    shortcuts: {
      playPause: "Ctrl+Space", // legitimate rebind: must survive
      split: 7, // normalizeChord: stored.split is not a function
      undo: null,
      notAnAction: "Ctrl+Q", // extra key the old spread merged straight in
    },
  };

  it("never throws and returns every field at its declared type", () => {
    const s = sanitizeSettings(hostile);
    expect(s.schema).toBe(1);
    expect(["dark", "light", "system"]).toContain(s.theme);
    expect(typeof s.autosaveSeconds).toBe("number");
    expect(s.defaultExportDir).toBeNull();
    expect(s.lastExportDir).toBeNull();
    expect(typeof s.hardwareAccel).toBe("boolean");
    expect(typeof s.cacheLimitMB).toBe("number");
    expect(typeof s.proxyMedia).toBe("boolean");
    expect(typeof s.snapCenterGuides).toBe("boolean");
    expect(s.openWith).toBe("viewer");
    expect(typeof s.monitorVolume).toBe("number");
    expect(Number.isInteger(s.timelineHeight)).toBe(true);
    expect(s.customTheme).toEqual(DEFAULT_CUSTOM_THEME);
    expect(s.inkColors).toEqual([]);
  });

  it("keeps autosaveSeconds finite and >= 1 (setInterval must not hit 4 ms)", () => {
    for (const raw of ["soon", NaN, Infinity, -Infinity, null, undefined, 0, -5, 0.001, {}]) {
      const s = sanitizeSettings({ autosaveSeconds: raw });
      expect(Number.isFinite(s.autosaveSeconds)).toBe(true);
      expect(s.autosaveSeconds).toBeGreaterThanOrEqual(1);
    }
    expect(sanitizeSettings({ autosaveSeconds: "soon" }).autosaveSeconds).toBe(
      DEFAULT_SETTINGS.autosaveSeconds,
    );
    // a stringified number is a plausible hand-edit and is accepted
    expect(sanitizeSettings({ autosaveSeconds: "10" }).autosaveSeconds).toBe(10);
  });

  it("keeps each Cut out shape and turns anything else into the rectangle", () => {
    for (const k of ["ellipse", "lasso", "polygon"] as const) {
      expect(sanitizeSettings({ cutShape: k }).cutShape, k).toBe(k);
    }
    for (const raw of ["rect", undefined, 5, "Lasso", "star"]) {
      expect(sanitizeSettings({ cutShape: raw }).cutShape, String(raw)).toBe("rect");
    }
    expect(sanitizeSettings({}).cutShape).toBe("rect");
    expect(DEFAULT_SETTINGS.cutShape).toBe("rect");
  });

  it("keeps at most six distinct, validated ink colours, newest first", () => {
    const s = sanitizeSettings({
      inkColors: [
        "#E5484D",
        "#abc",
        "#e5484d", // the first one again, in another case
        "red", // a colour name is not a colour here
        7,
        null,
        "#aabbcc", // "#abc" again, spelled out
        "javascript:alert(1)",
        " 123456 ",
        "#000000",
        "#ffffff",
        "#0f0f0f",
        "#ffd400", // the seventh distinct colour: over the cap
      ],
    });
    expect(s.inkColors).toEqual(["#e5484d", "#aabbcc", "#123456", "#000000", "#ffffff", "#0f0f0f"]);
    for (const raw of [undefined, null, "#e5484d", { 0: "#e5484d" }, 42]) {
      expect(sanitizeSettings({ inkColors: raw }).inkColors, String(raw)).toEqual([]);
    }
    // Always a fresh array: a caller pushing a recent colour cannot reach the
    // defaults through it.
    expect(sanitizeSettings({}).inkColors).not.toBe(DEFAULT_SETTINGS.inkColors);
  });

  it("keeps at most three valid saved PDF signatures, dropping a damaged one whole", () => {
    const pt = "AAAAAAAAAAAAAAAA"; // one 12-byte point, base64 without padding
    const s = sanitizeSettings({
      pdfSignatures: [
        { strokes: [pt, pt + pt], aspect: 3 },
        { strokes: [pt, "not base64!"], aspect: 2 }, // one bad stroke drops the signature
        { strokes: [pt], aspect: 1000 }, // aspect clamped, not dropped
        { strokes: [], aspect: 1 }, // no strokes
        { strokes: [pt + "A"], aspect: 1 }, // not a whole number of points
        { strokes: [pt], aspect: Number.NaN },
        "#e5484d",
        null,
        { strokes: [pt], aspect: 0.01 },
        { strokes: [pt], aspect: 1 }, // the fourth valid one: over the cap
      ],
    });
    expect(s.pdfSignatures).toEqual([
      { strokes: [pt, pt + pt], aspect: 3 },
      { strokes: [pt], aspect: 20 },
      { strokes: [pt], aspect: 0.1 },
    ]);
    for (const raw of [undefined, null, "x", { 0: { strokes: [pt], aspect: 1 } }, 42]) {
      expect(sanitizeSettings({ pdfSignatures: raw }).pdfSignatures, String(raw)).toEqual([]);
    }
    expect(sanitizeSettings({}).pdfSignatures).not.toBe(DEFAULT_SETTINGS.pdfSignatures);
  });

  it("drops non-string and unknown shortcut entries, keeping valid rebinds", () => {
    const s = sanitizeSettings(hostile);
    expect(s.shortcuts.playPause).toBe("Ctrl+Space");
    expect(s.shortcuts.split).toBe(DEFAULT_SHORTCUTS.split);
    expect(s.shortcuts.undo).toBe(DEFAULT_SHORTCUTS.undo);
    expect(Object.keys(s.shortcuts).sort()).toEqual(Object.keys(DEFAULT_SHORTCUTS).sort());
    expect(Object.keys(s.shortcuts)).not.toContain("notAnAction");
    // the actual crash site: every surviving binding must be chord-normalizable
    for (const chord of Object.values(s.shortcuts)) {
      expect(typeof chord).toBe("string");
      expect(() => normalizeChord(chord)).not.toThrow();
    }
  });

  it("drops a removed action's stored binding (pdfEditText, from an unreleased 0.9.3 build) without it holding its chord", () => {
    const s = sanitizeSettings({ shortcuts: { pdfEditText: "Ctrl+Alt+E" } });
    expect(Object.keys(s.shortcuts)).not.toContain("pdfEditText");
    expect(Object.values(s.shortcuts)).not.toContain("Ctrl+Alt+E");
  });

  it("never mutates the shared DEFAULT_SHORTCUTS object", () => {
    sanitizeSettings({ shortcuts: { split: "Ctrl+Alt+P" } });
    expect(DEFAULT_SHORTCUTS.split).toBe("S");
  });

  it("falls back wholesale for a non-object payload", () => {
    for (const raw of [null, undefined, 0, "", "settings", [], true]) {
      const s = sanitizeSettings(raw);
      expect(s).toEqual(DEFAULT_SETTINGS);
      expect(s.shortcuts).not.toBe(DEFAULT_SHORTCUTS); // fresh copy
    }
  });

  it("clamps numbers into their valid ranges", () => {
    expect(sanitizeSettings({ monitorVolume: 5 }).monitorVolume).toBe(1);
    expect(sanitizeSettings({ monitorVolume: -2 }).monitorVolume).toBe(0);
    expect(sanitizeSettings({ monitorVolume: 0.35 }).monitorVolume).toBe(0.35);
    expect(sanitizeSettings({ monitorVolume: "loud" }).monitorVolume).toBe(
      DEFAULT_SETTINGS.monitorVolume,
    );
    expect(sanitizeSettings({ cacheLimitMB: -1 }).cacheLimitMB).toBe(1);
    expect(sanitizeSettings({ cacheLimitMB: 5120 }).cacheLimitMB).toBe(5120);
  });

  /**
   * `timelineHeight` is written by dragging the timeline's top divider, and the
   * bounds here are that handle's own — so a value the handle could never have
   * produced is one the UI cannot undo. Below the floor there is no lane left
   * to drop a clip on; above the ceiling there is no preview left to watch it
   * in, and the divider that would fix either is off-screen.
   *
   * Every expected value below is distinct from every other and from the
   * default, so no single wrong behaviour (ignore the input, floor instead of
   * round, clamp to the wrong end, always fall back) can satisfy the table.
   */
  it("clamps timelineHeight to whole pixels inside the divider's own bounds", () => {
    const table: [unknown, number][] = [
      // Not a number at all: the shipped height, which is always usable.
      ["tall", DEFAULT_SETTINGS.timelineHeight],
      [NaN, DEFAULT_SETTINGS.timelineHeight],
      [Infinity, DEFAULT_SETTINGS.timelineHeight],
      [-Infinity, DEFAULT_SETTINGS.timelineHeight],
      [null, DEFAULT_SETTINGS.timelineHeight],
      [undefined, DEFAULT_SETTINGS.timelineHeight],
      [{}, DEFAULT_SETTINGS.timelineHeight],
      [[420], DEFAULT_SETTINGS.timelineHeight],
      // A number, but not one the divider could have written.
      [1e9, TIMELINE_HEIGHT_MAX],
      [-5, TIMELINE_HEIGHT_MIN],
      [0, TIMELINE_HEIGHT_MIN],
      [TIMELINE_HEIGHT_MIN - 0.4, TIMELINE_HEIGHT_MIN],
      // Fractional: rounded, not truncated — a half-pixel lane canvas is the
      // one thing a stored layout size must never produce.
      [300.7, 301],
      [412.2, 412],
      // Legal values, passed through: a real drag result, and a stringified one
      // (a plausible hand-edit, accepted exactly as the neighbouring numbers
      // accept it).
      [412, 412],
      ["351", 351],
      [TIMELINE_HEIGHT_MIN, TIMELINE_HEIGHT_MIN],
      [TIMELINE_HEIGHT_MAX, TIMELINE_HEIGHT_MAX],
    ];
    for (const [raw, expected] of table) {
      expect(sanitizeSettings({ timelineHeight: raw }).timelineHeight, String(raw)).toBe(expected);
    }
    // The upgrade path: every settings.json written before this field existed.
    expect(sanitizeSettings({}).timelineHeight).toBe(DEFAULT_SETTINGS.timelineHeight);
  });

  it("passes a fully valid settings object through unchanged", () => {
    const valid = {
      ...DEFAULT_SETTINGS,
      theme: "light" as const,
      autosaveSeconds: 10,
      defaultExportDir: "D:\\Exports",
      lastExportDir: "D:\\Exports\\2026",
      hardwareAccel: false,
      cacheLimitMB: 5120,
      proxyMedia: false,
      snapCenterGuides: false,
      openWith: "editor", // not the default — a round-trip that dropped it would fail
      monitorVolume: 0.5,
      // Deliberately NOT the default: a sanitizer that ignored the stored value
      // and always wrote DEFAULT_SETTINGS.timelineHeight would pass this test
      // otherwise, which is exactly the pass-by-construction shape.
      timelineHeight: 412,
      customTheme: { background: "#101820", accent: "#ff8800", text: "#e8e8ff" },
      shortcuts: { ...DEFAULT_SHORTCUTS, split: "Ctrl+Alt+S" } as Record<ActionId, string>,
    };
    expect(sanitizeSettings(valid)).toEqual(valid);
  });
});

/* ---------------- openWith: the 0.8 → 0.9 migration ----------------
 *
 * 0.8 stored a boolean `tempOpenWith` ("Quick view from File Explorer"). 0.9
 * replaces it with `openWith`, and the old key is read once as a hint: true
 * meant "open as a temporary project", which is the editor; anything else —
 * off, absent, garbage — lands in the viewer, the new default. A valid new key
 * always wins, and the old key is never written back. */
describe("sanitizeSettings openWith migration", () => {
  it("defaults a fresh install to the viewer", () => {
    expect(DEFAULT_SETTINGS.openWith).toBe("viewer");
  });

  it.each([
    ["legacy on", { tempOpenWith: true }, "editor"],
    ["legacy off", { tempOpenWith: false }, "viewer"],
    ["nothing stored", {}, "viewer"],
    // Both keys present and DISAGREEING, in both directions, so a sanitizer that
    // preferred the legacy key over the new one fails one of these two rows.
    ["new key wins over legacy off", { openWith: "editor", tempOpenWith: false }, "editor"],
    ["new key wins over legacy on", { openWith: "viewer", tempOpenWith: true }, "viewer"],
    // Strict `=== true`: a hand-edited string is not the boolean 0.8 wrote.
    ["legacy string is not true", { tempOpenWith: "true" }, "viewer"],
    ["legacy 1 is not true", { tempOpenWith: 1 }, "viewer"],
  ])("%s", (_name, raw, expected) => {
    expect(sanitizeSettings(raw).openWith).toBe(expected);
  });

  // Every junk value is run TWICE — once beside a legacy `true`, once alone.
  // Only then is "falls back via the legacy rule" proven: a sanitizer that
  // mapped junk straight to a hardcoded "viewer" would pass the lone half and
  // fail the other, and one that mapped it to "editor" would fail the lone half.
  const junk: unknown[] = ["Viewer", "EDITOR", 1, null, ["editor"], "quick", { editor: true }, ""];
  it.each(junk.map((v) => [JSON.stringify(v), v]))(
    "junk openWith %s falls back to the legacy rule",
    (_name, value) => {
      expect(sanitizeSettings({ openWith: value, tempOpenWith: true }).openWith).toBe("editor");
      expect(sanitizeSettings({ openWith: value }).openWith).toBe("viewer");
    },
  );

  it("reads the legacy key but never writes it back", () => {
    const s = sanitizeSettings({ tempOpenWith: true });
    expect(s.openWith).toBe("editor");
    expect("tempOpenWith" in s).toBe(false);
    expect(Object.keys(s).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
  });
});

/* ---------------- custom theme colours ---------------- */

const HEX6 = /^#[0-9a-f]{6}$/;
const RGBA = /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, 0\.\d+\)$/;
const FALLBACK = "#6c7cff";

function channels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The largest per-channel difference between two colours. Contrast ratio is
 *  blind to hue, so it is the wrong tool for "are these two fills telling the
 *  user different things". */
function channelDistance(a: string, b: string): number {
  const x = channels(a);
  const y = channels(b);
  return Math.max(...[0, 1, 2].map((i) => Math.abs(x[i]! - y[i]!)));
}

/** Derivation constants are measured against the shipped palette, so "close to
 *  what shipped" is the real assertion — an exact match would only pin this
 *  test to its own rounding. */
function expectNear(actual: string, expected: string, tol = 4): void {
  const a = channels(actual);
  const e = channels(expected);
  for (let i = 0; i < 3; i++) {
    expect(Math.abs(a[i]! - e[i]!)).toBeLessThanOrEqual(tol);
  }
}

/** A regular lattice of the RGB cube — 216 colours at the default step, enough
 *  to cover every hue, both extremes and the mid-luminance band where the
 *  contrast rules bite. */
function rgbCube(step = 51): string[] {
  const out: string[] = [];
  for (let r = 0; r <= 255; r += step) {
    for (let g = 0; g <= 255; g += step) {
      for (let b = 0; b <= 255; b += step) {
        out.push(`#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`);
      }
    }
  }
  return out;
}

/** A custom theme colour is written straight into a CSS custom property and an
 *  inline `background:`, and settings.json is opaque to the backend — so it can
 *  arrive as literally anything. v0.7.2's `parse_color` hole was exactly this
 *  shape: match on a length, then slice by index. The rule here is that the
 *  WHOLE string is proven before any character is read positionally. */
describe("normalizeHexColor", () => {
  it("rejects every non-string payload", () => {
    for (const raw of [null, undefined, 0, 0xff0000, NaN, true, [], {}, ["#ff0000"], () => "#f00"]) {
      expect(normalizeHexColor(raw, FALLBACK)).toBe(FALLBACK);
    }
  });

  it("rejects wrong-length and malformed hex", () => {
    for (const raw of ["", "#", "#f", "#ff", "#ffff", "#fffff", "#fffffff", "ff", "#12345"]) {
      expect(normalizeHexColor(raw, FALLBACK)).toBe(FALLBACK);
    }
  });

  it("rejects non-hex characters, including a multi-byte char mid-string", () => {
    // "#aaaaaÀa" is the crafted shape that panicked parse_color: 8 chars but 9
    // bytes, so a byte-indexed slice landed mid-character. Here it must simply
    // fail the whole-string check.
    for (const raw of ["#aaaaaÀa", "#aaaaÀ", "#gggggg", "#12345z", "#ff 000", "#ff-000", "#ффffff"]) {
      expect(normalizeHexColor(raw, FALLBACK)).toBe(FALLBACK);
    }
  });

  it("rejects URLs, CSS injection and colour names", () => {
    for (const raw of [
      "javascript:alert(1)",
      "url(x)",
      "#ff0000; --bg-app: #ff0000",
      "red",
      "var(--accent)",
      "rgb(1,2,3)",
      "#ff0000)",
    ]) {
      expect(normalizeHexColor(raw, FALLBACK)).toBe(FALLBACK);
    }
  });

  it("rejects an absurdly long string", () => {
    expect(normalizeHexColor("#".repeat(1_000_000), FALLBACK)).toBe(FALLBACK);
    expect(normalizeHexColor(`#ff0000${" ".repeat(500_000)}`, FALLBACK)).toBe(FALLBACK);
    expect(normalizeHexColor("a".repeat(200_000), FALLBACK)).toBe(FALLBACK);
  });

  it("accepts #rgb, #rrggbb and bare hex, normalising to lowercase #rrggbb", () => {
    expect(normalizeHexColor("#6c7cff", FALLBACK)).toBe("#6c7cff");
    expect(normalizeHexColor("#6C7CFF", FALLBACK)).toBe("#6c7cff");
    expect(normalizeHexColor("6c7cff", FALLBACK)).toBe("#6c7cff");
    expect(normalizeHexColor("#abc", FALLBACK)).toBe("#aabbcc");
    expect(normalizeHexColor("ABC", FALLBACK)).toBe("#aabbcc");
    expect(normalizeHexColor("  #abc  ", FALLBACK)).toBe("#aabbcc");
    expect(normalizeHexColor("#000", FALLBACK)).toBe("#000000");
  });

  it("only ever returns an exact #rrggbb literal", () => {
    const inputs: unknown[] = [
      null, 42, "red", "#abc", "#ABCDEF", "javascript:x", "#ff0000; x", "a".repeat(50), {},
    ];
    for (const raw of inputs) expect(normalizeHexColor(raw, FALLBACK)).toMatch(HEX6);
  });
});

describe("custom theme sanitation", () => {
  it("falls back per field and never aliases the shared default", () => {
    const s = sanitizeSettings({
      customTheme: { background: "javascript:alert(1)", accent: "#0F8", text: 42 },
    });
    expect(s.customTheme.background).toBe(DEFAULT_CUSTOM_THEME.background);
    expect(s.customTheme.accent).toBe("#00ff88");
    expect(s.customTheme.text).toBe(DEFAULT_CUSTOM_THEME.text);
    expect(s.customTheme).not.toBe(DEFAULT_CUSTOM_THEME);
    expect(sanitizeSettings({}).customTheme).not.toBe(DEFAULT_CUSTOM_THEME);
  });

  it("survives a customTheme that is not an object at all", () => {
    for (const raw of [null, undefined, 0, "", "custom", [], true, () => 0]) {
      const s = sanitizeSettings({ customTheme: raw });
      expect(s.customTheme).toEqual(DEFAULT_CUSTOM_THEME);
      expect(s.customTheme.background).toMatch(HEX6);
      expect(s.customTheme.accent).toMatch(HEX6);
      expect(s.customTheme.text).toMatch(HEX6);
    }
  });

  it("rejects a hostile value in every field, one field at a time", () => {
    const hostileValues: unknown[] = [
      null,
      undefined,
      42,
      true,
      [],
      {},
      "red",
      "#12345",
      "#aaaaaÀa",
      "javascript:alert(1)",
      "#ff0000; --bg-app: #000000",
      "url(x)",
      "var(--accent)",
      "x".repeat(200_000),
    ];
    for (const field of ["background", "accent", "text"] as const) {
      for (const bad of hostileValues) {
        const s = sanitizeSettings({ customTheme: { ...DEFAULT_CUSTOM_THEME, [field]: bad } });
        expect(s.customTheme[field]).toBe(DEFAULT_CUSTOM_THEME[field]);
        // The other two must survive untouched — a bad field is not a reason to
        // throw away the whole theme.
        for (const other of ["background", "accent", "text"] as const) {
          expect(s.customTheme[other]).toMatch(HEX6);
        }
      }
    }
  });

  it('accepts theme:"custom" and still rejects unknown themes', () => {
    expect(sanitizeSettings({ theme: "custom" }).theme).toBe("custom");
    for (const raw of ["Custom", "neon", 7, null, { custom: true }]) {
      expect(sanitizeSettings({ theme: raw }).theme).toBe(DEFAULT_SETTINGS.theme);
    }
  });
});

/** The pre-release v0.7.4 shape. A settings.json carrying it is already on disk
 *  in this tree, so `base` — an ENUM where a colour now lives — MUST NOT reach
 *  normalizeHexColor as a colour and MUST NOT produce a fallback that throws the
 *  user's dark/light choice away. */
describe("custom theme migration from base/primary/secondary", () => {
  it('maps base:"dark" to the stock dark background and text', () => {
    const c = sanitizeSettings({
      customTheme: { base: "dark", primary: "#ff8800", secondary: "#00c2a8" },
    }).customTheme;
    expect(c).toEqual({ background: "#111113", accent: "#ff8800", text: "#ececf1" });
  });

  it('maps base:"light" to the stock light background and text', () => {
    const c = sanitizeSettings({
      customTheme: { base: "light", primary: "#ff8800", secondary: "#00c2a8" },
    }).customTheme;
    expect(c).toEqual({ background: "#f6f6f8", accent: "#ff8800", text: "#1b1b20" });
  });

  it("keeps a legacy theme readable after migration", () => {
    for (const base of ["dark", "light"]) {
      const c = sanitizeSettings({
        customTheme: { base, primary: "#ff8800", secondary: "#00c2a8" },
      }).customTheme;
      const v = deriveCustomTheme(c).vars;
      expect(contrastRatioHex(v["--text-1"], v["--bg-panel"])).toBeGreaterThanOrEqual(4.5);
      expect(deriveCustomTheme(c).surface).toBe(base);
    }
  });

  it("does not read a legacy enum as a colour", () => {
    // "dark"/"light"/"neon" are not hex; the migration must supply the colour,
    // not normalizeHexColor's generic fallback path.
    const c = sanitizeSettings({ customTheme: { base: "light" } }).customTheme;
    expect(c.background).toBe("#f6f6f8");
    expect(c.background).not.toBe(DEFAULT_CUSTOM_THEME.background);
    // An unrecognised enum is dark, exactly as the old sanitizer treated it.
    expect(sanitizeSettings({ customTheme: { base: "neon" } }).customTheme).toEqual(
      DEFAULT_CUSTOM_THEME,
    );
  });

  it("prefers the new keys when a file carries both shapes", () => {
    const c = sanitizeSettings({
      customTheme: {
        base: "light",
        primary: "#ff8800",
        secondary: "#00c2a8",
        background: "#0a0a12",
        accent: "#22cc88",
        text: "#f0f0ff",
      },
    }).customTheme;
    expect(c).toEqual({ background: "#0a0a12", accent: "#22cc88", text: "#f0f0ff" });
  });

  it("falls back to the legacy value only when the new one is missing or invalid", () => {
    const c = sanitizeSettings({
      customTheme: { base: "light", primary: "#ff8800", accent: "not-a-colour" },
    }).customTheme;
    expect(c.accent).toBe("#ff8800");
    // …and a hostile legacy value falls all the way through to the default.
    const d = sanitizeSettings({
      customTheme: { primary: "javascript:alert(1)", accent: {} },
    }).customTheme;
    expect(d.accent).toBe(DEFAULT_CUSTOM_THEME.accent);
  });
});

/** The stock LIGHT palette expressed in the new three-colour model: --bg-app,
 *  --accent and --text-1 of `html[data-theme="light"]`. */
const LIGHT_STOCK: CustomTheme = {
  background: "#f6f6f8",
  accent: "#5563e8",
  text: "#1b1b20",
};

/** Named backgrounds worth calling out: the two shipped ones, both extremes, a
 *  strongly tinted dark and light, a saturated hue whose luminance puts it on
 *  the LIGHT side of the ink crossover, two mid-grays either side of it, and an
 *  olive that used to be the worst case for the old contrast search. */
const BACKGROUNDS = [
  "#111113",
  "#f6f6f8",
  "#000000",
  "#ffffff",
  "#241a3d",
  "#fff4e0",
  "#ff0000",
  "#606060",
  "#8a8a8a",
  "#666600",
];

/** What the "used verbatim" sweeps run over. A hand-picked list is exactly how
 *  a colour test passes by construction, so the named backgrounds are only a
 *  seed — the cube is what makes a role-confusion or a stray rewrite fail. */
const SWEEP_BACKGROUNDS = [...BACKGROUNDS, ...rgbCube(85)];

/** Every surface token a line of text or a filled control can land on. */
const SURFACE_VARS = [
  "--bg-app",
  "--bg-panel",
  "--bg-raised",
  "--bg-input",
  "--bg-hover",
  "--bg-active",
] as const;

describe("deriveCustomTheme", () => {
  const stock = { ...DEFAULT_CUSTOM_THEME };

  it("emits exactly the themable variables", () => {
    const { vars } = deriveCustomTheme(stock);
    expect(Object.keys(vars).sort()).toEqual([...CUSTOM_THEME_VARS].sort());
    expect(CUSTOM_THEME_VARS).toHaveLength(21);
    // The swatch hairline is deliberately NOT themable: it is the one thing
    // that keeps a colour chip findable when the pick melts into the card, so
    // it must survive every palette — custom, rescue and safe alike. Making it
    // derived would hand the user's picks the power to erase it.
    expect(CUSTOM_THEME_VARS).not.toContain("--swatch-ring");
  });

  it("only ever emits colour literals it built itself, even from hostile input", () => {
    const hostile = [
      "red",
      "javascript:alert(1)",
      "#ff0000; --bg-app: #ff0000",
      "",
      "#",
      "x".repeat(100_000),
      42 as unknown as string,
      null as unknown as string,
      undefined as unknown as string,
    ];
    for (const bad of hostile) {
      for (const theme of [
        { background: bad, accent: bad, text: bad },
        { background: bad, accent: stock.accent, text: stock.text },
        { background: "#ffffff", accent: bad, text: bad },
      ]) {
        const { vars } = deriveCustomTheme(theme);
        for (const name of CUSTOM_THEME_VARS) {
          const value = vars[name];
          expect(HEX6.test(value) || RGBA.test(value)).toBe(true);
        }
      }
    }
  });

  it("reproduces the shipped dark palette from the stock colours", () => {
    const { vars: v, surface } = deriveCustomTheme(stock);
    expect(surface).toBe("dark");
    // The three the user picked come back untouched, and the derived ramp
    // reproduces the built-in Dark theme it was measured from.
    expect(v["--bg-app"]).toBe("#111113");
    expect(v["--accent"]).toBe("#6c7cff");
    expect(v["--text-1"]).toBe("#ececf1");
    expect(v["--accent-dim"]).toBe("rgba(108, 124, 255, 0.15)");
    // The ONE token where a custom theme deliberately diverges from built-in
    // Dark: the ink on accent surfaces is the background, not white. That is
    // what makes the home brand mark a background-coloured "T" on accent.
    expect(v["--on-accent"]).toBe("#111113");
    expect(v["--bg-panel"]).toBe("#17171a");
    expectNear(v["--bg-raised"], "#1d1d21", 2);
    expectNear(v["--bg-input"], "#1a1a1e", 2);
    expectNear(v["--bg-hover"], "#242429", 2);
    expectNear(v["--bg-active"], "#2b2b31", 2);
    expectNear(v["--border"], "#26262c", 2);
    expectNear(v["--border-strong"], "#35353d", 2);
    expectNear(v["--ruler-tick"], "#4a4a55", 3);
    expectNear(v["--text-2"], "#a4a4af", 8);
    expectNear(v["--text-3"], "#6e6e79", 8);
    expectNear(v["--accent-strong"], "#8592ff");
    expectNear(v["--clip-video-bg"], "#2c3253");
    expectNear(v["--clip-video-border"], "#4a54a0");
  });

  it("reproduces the shipped light palette from the light stock colours", () => {
    const { vars: v, surface } = deriveCustomTheme(LIGHT_STOCK);
    expect(surface).toBe("light");
    expect(v["--bg-app"]).toBe("#f6f6f8");
    expect(v["--accent"]).toBe("#5563e8");
    expect(v["--text-1"]).toBe("#1b1b20");
    expect(v["--accent-dim"]).toBe("rgba(85, 99, 232, 0.12)");
    expect(v["--bg-panel"]).toBe("#ffffff");
    expect(v["--bg-raised"]).toBe("#ffffff");
    expectNear(v["--bg-input"], "#f2f2f5", 2);
    expectNear(v["--bg-hover"], "#efeff2", 2);
    expectNear(v["--bg-active"], "#e7e7ec", 2);
    expectNear(v["--border"], "#e4e4e9", 2);
    expectNear(v["--border-strong"], "#cfcfd8", 2);
    expectNear(v["--ruler-tick"], "#b9b9c4", 3);
    expectNear(v["--text-2"], "#5b5b66", 8);
    expectNear(v["--text-3"], "#8f8f9b", 10);
    expectNear(v["--clip-video-bg"], "#dfe3fa", 8);
    expectNear(v["--clip-video-border"], "#8b96e8", 8);
    // The shipped light hover also desaturates slightly; the derivation
    // deliberately preserves the user's saturation and only moves lightness,
    // so it lands in the same shade a little more vividly.
    expectNear(v["--accent-strong"], "#4351d6", 16);
  });

  /* ---------------- the picks are used verbatim ---------------- */

  it("uses all three picks verbatim, whatever their contrast", () => {
    // The headline guarantee, and the one the old contrast clamps broke: no
    // pick is ever rewritten. 48816 triples, sweeping the cube rather than a
    // hand-picked list, because a hand-picked list is how a colour test passes
    // by construction. accent and text are deliberately DIFFERENT colours on
    // every row, so a derivation that confused the two roles cannot survive.
    const cube = rgbCube();
    for (const background of SWEEP_BACKGROUNDS) {
      for (let i = 0; i < cube.length; i++) {
        const accent = cube[i]!;
        const text = cube[(i + 97) % cube.length]!;
        const { vars: v } = deriveCustomTheme({ background, accent, text });
        expect(v["--bg-app"], `background ${background}`).toBe(background);
        expect(v["--accent"], `accent ${accent} on ${background}`).toBe(accent);
        expect(v["--text-1"], `text ${text} on ${background}`).toBe(text);
        // The rule for the ink on accent surfaces, over the same sweep.
        expect(v["--on-accent"], `on-accent for ${background}`).toBe(background);
      }
    }
  });

  it("uses a pick verbatim even when it makes the app unreadable", () => {
    // Every one of these is a legal theme now. The assertion that MATTERS is
    // the last one: if anything still nudged a colour for readability, the
    // measured contrast would climb off 1:1 and this would fail.
    for (const c of ["#000000", "#ffffff", "#808080", "#6c7cff", "#123456", "#666600"]) {
      const { vars: v } = deriveCustomTheme({ background: c, accent: c, text: c });
      expect(v["--bg-app"], c).toBe(c);
      expect(v["--accent"], c).toBe(c);
      expect(v["--text-1"], c).toBe(c);
      expect(v["--on-accent"], c).toBe(c);
      expect(contrastRatioHex(v["--text-1"], v["--bg-panel"]), c).toBeLessThan(1.5);
      expect(contrastRatioHex(v["--accent"], v["--bg-panel"]), c).toBeLessThan(1.5);
    }
  });

  it("keeps hue, saturation and lightness of a pick that would once have moved", () => {
    // Near-black ink on a near-black app: the old derivation walked both of
    // these lighter until they cleared a floor. Now they arrive as chosen.
    const dark = deriveCustomTheme({ background: "#111113", accent: "#0d0d18", text: "#191922" });
    expect(dark.vars["--accent"]).toBe("#0d0d18");
    expect(dark.vars["--text-1"]).toBe("#191922");
    // …and the mirror image on a near-white app.
    const light = deriveCustomTheme({ background: "#f6f6f8", accent: "#f2f2ff", text: "#eeeef4" });
    expect(light.vars["--accent"]).toBe("#f2f2ff");
    expect(light.vars["--text-1"]).toBe("#eeeef4");
  });

  /* ---------------- --on-accent is the background ---------------- */

  it("draws the ink on accent surfaces in the background colour", () => {
    // The home brand mark is `background: var(--accent); color: var(--on-accent)`,
    // so this is literally "a background-coloured T in an accent-coloured tile".
    // Named separately from the sweep above because it is a product rule, not a
    // range check: it must hold for the stock colours too.
    expect(deriveCustomTheme(stock).vars["--on-accent"]).toBe(stock.background);
    expect(deriveCustomTheme(LIGHT_STOCK).vars["--on-accent"]).toBe(LIGHT_STOCK.background);
    // Changing the accent must not move it; changing the background must.
    expect(deriveCustomTheme({ ...stock, accent: "#ffff00" }).vars["--on-accent"]).toBe("#111113");
    expect(deriveCustomTheme({ ...stock, background: "#3a0f0f" }).vars["--on-accent"]).toBe(
      "#3a0f0f",
    );
    // It tracks the background even where that is plainly illegible on the
    // accent — no contrast test survives anywhere in this path.
    const same = deriveCustomTheme({ background: "#6c7cff", accent: "#6c7cff", text: "#000000" });
    expect(same.vars["--on-accent"]).toBe("#6c7cff");
    expect(contrastRatioHex(same.vars["--on-accent"], same.vars["--accent"])).toBe(1);
  });

  /* ---------------- what IS still derived ---------------- */

  it("derives the surface ramp from the background alone", () => {
    // The accent and the text must not leak into a single surface token.
    const a = deriveCustomTheme({ background: "#241a3d", accent: "#6c7cff", text: "#ececf1" }).vars;
    const b = deriveCustomTheme({ background: "#241a3d", accent: "#ff0000", text: "#00ff00" }).vars;
    for (const name of [...SURFACE_VARS, "--border", "--border-strong", "--ruler-tick"] as const) {
      expect(b[name], name).toBe(a[name]);
    }
  });

  it("derives the quieter text steps between the pick and the panel", () => {
    // --text-2 and --text-3 are the text colour walked toward the panel by two
    // fixed fractions, so in EVERY channel each step sits between the pick and
    // the panel, and --text-3 (the hint step) sits closer to the panel than
    // --text-2. The ±1 slack is mix()'s rounding, nothing else.
    //
    // Asserted in channel space rather than as a contrast ordering because
    // contrast is NOT monotonic along that walk: on an #ff0000 app the walk
    // raises red while lowering green and blue, and the quietest step measures
    // a HIGHER ratio (1.17:1) than the middle one (1.09:1). A ratio-ordering
    // assertion reads plausible and is simply false.
    for (const background of BACKGROUNDS) {
      for (const text of ["#ffffff", "#000000", "#8a8a8a", "#3a2f55", "#ffe08a"]) {
        const { vars: v } = deriveCustomTheme({ background, accent: "#6c7cff", text });
        const where = `bg ${background}, text ${text}`;
        expect(v["--text-1"], where).toBe(text);
        const pick = channels(v["--text-1"]);
        const panel = channels(v["--bg-panel"]);
        const two = channels(v["--text-2"]);
        const three = channels(v["--text-3"]);
        for (let i = 0; i < 3; i++) {
          const lo = Math.min(pick[i]!, panel[i]!) - 1;
          const hi = Math.max(pick[i]!, panel[i]!) + 1;
          expect(two[i]!, `${where} ch${i}`).toBeGreaterThanOrEqual(lo);
          expect(two[i]!, `${where} ch${i}`).toBeLessThanOrEqual(hi);
          expect(three[i]!, `${where} ch${i}`).toBeGreaterThanOrEqual(lo);
          expect(three[i]!, `${where} ch${i}`).toBeLessThanOrEqual(hi);
          expect(
            Math.abs(three[i]! - panel[i]!),
            `${where} ch${i}: the hint step must be the quieter one`,
          ).toBeLessThanOrEqual(Math.abs(two[i]! - panel[i]!) + 1);
        }
      }
    }
  });

  /* ---------------- surface direction + ramp ---------------- */

  it("reads the surface direction off the background's luminance", () => {
    for (const [background, want] of [
      ["#111113", "dark"],
      ["#000000", "dark"],
      ["#241a3d", "dark"],
      ["#606060", "dark"],
      ["#f6f6f8", "light"],
      ["#ffffff", "light"],
      ["#fff4e0", "light"],
      // Pure red is a LIGHT surface: black on it reads 5.25:1, white only 4.0:1.
      ["#ff0000", "light"],
      ["#8a8a8a", "light"],
    ] as const) {
      expect(deriveCustomTheme({ ...stock, background }).surface, background).toBe(want);
    }
  });

  it("derives a surface ramp that separates from the background in both directions", () => {
    for (const background of BACKGROUNDS) {
      const { vars: v } = deriveCustomTheme({ ...stock, background });
      // Panels must be distinguishable from the page, and the strong border
      // from the plain one, whatever the background is.
      expect(v["--bg-panel"], background).not.toBe(v["--bg-active"]);
      expect(v["--border"], background).not.toBe(v["--border-strong"]);
      expect(contrastRatioHex(v["--border-strong"], v["--bg-app"])).toBeGreaterThan(
        contrastRatioHex(v["--border"], v["--bg-app"]),
      );
      expect(contrastRatioHex(v["--ruler-tick"], v["--bg-app"])).toBeGreaterThan(
        contrastRatioHex(v["--border-strong"], v["--bg-app"]),
      );
    }
  });

  it("keeps the surface ramp on the background's own hue", () => {
    // A tinted background must not decay into gray panels.
    const { vars: v } = deriveCustomTheme({ ...stock, background: "#241a3d" });
    for (const name of ["--bg-panel", "--bg-raised", "--bg-hover", "--border"] as const) {
      const [r, g, b] = channels(v[name]);
      expect(b, `${name} should stay violet`).toBeGreaterThan(r);
      expect(r).toBeGreaterThan(g);
    }
  });

  it("draws the waveform in the accent and keeps it off its own clip fill", () => {
    // The wave IS the accent; the audio clip it sits on is that same accent
    // mixed most of the way to the panel, so the two separate by the mix amount
    // whatever colour was chosen. Measured as a channel distance, not a
    // contrast ratio — two fills can be equally bright and still obviously
    // different colours.
    for (const background of BACKGROUNDS) {
      for (const accent of ["#000000", "#ffffff", "#808080", "#ff0000", "#6fd3ae", "#0a2f22"]) {
        const { vars: v } = deriveCustomTheme({ background, accent, text: "#ececf1" });
        expect(v["--wave"], `${background}/${accent}`).toBe(accent);
        // Only degenerate when the accent already IS the panel, which is the
        // user asking for an invisible waveform.
        if (v["--accent"] !== v["--bg-panel"]) {
          expect(
            channelDistance(v["--wave"], v["--clip-audio-bg"]),
            `${background}/${accent}`,
          ).toBeGreaterThan(0);
        }
      }
    }
  });

  it("keeps video and audio clips distinguishable from each other and their lane", () => {
    // Both clip families are the accent now, so the only thing keeping a video
    // clip apart from an audio one is the deliberately different mix. Measured
    // as a channel distance, not a contrast ratio: two fills can be equally
    // bright and still obviously different colours, which is the whole point.
    for (const background of BACKGROUNDS) {
      const { vars: v } = deriveCustomTheme({ ...stock, background });
      expect(channelDistance(v["--clip-video-bg"], v["--clip-audio-bg"]), background).toBeGreaterThan(
        6,
      );
      expect(channelDistance(v["--clip-video-border"], v["--bg-panel"]), background).toBeGreaterThan(
        12,
      );
    }
  });

  it("derives a hover shade that moves away from the background", () => {
    const dark = deriveCustomTheme({ ...stock, accent: "#3344aa" });
    const light = deriveCustomTheme({ ...LIGHT_STOCK, accent: "#3344aa" });
    // dark surface → hover is lighter; light surface → hover is darker
    expect(contrastRatioHex(dark.vars["--accent-strong"], "#000000")).toBeGreaterThan(
      contrastRatioHex(dark.vars["--accent"], "#000000"),
    );
    expect(contrastRatioHex(light.vars["--accent-strong"], "#000000")).toBeLessThan(
      contrastRatioHex(light.vars["--accent"], "#000000"),
    );
  });
});

/* ---------------- the escape hatch ---------------- */

/**
 * Every (ink, surface) pair the Appearance card and the colour picker actually
 * PAINT, read off the two stylesheets. This is what the card renders — not what
 * the rescue is gated on. The two are deliberately different sets now; see
 * `GATE_PAIRS` below.
 *
 * NOT the three-ink × three-surface cross product it looks like it should be.
 * That shape measures `--text-2`/`--bg-panel`, `--text-2`/`--bg-input` and
 * `--text-3`/`--bg-input`, none of which is painted anywhere (the quiet inks
 * only appear on buttons and inside the popover), while missing `--bg-hover` and
 * `--bg-active` entirely.
 */
const PAINTED_PAIRS = [
  // .settings__row-label, on the .card itself.
  ["--text-1", "--bg-panel"],
  // .btn labels: each colour button, and the picker's Done / Reset to default.
  ["--text-1", "--bg-raised"],
  // The segmented control's own track, and the picker's .cp__hex field.
  ["--text-1", "--bg-input"],
  // The same buttons under the pointer, and pressed.
  ["--text-1", "--bg-hover"],
  ["--text-1", "--bg-active"],
  // The mono hex caption inside each colour button, and .cp__title.
  ["--text-2", "--bg-raised"],
  ["--text-2", "--bg-hover"],
  ["--text-2", "--bg-active"],
  // The "Appearance" section head and every row hint — the faintest tier.
  ["--text-3", "--bg-panel"],
  // .cp__slider-label, inside the popover.
  ["--text-3", "--bg-raised"],
] as const;

/**
 * The pairs the RESCUE IS GATED ON — `--text-1` only, mirroring `CARD_PAIRS` in
 * session.ts. Rebuilt here rather than imported, so the two have to agree
 * instead of moving together.
 *
 * This is a strict subset of what the card paints, and that gap is the whole
 * decision. Recovery needs exactly two things visible: the unselected
 * Dark/Light/System segments, and the picker's "Reset to default". Both are
 * `--text-1` on a `.btn`. Row hints, the mono hex captions and the marker on the
 * SELECTED segment are comfort — losing them makes the card ugly, not
 * inescapable.
 *
 * WHAT THIS GIVES UP, stated plainly because it is a real cost: a theme can now
 * keep the user's colours while its hints and section head are unreadable. The
 * `#6a5f85` fixture below is exactly that theme, and it USED to be the flagship
 * must-fire case. It is now a must-NOT-fire case.
 *
 * The reason is that the wider gate over-fired on themes the owner considered
 * perfectly readable — a dusty-red app whose labels measure 3.6:1 was being
 * rescued because its blue accent went quiet against the derived track, which is
 * precisely the permanently-mismatched panel this release set out to remove.
 * Firing wrongly is not free: it is the eyesore, and it is visible on every
 * ordinary theme rather than only on a broken one.
 */
const GATE_PAIRS = PAINTED_PAIRS.filter(([ink]) => ink === "--text-1");

type SafeVar = keyof (typeof SAFE_APPEARANCE)["dark"];

/** Every painted pair in the fixed escape-hatch palette, for measuring what a
 *  fired rescue actually delivers. Derived from PAINTED_PAIRS, not GATE_PAIRS:
 *  once the card IS rescued, every tier it draws has to be legible, including
 *  the quiet ones the gate no longer consults. */
const SAFE_PAIRS = PAINTED_PAIRS.map(
  ([ink, surface]) =>
    [`--safe-${ink.slice(2)}` as SafeVar, `--safe-${surface.slice(5)}` as SafeVar] as const,
);

/**
 * Settings → Appearance is the ONE surface allowed to stop following the user's
 * colours, because it is the only place a theme that hid everything can be
 * undone. When it does, its palette (and the colour picker's, since "Reset to
 * default" lives there) is a pair of fixed constants selected by the
 * background's direction — so its legibility is a property of those constants
 * and nothing else.
 *
 * These tests measure the real contrast ratios of what actually ships. If one
 * fails, a rescued card can no longer be read, which means a user can be
 * permanently locked out of their own app — do not relax the bar, fix the
 * constants.
 *
 * EVERY CASE HERE FIRST ASSERTS THAT THE RESCUE ACTUALLY FIRES for the theme it
 * is measuring. Before v0.7.5 the card rendered from these constants for every
 * custom theme, so measuring them alone was the whole story; now it is
 * conditional, and a block that measures the safe palette without ever checking
 * it is in use would keep passing while the card had quietly stopped using it.
 * That is the hollow test this file exists to avoid — the trigger itself is
 * covered in "the Appearance card rescue" below.
 */
/** Themes that leave the app with nothing visible at all. Every one is legal —
 *  that is the point of removing the clamps — so every one has to stay
 *  recoverable, both in the card that can undo it (below) and in the control
 *  that reaches that card (the nav rescue, further down). */
const PATHOLOGICAL: CustomTheme[] = [
  { background: "#000000", accent: "#000000", text: "#000000" },
  { background: "#ffffff", accent: "#ffffff", text: "#ffffff" },
  { background: "#808080", accent: "#808080", text: "#808080" },
  { background: "#111113", accent: "#111113", text: "#111113" },
  { background: "#6c7cff", accent: "#6c7cff", text: "#6c7cff" },
  { background: "#f6f6f8", accent: "#f6f6f8", text: "#f6f6f8" },
];

/** What the card actually renders in, for a given user theme — consulted only
 *  when `needsAppearanceRescue` says so, which is why every case below asserts
 *  that first. */
function paletteFor(c: CustomTheme): Record<string, string> {
  return SAFE_APPEARANCE[deriveCustomTheme(c).surface];
}

/** Every all-one-colour theme in the cube, the sweep both the escape hatch and
 *  its trigger are held to: the pathological case is not one colour, it is
 *  every colour. */
const ALL_ONE_COLOUR: CustomTheme[] = rgbCube(51).map((h) => ({
  background: h,
  accent: h,
  text: h,
}));

describe("the Appearance escape hatch", () => {
  it("publishes one literal for every variable, in both directions", () => {
    expect(SAFE_THEME_VARS).toHaveLength(13);
    for (const dir of ["dark", "light"] as const) {
      const p = SAFE_APPEARANCE[dir];
      expect(Object.keys(p).sort()).toEqual([...SAFE_THEME_VARS].sort());
      for (const name of SAFE_THEME_VARS) {
        expect(HEX6.test(p[name]) || RGBA.test(p[name]), `${dir} ${name}`).toBe(true);
      }
    }
  });

  it("names a real published token for every painted pair", () => {
    // The --safe-* names below are DERIVED from PAINTED_PAIRS by string surgery,
    // and a wrong one would not throw: the palette is read as a plain record, so
    // a miss reads as undefined and contrastRatioHex quietly scores it against
    // its #000000 fallback — every ratio would pass and nothing would be tested.
    // Checked once, here, so the rest of the block can index freely.
    expect(SAFE_PAIRS).toHaveLength(10);
    for (const [ink, surface] of SAFE_PAIRS) {
      expect(SAFE_THEME_VARS, `${ink} is not a published token`).toContain(ink);
      expect(SAFE_THEME_VARS, `${surface} is not a published token`).toContain(surface);
      for (const dir of ["dark", "light"] as const) {
        expect(HEX6.test(SAFE_APPEARANCE[dir][ink]), `${dir} ${ink}`).toBe(true);
        expect(HEX6.test(SAFE_APPEARANCE[dir][surface]), `${dir} ${surface}`).toBe(true);
      }
    }
  });

  it("hands a rescued card one of exactly two fixed objects, never a derived one", () => {
    // Identity, not equality: the card is handed one of exactly two fixed
    // objects, so there is no path by which a pick can reach it. This is the
    // whole mechanism — everything below is just measuring those two objects.
    // The rescue is asserted first because that mechanism is only reached when
    // it fires; without this line the case would still pass for a build in
    // which the card had stopped consulting the palette entirely.
    for (const c of [...PATHOLOGICAL, ...ALL_ONE_COLOUR]) {
      expect(needsAppearanceRescue(deriveCustomTheme(c)), c.background).toBe(true);
      const p = paletteFor(c);
      expect(p === SAFE_APPEARANCE.dark || p === SAFE_APPEARANCE.light, c.background).toBe(true);
    }
  });

  it("keeps every label and hex value readable in a card it has rescued", () => {
    // Measured on the pairs the card and the picker really paint, not on a
    // cross product: asserting a ratio for ink that never lands on that surface
    // makes the block look thorough while proving nothing about what a user
    // sees, and it was exactly that shape of mistake in the TRIGGER that
    // rescued readable palettes.
    for (const c of PATHOLOGICAL) {
      const where = `all-${c.background}`;
      expect(needsAppearanceRescue(deriveCustomTheme(c)), `${where}: not rescued at all`).toBe(true);
      const p = paletteFor(c);
      for (const [ink, surface] of SAFE_PAIRS) {
        // The quiet tiers are held lower than the loud ones, but every pair has
        // to clear the bar for a section head or a row hint to be legible at
        // all: --text-3 is the tier the trigger is calibrated on, so a rescue
        // that delivered it at the ratio that triggered it would be pointless.
        const floor = ink === "--safe-text-3" ? 3 : 4.5;
        expect(contrastRatioHex(p[ink]!, p[surface]!), `${where} ${ink} on ${surface}`)
          .toBeGreaterThanOrEqual(floor);
      }
    }
    // What a fired rescue is worth at its weakest, pinned so a retune of
    // SAFE_APPEARANCE cannot quietly erode it: 3.20:1 on the faintest painted
    // pair, 2.1x the 1.5 that triggered the rescue in the first place.
    let worst = Infinity;
    for (const dir of ["dark", "light"] as const) {
      for (const [ink, surface] of SAFE_PAIRS) {
        worst = Math.min(worst, contrastRatioHex(SAFE_APPEARANCE[dir][ink]!, SAFE_APPEARANCE[dir][surface]!));
      }
    }
    expect(worst).toBeCloseTo(3.2, 1);
    expect(worst).toBeGreaterThan(CARD_RESCUE_RATIO * 2);
  });

  it("keeps the theme control operable in a card it has rescued", () => {
    for (const c of PATHOLOGICAL) {
      const where = `all-${c.background}`;
      expect(needsAppearanceRescue(deriveCustomTheme(c)), `${where}: not rescued at all`).toBe(true);
      const p = paletteFor(c);
      // The SELECTED segment (Dark / Light / System / Custom) is --accent-strong
      // ink on the segmented control's BARE track, which is --bg-input.
      //
      // Not on an --accent-dim fill, however much the `.btn--on` rule suggests
      // it: `.settings__segmented .btn { background: transparent }` is a
      // two-class selector and outranks the one-class `.btn--on { background:
      // var(--accent-dim) }` in components.css, so at rest there is no fill to
      // composite. The in-app E2E measures this button at 6.24:1, which is
      // --safe-accent-strong on bare --safe-input to two decimals and NOT the
      // 5.13:1 it would read on a dim fill — the painted pixels agree with the
      // cascade, so this is the number to hold.
      expect(contrastRatioHex(p["--safe-accent-strong"]!, p["--safe-input"]!), `${where} selected`)
        .toBeGreaterThanOrEqual(4.5);
      // With no fill of its own, selection is conveyed by INK ALONE — so what
      // has to be true is not "this fill differs from that fill" (it does not
      // differ; there is one track) but "the selected option's ink is plainly
      // not the unselected options' ink". Measured as a channel distance as well
      // as a ratio, because two colours can be equally bright and still
      // obviously different, which is the entire mechanism here.
      expect(channelDistance(p["--safe-accent-strong"]!, p["--safe-text-1"]!), `${where} selected ink`)
        .toBeGreaterThan(60);
      expect(contrastRatioHex(p["--safe-accent-strong"]!, p["--safe-text-1"]!), `${where} selected ink`)
        .toBeGreaterThan(2);
      // The focus ring, which is how this card is operated from the keyboard.
      for (const surface of ["--safe-panel", "--safe-raised", "--safe-input"] as const) {
        expect(contrastRatioHex(p["--safe-accent"]!, p[surface]!), `${where} ring on ${surface}`)
          .toBeGreaterThanOrEqual(3);
      }
    }
    // The two numbers the selected segment collapses to, pinned. 6.24 is the
    // one the E2E reports from real pixels.
    expect(contrastRatioHex(SAFE_APPEARANCE.dark["--safe-accent-strong"], SAFE_APPEARANCE.dark["--safe-input"]))
      .toBeCloseTo(6.24, 2);
    expect(contrastRatioHex(SAFE_APPEARANCE.light["--safe-accent-strong"], SAFE_APPEARANCE.light["--safe-input"]))
      .toBeCloseTo(5.55, 2);
  });

  it("keeps a colour swatch findable even when the pick matches the card", () => {
    // The three swatches deliberately show the LITERAL picks, so one of them
    // can be exactly the card's own fill. Its outline is drawn in the card's
    // own --border-strong: a hairline by design (the same one every other
    // swatch in the app gets), and the mono hex beside it carries the actual
    // information at 4.5:1 or better.
    for (const dir of ["dark", "light"] as const) {
      const p = SAFE_APPEARANCE[dir];
      expect(contrastRatioHex(p["--safe-border-strong"], p["--safe-panel"]), dir)
        .toBeGreaterThan(1.4);
      expect(contrastRatioHex(p["--safe-border-strong"], p["--safe-border"]), dir)
        .toBeGreaterThan(1.1);
    }
  });

  it("tracks the direction the background implies, so the card is not alien", () => {
    // WHICH of the two palettes a rescue would use, independent of whether this
    // particular theme triggers one. Legibility does not depend on it — both
    // palettes are internally legible — but a dark card on a white app (or the
    // reverse) reads as a rendering bug rather than as the one thing still
    // working.
    expect(paletteFor({ background: "#000000", accent: "#fff", text: "#fff" })).toBe(
      SAFE_APPEARANCE.dark,
    );
    expect(paletteFor({ background: "#ffffff", accent: "#000", text: "#000" })).toBe(
      SAFE_APPEARANCE.light,
    );
    expect(paletteFor({ background: "#241a3d", accent: "#000", text: "#000" })).toBe(
      SAFE_APPEARANCE.dark,
    );
    expect(paletteFor({ background: "#fff4e0", accent: "#000", text: "#000" })).toBe(
      SAFE_APPEARANCE.light,
    );
  });
});

/* ---------------- the Appearance card rescue ---------------- */

/**
 * The trigger for everything above, and the reason that block is worth
 * anything.
 *
 * Until v0.7.5 the card's palette was a STRUCTURAL guarantee: those constants
 * were used for every custom theme, so no user input could reach them. It is
 * now a MEASURED one — the user keeps their own colours until this predicate
 * says the card has stopped working. The two failure directions are not
 * comparable. Firing when it was not needed costs one mismatched card the user
 * can see and re-pick around; failing to fire when it was needed leaves someone
 * permanently unable to undo their own theme, with no other route out. So both
 * directions are asserted here, every fixture carries the ratio it was chosen
 * for, and the ratio is asserted BEFORE the predicate: a fixture that drifts
 * across the line then fails loudly and says which one, instead of silently
 * ceasing to test anything.
 *
 * The ratios are recomputed here from the emitted tokens rather than read back
 * out of the implementation, so a change to which surfaces or inks are measured
 * shows up as a disagreement rather than as two things moving together.
 */
describe("the Appearance card rescue", () => {
  /** Every tier the GATE is made of, measured off what `deriveCustomTheme`
   *  actually emits: `--text-1` on each of the five surfaces the card and the
   *  picker draw it on. An independent recomputation of the same question
   *  `needsAppearanceRescue` asks.
   *
   *  The quiet tiers the card also paints — `--text-2` hex captions, `--text-3`
   *  hints, and the `--accent-strong` marker on the selected segment — are
   *  deliberately absent. They are measured in the escape-hatch block above,
   *  which is about what a FIRED rescue delivers, but they do not decide whether
   *  it fires. See GATE_PAIRS for why. */
  function cardTiers(c: CustomTheme): Record<string, number> {
    const { vars: v } = deriveCustomTheme(c);
    const out: Record<string, number> = {};
    for (const [ink, surface] of GATE_PAIRS) {
      out[`${ink} on ${surface}`] = contrastRatioHex(v[ink], v[surface]);
    }
    return out;
  }

  /** What the predicate compares against CARD_RESCUE_RATIO: the weakest tier. */
  const cardMin = (c: CustomTheme): number => Math.min(...Object.values(cardTiers(c)));
  /** Which tier that is, for a failure message worth reading. */
  const weakestTier = (c: CustomTheme): string =>
    Object.entries(cardTiers(c)).sort((a, b) => a[1] - b[1])[0]![0];
  const rescued = (c: CustomTheme): boolean => needsAppearanceRescue(deriveCustomTheme(c));

  it("gates on the route out, and on nothing else", () => {
    // The shape of the rule, asserted as a fact rather than left implicit in the
    // fixtures: five terms, all of them --text-1, one per surface the card and
    // the picker paint a button label or a row label on. If a quiet tier ever
    // comes back into the gate this fails first and says which.
    expect(GATE_PAIRS).toHaveLength(5);
    for (const [ink] of GATE_PAIRS) expect(ink).toBe("--text-1");
    expect(GATE_PAIRS.map(([, surface]) => surface)).toEqual([
      "--bg-panel",
      "--bg-raised",
      "--bg-input",
      "--bg-hover",
      "--bg-active",
    ]);
    // …and the card still PAINTS more than the gate measures. That difference is
    // the accepted cost, not an oversight.
    expect(PAINTED_PAIRS.length).toBeGreaterThan(GATE_PAIRS.length);
  });

  it("pins the threshold, because the threshold IS the decision", () => {
    // Calibrated on --text-1 against the five surfaces it lands on. The nearest
    // theme either side is 1.4945 (rescued) and 1.7049 (left alone), so the bar
    // has room in both directions — far more than the 1.37/1.53 pair the older
    // multi-tier gate ran on, which is the main robustness argument for the
    // narrower rule. It is numerically equal to NAV_RESCUE_RATIO and that is a
    // coincidence of calibration, not a dependency.
    expect(CARD_RESCUE_RATIO).toBe(1.5);
    expect(CARD_RESCUE_RATIO).toBeGreaterThan(1);
    expect(CARD_RESCUE_RATIO).toBeLessThan(3);
  });

  it("keeps a wide gap between the worst theme it keeps and the best it rescues", () => {
    // The robustness argument, measured rather than asserted in prose. Under the
    // old multi-tier gate these two numbers were 1.37 and 1.53 — 12% apart, so
    // any drift in the derivation moved themes across the line. On --text-1 the
    // band is much wider, which is what makes the fixtures either side stable.
    const worstKept = Math.min(
      ...[
        { background: "#006600", accent: "#00cc00", text: "#660099" },
        { background: "#241a3d", accent: "#ff5fa2", text: "#6a5f85" },
        { background: "#fdf6e3", accent: "#268bd2", text: "#93a1a1" },
        { background: "#002b36", accent: "#268bd2", text: "#839496" },
        { background: "#a86060", accent: "#6c7cff", text: "#ececf1" },
      ].map(cardMin),
    );
    const bestRescued = Math.max(
      ...[
        { background: "#ffffff", accent: "#5563e8", text: "#c8c8c8" },
        { background: "#ffffff", accent: "#5563e8", text: "#d0d0d0" },
        { background: "#000000", accent: "#00ff00", text: "#333333" },
        { background: "#3d1f6e", accent: "#3d1f6e", text: "#3d1f6e" },
      ].map(cardMin),
    );
    expect(bestRescued).toBeCloseTo(1.49, 2);
    expect(worstKept).toBeCloseTo(1.70, 2);
    expect(bestRescued).toBeLessThan(CARD_RESCUE_RATIO);
    expect(worstKept).toBeGreaterThan(CARD_RESCUE_RATIO);
    // 14% of headroom between them, and the threshold sits inside it.
    expect(worstKept / bestRescued).toBeGreaterThan(1.12);
  });

  it("leaves both shipped palettes, fed back in as custom, completely alone", () => {
    for (const [name, c] of [["dark", DEFAULT_CUSTOM_THEME], ["light", LIGHT_STOCK]] as const) {
      expect(cardMin(c), name).toBeGreaterThan(10);
      expect(rescued(c), name).toBe(false);
    }
  });

  it("leaves an ugly, low-contrast, WCAG-failing but usable theme in the user's colours", () => {
    // The half of this feature that is easy to get wrong in the comfortable
    // direction: an app that quietly restyles a card the user CAN read is
    // contrast clamping by another route, and clamping is what this release
    // removed. Every row carries its measured weakest pair, so a fixture that
    // drifts fails on the ratio first and names itself.
    const usable: [CustomTheme, number, string][] = [
      // Both shipped palettes as a user would re-enter them.
      [{ background: "#111113", accent: "#6c7cff", text: "#ececf1" }, 11.95, "stock dark"],
      [{ background: "#f6f6f8", accent: "#5563e8", text: "#1b1b20" }, 13.92, "stock light"],
      // Ordinary themes somebody would actually choose and keep.
      [{ background: "#1c1917", accent: "#f59e0b", text: "#fafaf9" }, 11.69, "warm dark"],
      [{ background: "#0d1b2a", accent: "#4cc9f0", text: "#e0e1dd" }, 9.39, "navy on cyan"],
      [{ background: "#fbf7ef", accent: "#b45309", text: "#3f3f46" }, 8.91, "paper"],
      // Deliberately low contrast, and still nobody's emergency.
      [{ background: "#e5e5e5", accent: "#555555", text: "#4a4a4a" }, 6.22, "gray on gray"],
      // Row labels at 4.70:1 — comfortably readable, hints merely quiet.
      [{ background: "#3b3b46", accent: "#8a8ad0", text: "#b0b0c0" }, 3.42, "muted mid-gray"],
      // Row labels 4.94:1, hints quiet but legible.
      [{ background: "#002b36", accent: "#268bd2", text: "#93a1a1" }, 3.00, "Solarized-like dark"],
    ];
    for (const [c, ratio, where] of usable) {
      expect(cardMin(c), `${where} fixture drifted (weakest: ${weakestTier(c)})`)
        .toBeCloseTo(ratio, 2);
      expect(cardMin(c), `${where} is no longer above the line`).toBeGreaterThan(CARD_RESCUE_RATIO);
      expect(rescued(c), `${where}: the user's readable card was overridden — that is clamping`)
        .toBe(false);
    }
  });

  it("leaves the palettes people actually paste in alone", () => {
    // Named palettes at their real body foreground. A user who reproduces the
    // editor theme they already read code in all day must not be told their
    // Settings card is unreadable, and these are the concrete themes a retune of
    // the threshold would break first. Every one is a WCAG-failing HINT tier and
    // a perfectly ordinary app.
    const palettes: [CustomTheme, number, string][] = [
      [{ background: "#2e3440", accent: "#88c0d0", text: "#d8dee9" }, 6.18, "Nord"],
      [{ background: "#282828", accent: "#d79921", text: "#ebdbb2" }, 7.10, "Gruvbox Dark"],
      [{ background: "#282a36", accent: "#bd93f9", text: "#f8f8f2" }, 9.14, "Dracula"],
      [{ background: "#eff1f5", accent: "#1e66f5", text: "#4c4f69" }, 6.15, "Catppuccin Latte"],
      [{ background: "#1a1b26", accent: "#7aa2f7", text: "#c0caf5" }, 7.67, "Tokyo Night"],
      [{ background: "#282c34", accent: "#61afef", text: "#abb2bf" }, 4.38, "One Dark"],
      [{ background: "#ffffff", accent: "#0969da", text: "#1f2328" }, 14.11, "GitHub Light"],
    ];
    for (const [c, ratio, where] of palettes) {
      expect(cardMin(c), `${where} fixture drifted (weakest: ${weakestTier(c)})`)
        .toBeCloseTo(ratio, 2);
      expect(rescued(c), `${where} was rescued — a real palette lost the user's colours`).toBe(false);
    }
  });

  it("leaves the dusty-red themes alone — the over-fire that forced this rule", () => {
    // The concrete complaint. The owner ran the build, saw the Appearance card
    // still rendering in the fixed palette on themes they considered perfectly
    // readable, and ruled that the card should keep the user's colours at any
    // theme short of genuinely invisible.
    //
    // The middle row is the proven over-fire and the reason the gate narrowed:
    // its row labels measure 3.60:1 — comfortably readable by any standard —
    // and the OLD multi-tier gate rescued it anyway, because the blue accent
    // went quiet (1.47:1) against the derived track. A mismatched panel in the
    // middle of a deliberately coloured app, triggered by a tier that has
    // nothing to do with getting back out.
    const dusty: [CustomTheme, number, number, string][] = [
      [{ background: "#894848", accent: "#6c7cff", text: "#ececf1" }, 3.97, 5.31, "the owner's own screenshot"],
      [{ background: "#a86060", accent: "#6c7cff", text: "#ececf1" }, 2.63, 3.60, "the proven over-fire"],
      [{ background: "#9a5555", accent: "#6c7cff", text: "#ececf1" }, 3.15, 4.30, "between the two"],
    ];
    for (const [c, min, labels, where] of dusty) {
      expect(cardMin(c), `${where} fixture drifted (weakest: ${weakestTier(c)})`)
        .toBeCloseTo(min, 2);
      // The row label specifically, because "the labels are fine and it was
      // rescued anyway" is the whole complaint.
      expect(
        contrastRatioHex(deriveCustomTheme(c).vars["--text-1"], deriveCustomTheme(c).vars["--bg-panel"]),
        `${where}: the row labels drifted`,
      ).toBeCloseTo(labels, 2);
      expect(rescued(c), `${where}: still over-firing on a readable theme`).toBe(false);
    }
  });

  it("no longer fires for a theme whose quiet tiers have gone, which is the accepted trade", () => {
    // THE INVERSION, and it is deliberate — do not "fix" this back.
    //
    // This theme was the flagship must-fire case for two revisions: row labels
    // readable at 2.62:1, hints and section head gone at 1.37:1. The owner's
    // call is that hints are comfort, not an escape route: what recovery needs
    // is the unselected Dark/Light/System segments and the picker's "Reset to
    // default", and both of those are --text-1 on a .btn. So this theme now
    // keeps the user's colours, with its hints unreadable, on purpose.
    //
    // What that costs is real and worth restating: a user on this theme opens
    // Settings, cannot read the row hints, and CAN still read every label and
    // reach every control that changes the theme.
    const c: CustomTheme = { background: "#241a3d", accent: "#ff5fa2", text: "#6a5f85" };
    const { vars: v } = deriveCustomTheme(c);
    expect(cardMin(c), `fixture drifted (weakest: ${weakestTier(c)})`).toBeCloseTo(2.09, 2);
    // The tiers that no longer participate, pinned at the values that used to
    // fire this. If the gate is ever widened back to the quiet inks, THIS is the
    // theme that starts being rescued again — and the failure message says so.
    expect(contrastRatioHex(v["--text-3"], v["--bg-raised"]), "the hint tier drifted")
      .toBeCloseTo(1.37, 2);
    expect(contrastRatioHex(v["--text-2"], v["--bg-active"]), "the caption tier drifted")
      .toBeCloseTo(1.49, 2);
    expect(
      rescued(c),
      "the Appearance card rescue fired for a theme whose LABELS are readable at 2.62:1 — " +
        "the gate has been widened back to --text-2/--text-3 and the over-fire is back",
    ).toBe(false);
    // The route out, measured: what the user can still reach on this theme.
    for (const [ink, surface] of GATE_PAIRS) {
      expect(contrastRatioHex(v[ink], v[surface]), `${ink} on ${surface}`)
        .toBeGreaterThan(CARD_RESCUE_RATIO);
    }
  });

  it("ignores the accent entirely, however completely it has collapsed", () => {
    // The accent is not part of the gate any more. This theme's accent IS the
    // background — the selected segment's marker is invisible, so the card
    // cannot tell you which theme is currently active — and it is still left in
    // the user's colours, because every label and every unselected segment
    // reads at 11.95:1 and the way out is wide open.
    //
    // It used to sit 1% from the line and was explicitly unpinnable. Under a
    // --text-1 gate it is 8x clear of it, which makes it a stable fixture for
    // exactly the property that changed.
    const c: CustomTheme = { background: "#111113", accent: "#111113", text: "#ececf1" };
    const { vars: v } = deriveCustomTheme(c);
    expect(cardMin(c)).toBeCloseTo(11.95, 2);
    expect(contrastRatioHex(v["--accent-strong"], v["--bg-input"]), "the segment marker drifted")
      .toBeCloseTo(1.51, 2);
    expect(rescued(c), "the accent is back in the gate").toBe(false);
  });

  it("fires when a tier of the card has gone", () => {
    const gone: [CustomTheme, number, string][] = [
      // THE closest theme to the line on the firing side, and the one that
      // guards the bar from below: lower CARD_RESCUE_RATIO past 1.49 and a user
      // whose row labels have gone stops being rescued.
      [{ background: "#ffffff", accent: "#5563e8", text: "#c8c8c8" }, 1.49, "light, closest to the line"],
      [{ background: "#ffffff", accent: "#5563e8", text: "#d0d0d0" }, 1.38, "light, closer still"],
      [{ background: "#000000", accent: "#00ff00", text: "#333333" }, 1.35, "black"],
      // The weakest pair on all four of these is a HOVER or ACTIVE one — the
      // label on a button the pointer is already on. Those two surfaces are in
      // the gate precisely so a control does not vanish at the moment it is
      // being used, and dropping them changes these numbers.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#4d4266" }, 1.33, "text picked on bg"],
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#463b60" }, 1.20, "closer still"],
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#453274" }, 1.14, "editor chrome gone too"],
      // The exact pick the E2E pins as legal-but-unreadable.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#3a2f55" }, 1.00, "the E2E fixture"],
      // The theme the in-app E2E paints to prove this in real pixels. Pinned
      // here so that block's assumption is guarded by a test that runs in a
      // second rather than only by a run that needs a window.
      [{ background: "#3d1f6e", accent: "#3d1f6e", text: "#3d1f6e" }, 1.07, "the E2E's PATHO"],
    ];
    for (const [c, ratio, where] of gone) {
      expect(cardMin(c), `${where} fixture drifted (weakest: ${weakestTier(c)})`)
        .toBeCloseTo(ratio, 2);
      expect(rescued(c), `${where}: the user cannot undo their own theme`).toBe(true);
    }
  });

  it("fires for an all-one-colour theme at every point in the RGB cube", () => {
    // The state the escape hatch exists for, swept rather than sampled: a
    // trigger that only handled dark backgrounds would pass every named fixture
    // above. The worst of these (a #333300 app) still only reaches 1.21:1.
    for (const c of [...PATHOLOGICAL, ...ALL_ONE_COLOUR]) {
      expect(cardMin(c), `${c.background} is no longer a pathological theme`)
        .toBeLessThan(CARD_RESCUE_RATIO);
      expect(rescued(c), c.background).toBe(true);
    }
    // The least-bad one, pinned: if a derivation change ever walks this toward
    // 1.5 the sweep above stops being a meaningful margin long before it starts
    // failing.
    const worst = Math.max(...ALL_ONE_COLOUR.map((c) => cardMin(c)));
    expect(worst).toBeCloseTo(1.21, 2);
  });

  it("fires on a theme whose label survives until the pointer reaches it", () => {
    // The two surfaces easiest to leave out of a gate, and the reason they are
    // in it: this theme's label clears the bar on the card, the popover and the
    // segmented track, and then goes under on --bg-hover and --bg-active. The
    // label on a colour button is legible right up to the moment the user puts
    // the pointer on it to click it, which is the moment it has to work.
    //
    // Dropping either surface from GATE_PAIRS makes this test fail: at rest this
    // theme measures 1.5020, two thousandths clear of the line.
    const c: CustomTheme = { background: "#66aa00", accent: "#6c7cff", text: "#c000f0" };
    const t = cardTiers(c);
    expect(t["--text-1 on --bg-panel"]!, "at rest on the card").toBeCloseTo(1.94, 2);
    expect(t["--text-1 on --bg-input"]!, "at rest on the track").toBeCloseTo(1.50, 2);
    expect(t["--text-1 on --bg-hover"]!, "under the pointer").toBeCloseTo(1.40, 2);
    expect(t["--text-1 on --bg-active"]!, "pressed").toBeCloseTo(1.18, 2);
    // Every pair that is NOT a hover or active one is above the line, which is
    // what makes this a test of those two surfaces and nothing else.
    let atRest = Infinity;
    for (const [ink, surface] of GATE_PAIRS) {
      if (surface === "--bg-hover" || surface === "--bg-active") continue;
      atRest = Math.min(atRest, t[`${ink} on ${surface}`]!);
    }
    expect(atRest, "the at-rest pairs stopped being clear of the line").toBeGreaterThan(
      CARD_RESCUE_RATIO,
    );
    expect(rescued(c), "a label that dies under the pointer went unnoticed").toBe(true);
  });

  it("delivers a readable card AND a readable picker wherever it fires", () => {
    // What firing is worth, measured on the surfaces the two halves of the
    // recovery gesture actually use: the card is --bg-panel, the picker popover
    // is --bg-raised, and the segmented control and the picker's hex field are
    // --bg-input. All three are overridden by the same flag, because a readable
    // card that opens an unreadable "Reset to default" is the same dead end.
    for (const c of [...PATHOLOGICAL, ...ALL_ONE_COLOUR]) {
      expect(rescued(c), c.background).toBe(true);
      const p = paletteFor(c);
      for (const [ink, surface] of SAFE_PAIRS) {
        // The same painted pairs the trigger measures, in the palette it swaps
        // in: row labels and button captions at body-text AA, and the hint tier
        // that fired the rescue delivered at more than twice the 1.5 that
        // triggered it.
        const floor = ink === "--safe-text-3" ? 3 : 4.5;
        expect(contrastRatioHex(p[ink]!, p[surface]!), `${c.background} ${ink} on ${surface}`)
          .toBeGreaterThanOrEqual(floor);
      }
      // "Which theme is active", on the segmented control's own bare track.
      expect(
        contrastRatioHex(p["--safe-accent-strong"]!, p["--safe-input"]!),
        `${c.background} selected segment`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  /* ---------------- independence from the two nav flags ---------------- */

  it("is strictly more eager than the editor chrome flag, which it contains", () => {
    // A CONTAINMENT, not a coincidence: `--text-1` against `--bg-panel` is
    // literally one of the five pairs this predicate takes the minimum over, so
    // an unreadable editor topbar cannot happen without an unreadable card. It
    // is asserted as the fact it is rather than straddled, because no fixture in
    // the other direction can exist while that term is in the set. The narrowed
    // gate did not change this: both predicates now measure the same ink.
    for (const c of [
      { background: "#241a3d", accent: "#ff5fa2", text: "#453274" },
      { background: "#3d1f6e", accent: "#ff5fa2", text: "#3d1f6e" },
      ...PATHOLOGICAL,
      ...ALL_ONE_COLOUR,
    ]) {
      const d = deriveCustomTheme(c);
      if (needsChromeRescue(d)) {
        expect(needsAppearanceRescue(d), `${c.background}/${c.text}: chrome gone, card not rescued`)
          .toBe(true);
      }
    }
    // …and the containment is strict: a card can be gone while the topbar and
    // the home gear are both fine, because the card is measured on four surfaces
    // the topbar never uses. This theme's label holds up on --bg-panel (1.67:1,
    // so the editor chrome is left alone) and goes under when a colour button is
    // pressed (1.49:1 on --bg-active), which is enough to rescue the card.
    //
    // It replaces #6a5f85, which used to be this witness and no longer fires at
    // all now that the gate is --text-1 only.
    const cardOnly: CustomTheme = { background: "#ffffff", accent: "#5563e8", text: "#c8c8c8" };
    const d = deriveCustomTheme(cardOnly);
    expect(contrastRatioHex(d.vars["--text-1"], d.vars["--bg-app"]), "the gear")
      .toBeCloseTo(1.67, 2);
    expect(contrastRatioHex(d.vars["--text-1"], d.vars["--bg-panel"]), "the editor topbar")
      .toBeCloseTo(1.67, 2);
    expect(contrastRatioHex(d.vars["--text-1"], d.vars["--bg-active"]), "a pressed colour button")
      .toBeCloseTo(1.49, 2);
    expect(needsNavRescue(d)).toBe(false);
    expect(needsChromeRescue(d)).toBe(false);
    expect(needsAppearanceRescue(d)).toBe(true);
  });

  it("does not contain the home gear flag, which measures a surface it never uses", () => {
    // The straddler in the direction that DOES exist — found by sweeping the
    // cube rather than by taste, which is why it is a green app with purple
    // text. The gear is invisible on --bg-app (1.43:1) so the nav rescue fires,
    // while every tier of the card clears the line on the DERIVED surfaces
    // (1.70:1 at worst) so the card correctly keeps the user's colours.
    //
    // This is also the case that catches a predicate measuring the wrong base
    // surface: swap --bg-panel for --bg-app in the card's surface set and this
    // theme starts being rescued, because --bg-app is the one surface the card
    // is never painted on.
    const gearOnly: CustomTheme = { background: "#006600", accent: "#00cc00", text: "#660099" };
    const d = deriveCustomTheme(gearOnly);
    expect(contrastRatioHex(d.vars["--text-1"], d.vars["--bg-app"]), "gear fixture drifted")
      .toBeCloseTo(1.43, 2);
    expect(cardMin(gearOnly), `card fixture drifted (weakest: ${weakestTier(gearOnly)})`)
      .toBeCloseTo(1.70, 2);
    expect(needsNavRescue(d)).toBe(true);
    expect(needsChromeRescue(d)).toBe(false);
    expect(needsAppearanceRescue(d), "the card reads fine and was overridden anyway").toBe(false);
    // A second one, so the containment is refuted by more than a single point.
    const other: CustomTheme = { background: "#006633", accent: "#cc6666", text: "#660099" };
    const e = deriveCustomTheme(other);
    expect(contrastRatioHex(e.vars["--text-1"], e.vars["--bg-app"])).toBeCloseTo(1.46, 2);
    expect(cardMin(other)).toBeCloseTo(1.73, 2);
    expect(needsNavRescue(e)).toBe(true);
    expect(needsAppearanceRescue(e)).toBe(false);
  });

  it("keys off the card's own inks and surfaces, not the app background", () => {
    // Role confusion, the same failure the nav rescue guards against, from the
    // other side: --bg-app is not a surface this card is ever painted on, and
    // its own tiers are what decide. The pair below differs only in the app
    // background's relationship to the text, and the verdict must follow the
    // card, not the page.
    const cardGoneAppFine: CustomTheme = { background: "#ffffff", accent: "#5563e8", text: "#c8c8c8" };
    const appGoneCardFine: CustomTheme = { background: "#006600", accent: "#00cc00", text: "#660099" };
    expect(rescued(cardGoneAppFine)).toBe(true);
    expect(rescued(appGoneCardFine)).toBe(false);
  });
});

/* ---------------- the nav rescue ---------------- */

/**
 * The escape hatch above makes Settings → Appearance readable once you are on
 * it. This makes it REACHABLE: the home gear is the only route in, it is a
 * ghost icon button whose only ink is a 1.33 px stroke in --text-1 on --bg-app,
 * and a text colour picked on top of the background erases it.
 *
 * The hard part is not the styling, it is the TRIGGER, so that is what these
 * measure. The rescue must fire when the control is genuinely not there, and it
 * must NOT fire for a theme that is merely ugly — an app that quietly restyles
 * a control the user CAN see is contrast clamping by another route, and that is
 * exactly what this release removed. Both directions are therefore asserted
 * against measured ratios, not against the predicate's own opinion.
 */
/**
 * The editor's Back/gear ride on --bg-panel, not --bg-app, so they need their
 * own predicate. These tests exist because the two genuinely disagree: a mutation
 * that swapped the surface under the HOME predicate passed the suite until the
 * straddler fixtures below were added, which is what proved one shared flag
 * would leave the editor chrome invisible and unrescued.
 */
describe("the chrome rescue", () => {
  const chromeRatio = (c: CustomTheme): number => {
    const { vars } = deriveCustomTheme(c);
    return contrastRatioHex(vars["--text-1"], vars["--bg-panel"]);
  };
  const appRatio = (c: CustomTheme): number => {
    const { vars } = deriveCustomTheme(c);
    return contrastRatioHex(vars["--text-1"], vars["--bg-app"]);
  };

  it("measures the panel, not the app background", () => {
    // Invisible on the topbar while home is (just) fine. One shared flag would
    // leave a user stranded inside a project with both exits unreadable.
    const straddler: CustomTheme = {
      background: "#241a3d",
      accent: "#ff5fa2",
      text: "#453274",
    };
    expect(appRatio(straddler)).toBeGreaterThan(NAV_RESCUE_RATIO);
    expect(chromeRatio(straddler)).toBeLessThan(NAV_RESCUE_RATIO);
    expect(needsNavRescue(deriveCustomTheme(straddler))).toBe(false);
    expect(needsChromeRescue(deriveCustomTheme(straddler))).toBe(true);
  });

  it("straddles the other way too, so neither predicate subsumes the other", () => {
    const other: CustomTheme = {
      background: "#3d1f6e",
      accent: "#ff5fa2",
      text: "#11091e",
    };
    expect(appRatio(other)).toBeLessThan(NAV_RESCUE_RATIO);
    expect(chromeRatio(other)).toBeGreaterThan(NAV_RESCUE_RATIO);
    expect(needsNavRescue(deriveCustomTheme(other))).toBe(true);
    expect(needsChromeRescue(deriveCustomTheme(other))).toBe(false);
  });

  it("fires for every all-one-colour theme, where both exits vanish", () => {
    for (const c of PATHOLOGICAL) {
      expect(needsChromeRescue(deriveCustomTheme(c)), c.background).toBe(true);
    }
  });

  it("leaves an ugly but visible theme alone", () => {
    const ugly: CustomTheme = {
      background: "#241a3d",
      accent: "#ff5fa2",
      text: "#6a5f85",
    };
    expect(chromeRatio(ugly)).toBeGreaterThan(NAV_RESCUE_RATIO);
    expect(needsChromeRescue(deriveCustomTheme(ugly))).toBe(false);
  });
});

describe("the nav rescue", () => {
  const rescued = (c: CustomTheme): boolean => needsNavRescue(deriveCustomTheme(c));
  /** The gear's real ink against the real surface behind it. */
  const gearRatio = (c: CustomTheme): number => {
    const { vars } = deriveCustomTheme(c);
    return contrastRatioHex(vars["--text-1"], vars["--bg-app"]);
  };
  /** The one thing a fired rescue actually promises: the glyph, drawn in
   *  --safe-text-1 on --safe-raised, both fixed constants. */
  const rescuedGlyphRatio = (c: CustomTheme): number => {
    const p = SAFE_APPEARANCE[deriveCustomTheme(c).surface];
    return contrastRatioHex(p["--safe-text-1"], p["--safe-raised"]);
  };

  it("pins the threshold, because the threshold IS the decision", () => {
    // 3:1 is WCAG 2.1 SC 1.4.11, the floor for a UI component being legible —
    // firing there would rescue themes that are only poor, which is clamping.
    // 1.0 catches nothing but an exact collision. 1.5 is half the UI floor,
    // raised off a pure text bar because the gear is a 1.33 px antialiased
    // stroke rather than a run of glyphs. Moving it must be deliberate.
    expect(NAV_RESCUE_RATIO).toBe(1.5);
    expect(NAV_RESCUE_RATIO).toBeGreaterThan(1);
    expect(NAV_RESCUE_RATIO).toBeLessThan(3);
  });

  it("leaves both shipped palettes completely alone", () => {
    for (const [name, c] of [["dark", DEFAULT_CUSTOM_THEME], ["light", LIGHT_STOCK]] as const) {
      expect(gearRatio(c), name).toBeGreaterThan(15);
      expect(rescued(c), name).toBe(false);
    }
  });

  it("leaves an ugly but visible theme alone, in both directions", () => {
    // Each fixture carries the ratio it was chosen for. If one ever drifts
    // across the line the ratio assertion fails FIRST and says so, instead of
    // the case silently stopping to test anything (the recurring failure mode).
    const ugly: [CustomTheme, number, string][] = [
      // Fails WCAG for a UI component and is still perfectly easy to find.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#6a5f85" }, 2.78, "poor"],
      // Genuinely bad. Still not the thing this feature is for.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#4d4266" }, 1.77, "bad"],
      // The closest a theme can sit to the line and still be the user's own.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#463b60" }, 1.59, "borderline"],
      // WHICH SURFACE, pinned. This text is 1.52:1 on --bg-app but only 1.43:1
      // on the --bg-panel derived from it — so it stays untouched here and
      // would be wrongly rescued by a predicate that measured the panel. The
      // home header paints nothing; the gear sits on the app background.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#453274" }, 1.52, "app-vs-panel"],
      // The same two cases on a LIGHT surface, where the ramp derives the other
      // way — a rescue keyed off the wrong end of the ink crossover would show
      // up here and nowhere else.
      [{ background: "#ffffff", accent: "#5563e8", text: "#c8c8c8" }, 1.67, "light bad"],
      [{ background: "#ffffff", accent: "#5563e8", text: "#d0d0d0" }, 1.54, "light borderline"],
      [{ background: "#000000", accent: "#00ff00", text: "#333333" }, 1.66, "black bad"],
    ];
    for (const [c, ratio, where] of ugly) {
      expect(gearRatio(c), `${where} fixture drifted`).toBeCloseTo(ratio, 2);
      expect(rescued(c), `${where}: the user's visible choice was overridden`).toBe(false);
    }
  });

  it("fires when the gear is effectively not there", () => {
    const gone: [CustomTheme, number, string][] = [
      // Background == text: the two-click route to a dead end.
      [{ background: "#3d1f6e", accent: "#ff5fa2", text: "#3d1f6e" }, 1.0, "identical"],
      // One channel step apart — "near-identical" has to count too.
      [{ background: "#3d1f6e", accent: "#ff5fa2", text: "#3d1f70" }, 1.005, "near-identical"],
      // The exact pick the E2E pins as legal-but-unreadable. It is used
      // VERBATIM and always will be; this only adds a way back out.
      [{ background: "#241a3d", accent: "#ff5fa2", text: "#3a2f55" }, 1.33, "the E2E fixture"],
      // …and on a light surface.
      [{ background: "#ffffff", accent: "#5563e8", text: "#e8e8e8" }, 1.23, "light"],
      // The same surface axis as above, taken from the other side: 1.50:1 on
      // --bg-app and 1.61:1 on the panel derived from it, so a predicate that
      // measured the panel would leave this user stranded.
      [{ background: "#3d1f6e", accent: "#ff5fa2", text: "#11091e" }, 1.497, "app-vs-panel"],
    ];
    for (const [c, ratio, where] of gone) {
      expect(gearRatio(c), `${where} fixture drifted`).toBeCloseTo(ratio, 2);
      expect(rescued(c), `${where}: no way back to Settings`).toBe(true);
    }
  });

  it("fires for an all-one-colour theme at every point in the RGB cube", () => {
    // The pathological case is not one colour, it is every colour. A rescue
    // that only handled dark backgrounds would pass every named fixture above.
    for (const h of rgbCube(51)) {
      expect(rescued({ background: h, accent: h, text: h }), h).toBe(true);
    }
  });

  it("keys off the gear's own ink, not the accent", () => {
    // Role confusion is the failure this catches: --accent does not touch a
    // ghost icon button, so an invisible accent is not this feature's problem
    // (and hijacking it would restyle the gear on a perfectly readable app).
    const accentGone: CustomTheme = {
      background: "#111113",
      accent: "#111113",
      text: "#ececf1",
    };
    expect(rescued(accentGone)).toBe(false);
    // The mirror image: a loud accent must not mask a text that is gone.
    const textGone: CustomTheme = {
      background: "#111113",
      accent: "#ff5fa2",
      text: "#111113",
    };
    expect(rescued(textGone)).toBe(true);
  });

  it("produces a genuinely visible control wherever it fires", () => {
    // What a fired rescue promises is the GLYPH: --safe-text-1 on
    // --safe-raised, one of two fixed pairs, so the number below cannot be
    // moved by any pick. The chip around it may coincide with the page (a user
    // is free to pick exactly #1d1d21) — that is accepted, and it is why the
    // guarantee is stated on the ink and not on the fill.
    const worst = [
      ...PATHOLOGICAL,
      ...rgbCube(51).map((h) => ({ background: h, accent: h, text: h })),
    ];
    for (const c of worst) {
      expect(rescued(c), c.background).toBe(true);
      // Body-text AA, three times the WCAG floor the gear actually has to meet.
      expect(rescuedGlyphRatio(c), c.background).toBeGreaterThanOrEqual(4.5);
    }
    // The two numbers those cases collapse to, pinned so a retune of
    // SAFE_APPEARANCE cannot quietly weaken the promise.
    expect(contrastRatioHex(SAFE_APPEARANCE.dark["--safe-text-1"], SAFE_APPEARANCE.dark["--safe-raised"]))
      .toBeCloseTo(14.27, 1);
    expect(contrastRatioHex(SAFE_APPEARANCE.light["--safe-text-1"], SAFE_APPEARANCE.light["--safe-raised"]))
      .toBeCloseTo(17.15, 1);
    // The chip's edge, which is what makes it read as a button rather than a
    // floating glyph, against the fill it is drawn on.
    for (const dir of ["dark", "light"] as const) {
      const p = SAFE_APPEARANCE[dir];
      expect(channelDistance(p["--safe-border-strong"], p["--safe-raised"]), dir).toBeGreaterThan(6);
      expect(channelDistance(p["--safe-hover"], p["--safe-raised"]), `${dir} hover`).toBeGreaterThan(3);
    }
  });
});

/* ================================================================== */
/* Session lifetime: the autosaver, and settings persistence          */
/* ================================================================== */

/**
 * A stand-in for the two globals `session.ts` reaches for.
 *
 * `vite.config.ts` runs these in `environment: "node"`, so there is no DOM:
 * `applyTheme` needs a root element to write dataset and style onto, and
 * `ProjectSession` schedules its debounce and its autosave interval through
 * `window`. The timer members DELEGATE at call time rather than capturing the
 * function, so vitest's fake timers — installed per test below — are what
 * actually runs.
 */
function installGlobalStubs(): void {
  const root = {
    dataset: {} as Record<string, string>,
    style: { setProperty: () => {}, removeProperty: () => {} },
  };
  vi.stubGlobal("document", { documentElement: root });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    setTimeout: (fn: () => void, ms?: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (id?: number) => globalThis.clearTimeout(id),
    setInterval: (fn: () => void, ms?: number) => globalThis.setInterval(fn, ms),
    clearInterval: (id?: number) => globalThis.clearInterval(id),
  });
}

/** Only the timers, so the microtask queue (and therefore `Store`'s batched
 *  notifications) keeps running normally, and `touchModified`'s `Date` stays
 *  real. */
function fakeTimerOptions(): Parameters<typeof vi.useFakeTimers>[0] {
  return { toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] };
}

const PROJECT_PATH = "C:\\Users\\adirh\\Videos\\Taroting\\cut.trt";

/** One full autosave period at the shipped default. */
const TICK_MS = DEFAULT_SETTINGS.autosaveSeconds * 1000;

/**
 * The data loss this block exists for: an edit made while an autosave was
 * already writing, on a session that is then torn down before that write
 * returns. Every exit from the editor — Back, Ctrl+W, the Settings gear, an OS
 * open-path — goes through `dispose()`, so this is not an exotic path.
 *
 * `save()` used to return the moment it saw a write in flight, having only
 * recorded that a follow-up was owed. `dispose()` awaited that instant
 * resolution and set `disposed`, and the follow-up then short-circuited on
 * `disposed` and never wrote. The suite could not see it because nothing else
 * in the app depends on what `save()`'s promise MEANS.
 */
describe("autosave while a write is already in flight", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** A writer whose FIRST call blocks until released, recording the project
   *  name of everything that actually reaches disk. */
  function blockingWriter(): { written: string[]; release: () => void } {
    const written: string[] = [];
    let release!: () => void;
    const firstReturns = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    vi.spyOn(ipc, "saveProject").mockImplementation(async (_path, project) => {
      written.push(project.name);
      if (first) {
        first = false;
        await firstReturns;
      }
      return { modifiedAt: project.modifiedAt };
    });
    return { written, release };
  }

  it("writes an edit made mid-write even when the editor is left immediately after", async () => {
    const { written, release } = blockingWriter();
    const session = new ProjectSession(PROJECT_PATH, createProject("start"));

    session.commit((p) => ({ ...p, name: "first edit" }));
    const autosave = session.save(); // the write that is now in flight
    session.commit((p) => ({ ...p, name: "second edit" }));

    const leaving = session.dispose(); // Back / Ctrl+W / the Settings gear
    release();
    await leaving;
    await autosave;

    expect(written).toEqual(["first edit", "second edit"]);
    expect(session.saveState.get()).toBe("saved");
  });

  it("resolves a coalesced save only once the edits it carries are on disk", async () => {
    const { written, release } = blockingWriter();
    const session = new ProjectSession(PROJECT_PATH, createProject("start"));

    session.commit((p) => ({ ...p, name: "first edit" }));
    const autosave = session.save();
    session.commit((p) => ({ ...p, name: "second edit" }));

    // The contract dispose() leans on: this promise is "my state is on disk",
    // not "somebody noted that it should be".
    let settled = false;
    const coalesced = session.save().then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(written).toEqual(["first edit"]);

    release();
    await coalesced;
    expect(written).toEqual(["first edit", "second edit"]);

    await autosave;
    session.discard();
  });
});

/**
 * A failed write leaves `saveState` at "error", never at "dirty" — so the
 * interval's dirty check alone meant nothing ever tried again while the editor
 * sat idle. The "Save failed" badge showed, so this was never silent, but a
 * transient cause could not clear itself: only a fresh edit or leaving the
 * editor would attempt another write.
 */
describe("autosave after a failed write", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retries on its own, with no edit and no navigation", async () => {
    let attempts = 0;
    vi.spyOn(ipc, "saveProject").mockImplementation(async (_path, project) => {
      attempts++;
      if (attempts === 1) throw new Error("the file was locked");
      return { modifiedAt: project.modifiedAt };
    });

    const session = new ProjectSession(PROJECT_PATH, createProject("cut"));
    await session.save();
    expect(session.saveState.get()).toBe("error");
    expect(attempts).toBe(1);

    // One autosave period passes. The user does nothing at all.
    await vi.advanceTimersByTimeAsync(TICK_MS);

    expect(attempts).toBe(2);
    expect(session.saveState.get()).toBe("saved");
    session.discard();
  });

  it("backs off instead of retrying every tick while the cause persists", async () => {
    const saveProject = vi
      .spyOn(ipc, "saveProject")
      .mockRejectedValue(new Error("the drive is gone"));

    const session = new ProjectSession(PROJECT_PATH, createProject("cut"));
    await session.save(); // attempt 1
    await vi.advanceTimersByTimeAsync(TICK_MS * 20);

    // Retries land on ticks 1, 3, 7 and 15 — the doubling backoff — never on
    // all twenty. Each attempt re-stamps modifiedAt and notifies every project
    // subscriber, so an every-tick retry against a dead destination would be a
    // re-render loop for as long as the editor stays open.
    expect(saveProject).toHaveBeenCalledTimes(5);
    expect(session.saveState.get()).toBe("error");
    session.discard();
  });
});

/**
 * The third settings data loss, and the only one that needs no failure at all
 * to happen: two preference changes landing in the same frame.
 *
 * `updateSettings` merges its patch onto the store and then AWAITS the write.
 * Two calls therefore used to overlap — both merged, both handed the backend
 * their own snapshot, and whichever `save_settings` finished LAST decided the
 * file. The first call's snapshot was taken before the second patch existed, so
 * a first write that happened to be the slower one silently un-saved the second
 * preference. Nothing reports it: both promises resolve, both switches stay
 * flipped on screen, and the loss only shows up on the next launch.
 *
 * Reachable from ordinary use — the Appearance card commits a colour and a
 * theme together, and a switch toggled while a previous write is still out is a
 * single unlucky double-click.
 */
describe("two settings writes landing in the same frame", () => {
  beforeEach(() => {
    installGlobalStubs();
    // The store is module state shared with every other block in this file.
    settingsStore.set(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Let every already-queued microtask run. A macrotask hop rather than a
   *  counted number of `Promise.resolve()`s: the write chain is several `then`
   *  hops deep and a counted flush is a fixture that rots the moment one is
   *  added. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  /**
   * A `save_settings` that blocks until released, recording what it was HANDED
   * (call order) and, separately, what actually reached the file (completion
   * order — the last entry is what a later launch would read back).
   */
  function gatedWriter(): {
    started: Settings[];
    landed: Settings[];
    gates: Array<() => void>;
    peakInFlight: () => number;
  } {
    const started: Settings[] = [];
    const landed: Settings[] = [];
    const gates: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    vi.spyOn(ipc, "saveSettings").mockImplementation(async (s) => {
      started.push(s);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => gates.push(resolve));
      inFlight--;
      landed.push(s);
    });
    return { started, landed, gates, peakInFlight: () => peak };
  }

  /** Boot from a real stored file, so `settingsVerified` is true and no write
   *  takes the reconcile path — this block is about the writes themselves. */
  async function bootVerified(): Promise<void> {
    vi.spyOn(ipc, "readSettings").mockResolvedValue({
      status: "ok",
      settings: DEFAULT_SETTINGS,
      recovered: false,
    });
    await initSettings();
  }

  it("never has two writes in flight at once", async () => {
    const w = gatedWriter();
    await bootVerified();

    const first = updateSettings({ cacheLimitMB: 4096 });
    const second = updateSettings({ autosaveSeconds: 17 });
    await settle();

    // The second call has already merged and painted — only its DISK write is
    // waiting its turn, which is the whole point: queueing the store as well
    // would stall the UI behind an IPC round trip.
    expect(w.started).toHaveLength(1);
    expect(settingsStore.get().autosaveSeconds).toBe(17);
    expect(settingsStore.get().cacheLimitMB).toBe(4096);

    w.gates[0]!();
    await settle();
    expect(w.started).toHaveLength(2);

    w.gates[1]!();
    await Promise.all([first, second]);
    expect(w.peakInFlight()).toBe(1);
  });

  it("lands both patches on disk whatever order the backend finishes in", async () => {
    const w = gatedWriter();
    await bootVerified();

    const first = updateSettings({ cacheLimitMB: 4096 });
    const second = updateSettings({ autosaveSeconds: 17 });

    // Released NEWEST FIRST, deliberately. A backend under load finishes writes
    // in whatever order it likes, and that is exactly the case the old code lost
    // a preference in: the slower first write, carrying a snapshot taken before
    // the second patch existed, landed last and overwrote it.
    for (;;) {
      await settle();
      const gate = w.gates.pop();
      if (!gate) break;
      gate();
    }
    await Promise.all([first, second]);

    const onDisk = w.landed[w.landed.length - 1]!;
    expect(onDisk.cacheLimitMB).toBe(4096);
    expect(onDisk.autosaveSeconds).toBe(17);
    // And every write in the burst carried the merged state, not just the last
    // one — so a burst interrupted halfway still leaves a coherent file.
    for (const s of w.landed) {
      expect(s.cacheLimitMB).toBe(4096);
      expect(s.autosaveSeconds).toBe(17);
    }
  });

  it("reports a failed write to its own caller without blocking the next one", async () => {
    const saveSettings = vi
      .spyOn(ipc, "saveSettings")
      .mockRejectedValueOnce(new Error("the file was locked"))
      .mockResolvedValue(undefined);
    await bootVerified();

    // The queue must not become a way for one transient failure to swallow
    // every preference change for the rest of the session.
    await expect(updateSettings({ cacheLimitMB: 4096 })).rejects.toThrow(/locked/);
    await updateSettings({ autosaveSeconds: 17 });

    expect(saveSettings).toHaveBeenCalledTimes(2);
    expect(saveSettings.mock.calls[1]![0].cacheLimitMB).toBe(4096);
    expect(saveSettings.mock.calls[1]![0].autosaveSeconds).toBe(17);
  });
});

/**
 * The other data loss: a settings.json that could not be READ at boot, silently
 * replaced by defaults on the very next write.
 *
 * WHY THIS BLOCK WAS REWRITTEN. It used to model "unreadable" as a REJECTING
 * `get_settings` — which is exactly why every case here passed while the real
 * path did not. The backend does not reject: `read_json_with_bak` collapsed both
 * "there is no file yet" and "the file is there but neither it nor its .bak
 * could be read" into `Ok(None)`, so what the app actually meets when a Windows
 * file lock (an antivirus scanner, a sync client) defeats a perfectly intact
 * settings.json is a RESOLUTION — and it walked straight through a guard whose
 * only trigger was a throw. `initSettings` reported `{ok:true,
 * source:"defaults"}`, main.ts showed no toast, and `reconcileSettings` marked
 * itself verified and let `{...DEFAULTS, ...patch}` go over the user's file.
 *
 * So the unreadable cases below are modelled as `ipc.readSettings` RESOLVING
 * `{ status: "unreadable" }`. The rejection is kept, but as its own separate
 * case: the command can still fail on its own terms (an unresolvable data
 * directory, a dead IPC bridge), and that is a different question from what the
 * file on disk is.
 */
describe("settings that could not be read at start-up", () => {
  beforeEach(() => {
    installGlobalStubs();
    // The store is module state shared with every other block in this file.
    settingsStore.set(DEFAULT_SETTINGS);
    // initSettings reports a failed read here too; keep it out of the output.
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /* ---- the file is there, and unreadable (the path that used to be silent) ---- */

  it("reports a present-but-unreadable file instead of coming up as a fresh install", async () => {
    vi.spyOn(ipc, "readSettings").mockResolvedValue({ status: "unreadable" });

    const load = await initSettings();
    // NOT {ok:true, source:"defaults"} — that is what made main.ts stay quiet
    // while every preference on screen was a lie.
    expect(load.ok).toBe(false);
    // …and still reachable from a screen mounted later, which is exactly the
    // screen a user opens when their preferences look wrong.
    expect(settingsLoadFailure()).toMatch(/settings\.json is on disk/);
  });

  it("refuses to overwrite a settings file it could not read", async () => {
    vi.spyOn(ipc, "readSettings").mockResolvedValue({ status: "unreadable" });
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    await initSettings();
    await expect(updateSettings({ defaultExportDir: "D:\\Exports" })).rejects.toThrow(
      /could not be read/,
    );

    expect(saveSettings).not.toHaveBeenCalled();
    // Nothing was painted either: the optimistic store write is skipped on the
    // one path where the optimism would be a lie.
    expect(settingsStore.get().defaultExportDir).toBeNull();
  });

  it("does not mark itself verified, so the next write asks about the file again", async () => {
    const stored: Settings = { ...DEFAULT_SETTINGS, defaultExportDir: "D:\\Exports" };
    const readSettings = vi
      .spyOn(ipc, "readSettings")
      .mockResolvedValueOnce({ status: "unreadable" }) // boot
      .mockResolvedValueOnce({ status: "unreadable" }) // still locked
      .mockResolvedValueOnce({ status: "ok", settings: stored, recovered: false }); // the lock cleared
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    await initSettings();
    await expect(updateSettings({ proxyMedia: false })).rejects.toThrow(/nothing was written/);
    // Refusing is only half of it. Marking the session verified on the way out
    // would let this second write go straight through — over the same file.
    await updateSettings({ proxyMedia: false });

    expect(readSettings).toHaveBeenCalledTimes(3);
    expect(saveSettings).toHaveBeenCalledTimes(1);
    // …and the write that finally landed carried the recovered value, not a
    // default, which is only possible because the re-read happened.
    expect(saveSettings.mock.calls[0]![0].defaultExportDir).toBe("D:\\Exports");
  });

  it("refuses when a file appears between boot and the first write", async () => {
    vi.spyOn(ipc, "readSettings")
      .mockResolvedValueOnce({ status: "absent" }) // a genuine-looking first run…
      .mockResolvedValueOnce({ status: "unreadable" }); // …but there IS one now
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    expect(await initSettings()).toEqual({ ok: true, source: "defaults", recovered: false });
    await expect(updateSettings({ proxyMedia: false })).rejects.toThrow(/nothing was written/);

    expect(saveSettings).not.toHaveBeenCalled();
    // A boot that saw nothing recorded no failure; the reconcile did.
    expect(settingsLoadFailure()).toMatch(/settings\.json is on disk/);
  });

  it("merges the next change onto the real file once a read finally succeeds", async () => {
    const stored: Settings = {
      ...DEFAULT_SETTINGS,
      defaultExportDir: "D:\\Exports",
      shortcuts: { ...DEFAULT_SHORTCUTS, split: "Q" },
    };
    vi.spyOn(ipc, "readSettings")
      .mockResolvedValueOnce({ status: "unreadable" })
      .mockResolvedValueOnce({ status: "ok", settings: stored, recovered: false });
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    expect((await initSettings()).ok).toBe(false);
    await updateSettings({ hardwareAccel: false });

    const written = saveSettings.mock.calls[0]![0];
    expect(written.hardwareAccel).toBe(false);
    // The two values the old code destroyed: a configured export folder became
    // null, and a rebound shortcut went back to its stock chord.
    expect(written.defaultExportDir).toBe("D:\\Exports");
    expect(written.shortcuts.split).toBe("Q");
  });

  /* ---- the command itself failing: a different question, kept separate ---- */

  it("reports a rejecting get_settings too", async () => {
    vi.spyOn(ipc, "readSettings").mockRejectedValue(new Error("the file is in use"));

    expect(await initSettings()).toEqual({ ok: false, error: "the file is in use" });
    expect(settingsLoadFailure()).toBe("the file is in use");
  });

  it("refuses to overwrite when the call fails at boot and fails again", async () => {
    vi.spyOn(ipc, "readSettings").mockRejectedValue(new Error("the file is in use"));
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    await initSettings();
    await expect(updateSettings({ defaultExportDir: "D:\\Exports" })).rejects.toThrow(
      /could not be read/,
    );

    expect(saveSettings).not.toHaveBeenCalled();
    expect(settingsStore.get().defaultExportDir).toBeNull();
  });

  /* ---- and the states that must stay permissive ---- */

  it("re-reads before the first write when start-up found nothing at all", async () => {
    const stored: Settings = { ...DEFAULT_SETTINGS, monitorVolume: 0.25 };
    const readSettings = vi
      .spyOn(ipc, "readSettings")
      .mockResolvedValueOnce({ status: "absent" })
      .mockResolvedValueOnce({ status: "ok", settings: stored, recovered: false });
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    expect(await initSettings()).toEqual({ ok: true, source: "defaults", recovered: false });
    await updateSettings({ proxyMedia: false });

    expect(readSettings).toHaveBeenCalledTimes(2);
    const written = saveSettings.mock.calls[0]![0];
    expect(written.monitorVolume).toBe(0.25);
    expect(written.proxyMedia).toBe(false);
  });

  it("still saves on a genuine first run, and re-reads only once", async () => {
    const readSettings = vi.spyOn(ipc, "readSettings").mockResolvedValue({ status: "absent" });
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    await initSettings();
    await updateSettings({ proxyMedia: false });
    await updateSettings({ hardwareAccel: false });

    expect(saveSettings).toHaveBeenCalledTimes(2);
    // Boot plus one reconcile — the gate must not turn every preference change
    // into a disk round trip.
    expect(readSettings).toHaveBeenCalledTimes(2);
    expect(saveSettings.mock.calls[1]![0].proxyMedia).toBe(false);
  });

  it("costs nothing extra when start-up read the file", async () => {
    const readSettings = vi
      .spyOn(ipc, "readSettings")
      .mockResolvedValue({ status: "ok", settings: { ...DEFAULT_SETTINGS, cacheLimitMB: 4096 }, recovered: false });
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);

    expect(await initSettings()).toEqual({ ok: true, source: "disk", recovered: false });
    expect(settingsLoadFailure()).toBeNull();
    await updateSettings({ proxyMedia: false });

    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(saveSettings.mock.calls[0]![0].cacheLimitMB).toBe(4096);
  });

  it("says so when the settings came back from the .bak", async () => {
    const stored: Settings = { ...DEFAULT_SETTINGS, cacheLimitMB: 4096 };
    vi.spyOn(ipc, "readSettings").mockResolvedValue({
      status: "ok",
      settings: stored,
      recovered: true,
    });

    // Nothing is missing and nothing needs doing — but settings.json itself was
    // corrupt and a backup supplied these, which main.ts turns into a toast
    // rather than letting the repair happen invisibly.
    expect(await initSettings()).toEqual({ ok: true, source: "disk", recovered: true });
    expect(settingsStore.get().cacheLimitMB).toBe(4096);
    expect(settingsLoadFailure()).toBeNull();
  });
});

/**
 * The wire shape itself. `normalizeSettingsRead` is the ONE place that knows how
 * `get_settings` answers, so it is the one place a backend change can silently
 * re-collapse the three states into two — which is the bug this whole block
 * exists to keep closed.
 */
describe("normalizeSettingsRead", () => {
  it("reads the three payloads settings.rs actually serialises", () => {
    // Asserted against the LITERAL objects, copied from the serialization test
    // in src-tauri/src/settings.rs — not against the TS type, which would agree
    // with itself while the wire drifted. A rename on either side fails here.
    expect(
      normalizeSettingsRead({ status: "ok", settings: { theme: "dark" }, recovered: true }),
    ).toEqual({ status: "ok", settings: { theme: "dark" }, recovered: true });
    expect(normalizeSettingsRead({ status: "absent", settings: null, recovered: false })).toEqual({
      status: "absent",
    });
    expect(
      normalizeSettingsRead({ status: "unreadable", settings: null, recovered: false }),
    ).toEqual({ status: "unreadable" });
  });

  it("keeps the settings usable end to end", () => {
    const read = normalizeSettingsRead({
      status: "ok",
      settings: { schema: 1, theme: "light", cacheLimitMB: 4096 },
      recovered: false,
    });
    expect(sanitizeSettings(read.status === "ok" ? read.settings : null).theme).toBe("light");
  });

  /**
   * The fail-safe half, and the reason this function exists at all.
   *
   * The tempting fallback — "an object I don't recognise must be the settings" —
   * is how the bug comes back wearing a fix: the real `unreadable` payload would
   * be read AS settings, `sanitizeSettings` would turn `{status, settings,
   * recovered}` into pure defaults, boot would report a clean read, and the
   * overwrite guard would never fire again. Anything not positively recognised
   * therefore lands on the one state that refuses to write.
   */
  it("treats anything it does not recognise as unreadable", () => {
    for (const raw of [
      null,
      undefined,
      42,
      "unreadable",
      {},
      { status: "nonsense" },
      { status: "OK", settings: { theme: "dark" } }, // wrong case
      { state: "parsed", value: { theme: "dark" } }, // a shape that was never shipped
      { schema: 1, theme: "dark" }, // the settings alone, with no envelope
      // …and the contradiction the Rust type forbids: "ok" with nothing in it.
      { status: "ok", settings: null, recovered: false },
    ]) {
      expect(normalizeSettingsRead(raw)).toEqual({ status: "unreadable" });
    }
  });

  it("defaults recovered to false rather than trusting a missing flag", () => {
    expect(normalizeSettingsRead({ status: "ok", settings: { theme: "dark" } })).toEqual({
      status: "ok",
      settings: { theme: "dark" },
      recovered: false,
    });
  });
});

/**
 * `Store` is the shared primitive under every screen, so one subscriber's bug
 * used to become every later subscriber's bug: the notify loop had no
 * per-listener guard, and `prevNotified` is advanced before it runs, so a throw
 * both aborted the delivery and made that value unreachable for good. A throw
 * in the Settings re-render stopped the editor re-binding its shortcuts, with
 * nothing anywhere to say so.
 */
describe("Store notifications when a subscriber throws", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("still notifies every other subscriber, and reports the failure", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(0);
    const seen: string[] = [];

    store.subscribe((n) => seen.push(`first:${n}`));
    store.subscribe(() => {
      throw new Error("the Settings re-render blew up");
    });
    store.subscribe((n) => seen.push(`third:${n}`));

    store.set(1);
    await Promise.resolve();

    expect(seen).toEqual(["first:1", "third:1"]);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("does not silence a later subscriber permanently", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store(0);
    const seen: number[] = [];

    store.subscribe(() => {
      throw new Error("the Settings re-render blew up");
    });
    store.subscribe((n) => seen.push(n));

    store.set(1);
    await Promise.resolve();
    store.set(2);
    await Promise.resolve();

    // Under the old loop this subscriber saw neither value, and never would.
    expect(seen).toEqual([1, 2]);
  });

  it("keeps going when several subscribers throw", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new Store("a");
    const seen: string[] = [];

    store.subscribe(() => {
      throw new Error("first failure");
    });
    store.subscribe((s) => seen.push(`middle:${s}`));
    store.subscribe(() => {
      throw new Error("second failure");
    });
    store.subscribe((s) => seen.push(`last:${s}`));

    store.set("b");
    await Promise.resolve();

    expect(seen).toEqual(["middle:b", "last:b"]);
    expect(errors).toHaveBeenCalledTimes(2);
  });
});

/* ============================================================================
 * The shortcut map across an upgrade.
 *
 * 0.9 adds five editor/viewer actions and the image editor's fourteen. Every
 * settings.json written by 0.8.x names the 22 it knew about and none of these,
 * so what the new ones get on first read is decided here — and a new default
 * must never take a chord the user already put somewhere else on the same
 * screen.
 * ==========================================================================*/

/** The image editor's own actions: image mode only (ACTION_MODES). */
const IMAGE_ACTIONS_090 = [
  "imgSelect",
  "imgPen",
  "imgPencil",
  "imgMarker",
  "imgEraser",
  "imgShape",
  "imgRuler",
  "imgSizeDown",
  "imgSizeUp",
  "imgZoomIn",
  "imgZoomOut",
  "imgZoomFit",
  "imgZoom100",
  "imgPanHold",
] as const;
const ADDED_IN_090 = [
  "redoAlt",
  "prevFile",
  "nextFile",
  "seekBack",
  "seekFwd",
  ...IMAGE_ACTIONS_090,
] as const;

/** The PDF editor's actions and Find, new in 0.9.3. */
const ADDED_IN_093 = ["pdfHighlight", "pdfText", "pdfWhiteout", "pdfFillForms", "find", "duplicate"] as const;

/** The PDF editor's and the image editor's two panel toggles, new in 0.9.4. */
const ADDED_IN_094 = ["pdfPages", "pdfProperties", "imageLayers", "imageProperties"] as const;

/** The image editor's Text tool, new in 0.9.5. */
const ADDED_IN_095 = ["imgText"] as const;

/** Close gaps, the video editor's two panel toggles and the PDF editor's
 *  Cut out tool, new in 0.9.6. */
const ADDED_IN_096 = ["closeGaps", "editorMedia", "editorProperties", "pdfCutOut"] as const;

/** A shortcut map exactly as a 0.8.1 settings.json stores it. */
function shortcuts081(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const m: Record<string, unknown> = { ...DEFAULT_SHORTCUTS };
  for (const a of [...ADDED_IN_090, ...ADDED_IN_093, ...ADDED_IN_094, ...ADDED_IN_095, ...ADDED_IN_096]) delete m[a];
  return { ...m, ...overrides };
}

/** A shortcut map exactly as a 0.9.3 settings.json stores it. */
function shortcuts093(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const m: Record<string, unknown> = { ...DEFAULT_SHORTCUTS };
  for (const a of [...ADDED_IN_094, ...ADDED_IN_095, ...ADDED_IN_096]) delete m[a];
  return { ...m, ...overrides };
}

/** A shortcut map exactly as a 0.9.4 settings.json stores it. */
function shortcuts094(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const m: Record<string, unknown> = { ...DEFAULT_SHORTCUTS };
  for (const a of [...ADDED_IN_095, ...ADDED_IN_096]) delete m[a];
  return { ...m, ...overrides };
}

/** A shortcut map exactly as a 0.9.5 settings.json stores it. */
function shortcuts095(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const m: Record<string, unknown> = { ...DEFAULT_SHORTCUTS };
  for (const a of ADDED_IN_096) delete m[a];
  return { ...m, ...overrides };
}

describe("sanitizeShortcuts", () => {
  it("gives the new actions their defaults when nothing of the user's is in the way", () => {
    expect(Object.keys(shortcuts081())).toHaveLength(22);
    // stepFwd/stepBack/jumpFwd/jumpBack are STORED on the very chords the
    // viewer's new actions default to — but they are editor-only, so nothing
    // on the viewer is taken.
    expect(sanitizeShortcuts(shortcuts081())).toEqual(DEFAULT_SHORTCUTS);
  });

  it("leaves a new action unbound rather than steal the user's chord", () => {
    for (const mine of ["Ctrl+Y", "ctrl + y"]) {
      const out = sanitizeShortcuts(shortcuts081({ toggleLoop: mine }));
      expect(out.redoAlt, mine).toBe("");
      expect(out.toggleLoop, mine).toBe(mine); // a stored string is never rewritten
      expect(out.prevFile, mine).toBe(DEFAULT_SHORTCUTS.prevFile);
    }
  });

  it("only protects a chord on a screen the new action shares", () => {
    // fullscreen lives on the editor AND the viewer; nextFile is viewer-only.
    const out = sanitizeShortcuts(shortcuts081({ fullscreen: "ArrowRight" }));
    expect(out.nextFile).toBe("");
    expect(out.prevFile).toBe("ArrowLeft");
    // The user's own editor clash is left exactly as they made it, and the
    // Shortcuts card is what tells them about it.
    expect(out.fullscreen).toBe("ArrowRight");
    expect(out.stepFwd).toBe("ArrowRight");
    expect(findConflicts(out)).toEqual([
      { chord: "ArrowRight", mode: "editor", actions: ["stepFwd", "fullscreen"] },
    ]);
  });

  it("gives the image tools their defaults unless the chord is the user's on the image screen", () => {
    // copy and delete live on the image screen too: a user who put V on copy
    // keeps it there, and the select tool waits, unbound, for them to choose.
    const shared = sanitizeShortcuts(shortcuts081({ copy: "V", delete: "e" }));
    expect(shared.copy).toBe("V");
    expect(shared.delete).toBe("e");
    expect(shared.imgSelect).toBe("");
    expect(shared.imgEraser).toBe("");
    expect(shared.imgPen).toBe(DEFAULT_SHORTCUTS.imgPen);
    // split and toggleLoop never reach the image screen, so their chords take
    // nothing from it: the same letters stay the image tools' defaults.
    const timelineOnly = sanitizeShortcuts(shortcuts081({ split: "V", toggleLoop: "Ctrl+=" }));
    expect(timelineOnly.imgSelect).toBe("V");
    expect(timelineOnly.imgZoomIn).toBe("Ctrl+=");
    expect(findConflicts(timelineOnly)).toEqual([]);
  });

  it("never unbinds a chord the user set for the new action themselves", () => {
    const out = sanitizeShortcuts(shortcuts081({ toggleLoop: "Ctrl+Y", redoAlt: "Ctrl+Y" }));
    expect(out.redoAlt).toBe("Ctrl+Y");
    expect(out.toggleLoop).toBe("Ctrl+Y");
    // "" is a binding too: the user cleared it, and it stays cleared.
    expect(sanitizeShortcuts(shortcuts081({ redoAlt: "" })).redoAlt).toBe("");
  });

  it("does not let a non-string entry hold a chord", () => {
    const out = sanitizeShortcuts(shortcuts081({ toggleLoop: 7, fullscreen: null }));
    expect(out.toggleLoop).toBe(DEFAULT_SHORTCUTS.toggleLoop);
    expect(out.redoAlt).toBe("Ctrl+Y");
    expect(out.fullscreen).toBe(DEFAULT_SHORTCUTS.fullscreen);
  });

  it("returns a fresh copy of the defaults for a non-object", () => {
    for (const raw of [null, undefined, 0, "", "Ctrl+Y", true, []]) {
      const out = sanitizeShortcuts(raw);
      expect(out).toEqual(DEFAULT_SHORTCUTS);
      expect(out).not.toBe(DEFAULT_SHORTCUTS);
    }
  });

  it("0.9.4's panel toggles: F4 / Shift+F4 from a 0.9.3 map, unless a PDF-screen action of the user's holds the chord", () => {
    expect(Object.keys(shortcuts093())).toHaveLength(Object.keys(DEFAULT_SHORTCUTS).length - (ADDED_IN_094.length + ADDED_IN_095.length + ADDED_IN_096.length));
    const fresh = sanitizeShortcuts(shortcuts093());
    expect(fresh.pdfPages).toBe("F4");
    expect(fresh.pdfProperties).toBe("Shift+F4");
    // find and duplicate live on the PDF screen: the user's chords stay theirs
    // and the toggles wait, unbound. Different cases and spacing, one chord.
    const taken = sanitizeShortcuts(shortcuts093({ find: "f4", duplicate: "shift + F4" }));
    expect(taken.find).toBe("f4");
    expect(taken.duplicate).toBe("shift + F4");
    expect(taken.pdfPages).toBe("");
    expect(taken.pdfProperties).toBe("");
    // Only one taken: the other toggle keeps its default.
    const one = sanitizeShortcuts(shortcuts093({ undo: "Shift+F4" }));
    expect(one.pdfProperties).toBe("");
    expect(one.pdfPages).toBe("F4");
    // split and fullscreen never reach the PDF screen: nothing is taken there.
    const elsewhere = sanitizeShortcuts(shortcuts093({ split: "F4", fullscreen: "Shift+F4" }));
    expect(elsewhere.pdfPages).toBe("F4");
    expect(elsewhere.pdfProperties).toBe("Shift+F4");
    expect(findConflicts(elsewhere)).toEqual([]);
  });

  it("0.9.4's image panel toggles: F4 / Shift+F4 from a 0.9.3 map, unless an image-screen action of the user's holds the chord", () => {
    const fresh = sanitizeShortcuts(shortcuts093());
    expect(fresh.imageLayers).toBe("F4");
    expect(fresh.imageProperties).toBe("Shift+F4");
    // The same chords as the PDF pair, on another screen: not a conflict.
    expect(findConflicts(fresh)).toEqual([]);
    expect(findConflicts(DEFAULT_SHORTCUTS)).toEqual([]);
    // imgPen and copy live on the image screen: the user's chords stay theirs
    // and the toggles wait, unbound. Different cases and spacing, one chord.
    const taken = sanitizeShortcuts(shortcuts093({ imgPen: "f4", copy: "shift + F4" }));
    expect(taken.imgPen).toBe("f4");
    expect(taken.copy).toBe("shift + F4");
    expect(taken.imageLayers).toBe("");
    expect(taken.imageProperties).toBe("");
    // Only one taken: the other toggle keeps its default.
    const one = sanitizeShortcuts(shortcuts093({ undo: "Shift+F4" }));
    expect(one.imageProperties).toBe("");
    expect(one.imageLayers).toBe("F4");
    // find and duplicate never reach the image screen (they are the PDF
    // pair's blockers, not these): the image toggles keep their defaults
    // while the PDF ones wait.
    const pdfOnly = sanitizeShortcuts(shortcuts093({ find: "F4", duplicate: "Shift+F4" }));
    expect(pdfOnly.imageLayers).toBe("F4");
    expect(pdfOnly.imageProperties).toBe("Shift+F4");
    expect(pdfOnly.pdfPages).toBe("");
    expect(pdfOnly.pdfProperties).toBe("");
    expect(findConflicts(pdfOnly)).toEqual([]);
    // A user who moved the PDF toggles stored them as strings; the image
    // pair's F4 / Shift+F4 do not touch them.
    const moved = sanitizeShortcuts(shortcuts093({ pdfPages: "F6", pdfProperties: "F7" }));
    expect(moved.imageLayers).toBe("F4");
    expect(moved.pdfPages).toBe("F6");
  });

  it("the image panel toggles are bound only on the image screen", () => {
    expect(ACTION_MODES.imageLayers).toEqual(["image"]);
    expect(ACTION_MODES.imageProperties).toEqual(["image"]);
    // A user's own F4 on an image action does conflict there (the ruler is
    // on the PDF screen too, where it meets the PDF pair's F4).
    const clash = { ...DEFAULT_SHORTCUTS, imgRuler: "F4" };
    expect(findConflicts(clash)).toEqual([
      { chord: "F4", mode: "image", actions: ["imgRuler", "imageLayers"] },
      { chord: "F4", mode: "pdf", actions: ["imgRuler", "pdfPages"] },
    ]);
  });

  it("0.9.5's image Text tool: T from a 0.9.4 map, unless an image-screen action of the user's holds it", () => {
    expect(Object.keys(shortcuts094())).toHaveLength(Object.keys(DEFAULT_SHORTCUTS).length - (ADDED_IN_095.length + ADDED_IN_096.length));
    expect(ACTION_MODES.imgText).toEqual(["image"]);
    const fresh = sanitizeShortcuts(shortcuts094());
    expect(fresh.imgText).toBe("T");
    // The PDF editor's Text box keeps the same T on its own screen: no clash.
    expect(fresh.pdfText).toBe("T");
    expect(findConflicts(fresh)).toEqual([]);
    // imgPen lives on the image screen: the user's chord stays theirs and the
    // Text tool waits, unbound. Different case, one chord.
    const taken = sanitizeShortcuts(shortcuts094({ imgPen: "t" }));
    expect(taken.imgPen).toBe("t");
    expect(taken.imgText).toBe("");
    // A user's own T on a PDF-only action does not reach the image screen.
    const pdfOnly = sanitizeShortcuts(shortcuts094({ pdfHighlight: "T", pdfText: "X" }));
    expect(pdfOnly.imgText).toBe("T");
  });

  it("is what sanitizeSettings reads the stored map through", () => {
    const s = sanitizeSettings({ shortcuts: shortcuts081({ toggleLoop: "Ctrl+Y" }) });
    expect(s.shortcuts.redoAlt).toBe("");
    expect(s.shortcuts.toggleLoop).toBe("Ctrl+Y");
  });
});

describe("0.9.6's new shortcuts", () => {
  it("arrive on their defaults from a 0.9.5 map", () => {
    const out = sanitizeShortcuts(shortcuts095());
    expect([out.closeGaps, out.editorMedia, out.editorProperties, out.pdfCutOut]).toEqual(["G", "F4", "Shift+F4", "C"]);
    expect(Object.keys(shortcuts095())).toHaveLength(Object.keys(DEFAULT_SHORTCUTS).length - ADDED_IN_096.length);
    expect([ACTION_MODES.closeGaps, ACTION_MODES.editorMedia, ACTION_MODES.pdfCutOut]).toEqual([["editor"], ["editor"], ["pdf", "image"]]);
    expect(findConflicts(DEFAULT_SHORTCUTS)).toEqual([]);
  });
  it("stay unbound rather than take a chord the user put on an action of the same screen", () => {
    const a = sanitizeShortcuts(shortcuts095({ split: "g", toggleLoop: "F4" }));
    expect([a.closeGaps, a.split, a.editorMedia, a.toggleLoop]).toEqual(["", "g", "", "F4"]);
    const b = sanitizeShortcuts(shortcuts095({ pdfText: "C" }));
    expect([b.pdfCutOut, b.pdfText]).toEqual(["", "C"]);
  });
  it("guard only their own screens", () => {
    const out = sanitizeShortcuts(shortcuts095({ imageLayers: "G" }));
    expect(out.closeGaps).toBe("G");
  });
});

/* ============================================================================
 * ProjectSession: edited, relocate, blockLeave.
 * ==========================================================================*/

const TEMP_PATH = "C:\\Users\\adirh\\AppData\\Local\\Taroting\\tmp-projects\\clip-4f2a.trt";
const DEST_PATH = "C:\\Users\\adirh\\Documents\\Taroting\\Holiday clip.trt";
/** session.ts AUTOSAVE_DEBOUNCE_MS. */
const DEBOUNCE_MS = 500;

describe("ProjectSession.edited", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("stays false through construction, no-op mutations and non-user fixups", () => {
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    expect(s.edited).toBe(false);
    s.replace({ ...s.project, name: "relinked" }, { edit: false });
    expect(s.edited).toBe(false);
    s.commit((p) => p); // same reference: nothing changed
    s.replace(s.project); // likewise
    s.undo(); // nothing to undo
    s.redo(); // nothing to redo
    expect(s.edited).toBe(false);
    s.discard();
  });

  it("turns true on a commit", () => {
    const s = new ProjectSession(TEMP_PATH, createProject("clip"));
    s.commit((p) => ({ ...p, name: "trimmed" }));
    expect(s.edited).toBe(true);
    s.discard();
  });

  it("turns true on a live replace, the default", () => {
    const s = new ProjectSession(TEMP_PATH, createProject("clip"));
    s.replace({ ...s.project, name: "dragged" });
    expect(s.edited).toBe(true);
    s.discard();
  });

  it("turns true when commitFrom records a change", () => {
    const s = new ProjectSession(TEMP_PATH, createProject("clip"));
    const before = s.project;
    s.replace({ ...before, name: "slid" }, { edit: false });
    expect(s.edited).toBe(false);
    s.commitFrom(before);
    expect(s.edited).toBe(true);
    s.discard();
  });

  it("turns true when an undo or a redo applies a step", () => {
    const u = new ProjectSession(TEMP_PATH, createProject("clip"));
    const a = u.project;
    u.replace({ ...a, name: "b" }, { edit: false });
    u.history.push(a);
    expect(u.edited).toBe(false);
    u.undo();
    expect(u.edited).toBe(true);
    u.discard();

    const r = new ProjectSession(TEMP_PATH, createProject("clip"));
    const start = r.project;
    r.history.push(start);
    r.history.undo({ ...start, name: "ahead" }); // leaves one step to redo
    expect(r.edited).toBe(false);
    r.redo();
    expect(r.project.name).toBe("ahead");
    expect(r.edited).toBe(true);
    r.discard();
  });
});

describe("ProjectSession.relocate", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Records [path, project name] for every write, in the order they START.
   *  `gate` holds the n-th write (1-based) until released; `fail` rejects the
   *  n-th write, or every write to a path, with the given error. */
  function recordingWriter(opts: {
    gate?: number;
    fail?: { nth?: number; path?: string; error: Error };
  } = {}): { writes: [string, string][]; release: () => void } {
    const writes: [string, string][] = [];
    let release!: () => void;
    const gated = new Promise<void>((resolve) => {
      release = resolve;
    });
    let n = 0;
    vi.spyOn(ipc, "saveProject").mockImplementation(async (path, project) => {
      const nth = ++n;
      writes.push([path, project.name]);
      if (nth === opts.gate) await gated;
      const f = opts.fail;
      if (f && (f.nth === nth || f.path === path)) throw f.error;
      return { modifiedAt: project.modifiedAt };
    });
    return { writes, release };
  }

  it("writes the current state at the destination and autosaves there from then on", async () => {
    const { writes } = recordingWriter();
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "trimmed" }));

    await s.relocate(DEST_PATH);
    expect(s.path).toBe(DEST_PATH);
    expect(writes).toEqual([[DEST_PATH, "trimmed"]]);
    // relocate moves the file, nothing else: `temp` is the caller's to flip.
    expect(s.temp.get()).toBe(true);

    s.commit((p) => ({ ...p, name: "titled" }));
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(writes).toEqual([
      [DEST_PATH, "trimmed"],
      [DEST_PATH, "titled"],
    ]);
    s.discard();
  });

  it("puts the path back and rethrows the backend's own error when the write fails", async () => {
    const refusal = new Error("Access is denied. (os error 5)");
    const { writes } = recordingWriter({ fail: { path: DEST_PATH, error: refusal } });
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "trimmed" }));

    await expect(s.relocate(DEST_PATH)).rejects.toBe(refusal);
    expect(s.path).toBe(TEMP_PATH);

    // ...and the temp file is re-written, so nothing the user did is lost
    // while they are still in a temporary project.
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    expect(writes).toEqual([
      [DEST_PATH, "trimmed"],
      [TEMP_PATH, "trimmed"],
    ]);
    expect(s.saveState.get()).toBe("saved");
    s.discard();
  });

  it("lets a write already out to the temp file finish, then writes the destination", async () => {
    const { writes, release } = recordingWriter({ gate: 1 });
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "first edit" }));
    const autosave = s.save(); // out to the temp path

    s.commit((p) => ({ ...p, name: "second edit" }));
    const moving = s.relocate(DEST_PATH);
    await Promise.resolve();
    await Promise.resolve();
    // One writer at a time: nothing raced the write in flight.
    expect(writes).toEqual([[TEMP_PATH, "first edit"]]);

    release();
    await moving;
    await autosave;
    expect(writes).toEqual([
      [TEMP_PATH, "first edit"],
      [DEST_PATH, "second edit"],
    ]);
    expect(s.path).toBe(DEST_PATH);
    s.discard();
  });

  it("counts as moved once the destination was written, even if a later autosave fails", async () => {
    // Reverting here would strand a complete copy at the destination, and the
    // next Keep would duplicate it under another name.
    const locked = new Error("The process cannot access the file.");
    const { writes, release } = recordingWriter({ gate: 1, fail: { nth: 2, error: locked } });
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "first edit" }));
    const moving = s.relocate(DEST_PATH);
    s.commit((p) => ({ ...p, name: "second edit" }));
    const followUp = s.save(); // coalesces: one more pass after the first

    release();
    await moving;
    await followUp;
    expect(writes).toEqual([
      [DEST_PATH, "first edit"],
      [DEST_PATH, "second edit"],
    ]);
    expect(s.path).toBe(DEST_PATH);
    expect(s.saveState.get()).toBe("error"); // an ordinary autosave failure, retried there
    s.discard();
  });

  it("fails, and stays put, when the session is discarded before the destination is written", async () => {
    const { writes, release } = recordingWriter({ gate: 1 });
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "first edit" }));
    const autosave = s.save();
    const moving = s.relocate(DEST_PATH);
    s.discard();

    release();
    await expect(moving).rejects.toThrow();
    await autosave;
    // The temp write succeeded, but nothing ever reached the destination —
    // reporting success would hand the caller a path with no file behind it.
    expect(writes).toEqual([[TEMP_PATH, "first edit"]]);
    expect(s.path).toBe(TEMP_PATH);
    // A closed session is not re-armed: no debounce timer outliving it. (Its
    // saveState is "dirty" either way — relocate itself marks the move as owed
    // before the write, and the discarded drain never clears it.)
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a discarded session without writing anything", async () => {
    const { writes } = recordingWriter();
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.discard();
    await expect(s.relocate(DEST_PATH)).rejects.toThrow();
    expect(s.path).toBe(TEMP_PATH);
    expect(writes).toEqual([]);
    // Refused up front: a closed session is not re-armed as having unsaved work.
    expect(s.saveState.get()).toBe("saved");
  });
});

describe("leaving a session that must not be torn down", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    currentSession.set(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("refuses while blockLeave is set, without asking the leave guard", async () => {
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    const guard = vi.fn(async () => true);
    s.leaveGuard = guard;
    s.blockLeave = "An export is running.";
    currentSession.set(s);

    expect(leaveBlockedReason()).toBe("An export is running.");
    expect(await confirmLeaveCurrentSession()).toBe(false);
    expect(guard).not.toHaveBeenCalled();

    // Cleared: the guard is asked again, and its answer is the answer.
    s.blockLeave = null;
    expect(leaveBlockedReason()).toBeNull();
    guard.mockResolvedValueOnce(false);
    expect(await confirmLeaveCurrentSession()).toBe(false);
    guard.mockResolvedValueOnce(true);
    expect(await confirmLeaveCurrentSession()).toBe(true);
    expect(guard).toHaveBeenCalledTimes(2);
    s.discard();
  });

  it("has nothing to refuse with no session open", async () => {
    currentSession.set(null);
    expect(leaveBlockedReason()).toBeNull();
    expect(await confirmLeaveCurrentSession()).toBe(true);
  });
});

describe("settingsWritesSettled", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("resolves once every queued write has landed, and never rejects", async () => {
    vi.spyOn(ipc, "readSettings").mockResolvedValue({
      status: "ok",
      settings: DEFAULT_SETTINGS,
      recovered: false,
    });
    await initSettings();
    const finish: Array<(fail: boolean) => void> = [];
    vi.spyOn(ipc, "saveSettings").mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          finish.push((fail) => (fail ? reject(new Error("the file is in use")) : resolve()));
        }),
    );

    const first = updateSettings({ cacheLimitMB: 4096 }).then(
      () => "saved",
      () => "failed",
    );
    const second = updateSettings({ autosaveSeconds: 17 });
    let settled = false;
    const all = settingsWritesSettled().then(() => {
      settled = true;
    });

    await settle();
    finish[0]!(true); // the first write FAILS
    await settle();
    expect(settled).toBe(false); // the second is still out
    finish[1]!(false);
    await all;
    expect(settled).toBe(true);
    expect(await first).toBe("failed"); // its own caller still hears about it
    await second;
  });
});

/* ============================================================================
 * ProjectSession autosave options: the image editor's idle debounce and
 * holdAutosave. The video editor passes neither, and its autosave must be
 * exactly what it was — the first case pins that side by side.
 * ==========================================================================*/

describe("ProjectSession debounceMs and holdAutosave", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Records the project name of every write that reaches disk. */
  function recordWrites(): string[] {
    const written: string[] = [];
    vi.spyOn(ipc, "saveProject").mockImplementation(async (_path, project) => {
      written.push(project.name);
      return { modifiedAt: project.modifiedAt };
    });
    return written;
  }

  const IDLE_MS = 2500;

  it("an interval tick 300 ms after an edit saves a video session but not an idle-debounced one", async () => {
    const written = recordWrites();
    const video = new ProjectSession(PROJECT_PATH, createProject("video"));
    const image = new ProjectSession(PROJECT_PATH, createProject("image"), { debounceMs: IDLE_MS });

    // The interval is armed by the first edit, and a stream of edits 450 ms
    // apart (a slider drag) keeps both debounces from ever firing — so the
    // tick 300 ms after the last one is the first chance either has to save.
    for (let at = 0; at <= TICK_MS - 300; at += 450) {
      if (at > 0) await vi.advanceTimersByTimeAsync(450);
      video.commit((p) => ({ ...p, name: `video edit ${at}` }));
      image.commit((p) => ({ ...p, name: `image edit ${at}` }));
    }
    expect(written).toEqual([]);
    await vi.advanceTimersByTimeAsync(300); // the interval tick

    // Video: the tick saves the dirty state mid-drag, as it always has.
    expect(written).toEqual(["video edit 2700"]);
    video.discard();
    // Image: still inside its idle wait; the debounce saves it, once, on time.
    await vi.advanceTimersByTimeAsync(IDLE_MS - 300 - 1);
    expect(written).toEqual(["video edit 2700"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(["video edit 2700", "image edit 2700"]);
    image.discard();
  });

  it("defers every autosave while held, then saves once, debounced, on release", async () => {
    const written = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("start"), { debounceMs: IDLE_MS });
    const release = s.holdAutosave();
    s.commit((p) => ({ ...p, name: "mid-stroke" }));

    // Past the debounce and three interval ticks: nothing is written mid-gesture.
    await vi.advanceTimersByTimeAsync(3 * TICK_MS + 1000);
    expect(written).toEqual([]);
    expect(s.saveState.get()).toBe("dirty");

    release();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(written).toEqual([]); // the interval tick in between is not idle yet
    await vi.advanceTimersByTimeAsync(1);
    expect(written).toEqual(["mid-stroke"]);
    s.discard();
  });

  it("counts holds, and a second release of the same hold frees nothing", async () => {
    const written = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("start"), { debounceMs: IDLE_MS });
    const pointer = s.holdAutosave();
    const drag = s.holdAutosave();
    s.commit((p) => ({ ...p, name: "edited" }));

    pointer();
    pointer(); // idempotent: must not release the drag's hold
    await vi.advanceTimersByTimeAsync(2 * TICK_MS + IDLE_MS);
    expect(written).toEqual([]);

    drag();
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(written).toEqual(["edited"]);
    s.discard();
  });

  it("never defers an explicit save or the final flush on dispose", async () => {
    const written = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("start"), { debounceMs: IDLE_MS });
    s.holdAutosave(); // never released: leaving mid-gesture must still flush

    s.commit((p) => ({ ...p, name: "saved by Ctrl+S" }));
    await s.save();
    expect(written).toEqual(["saved by Ctrl+S"]);

    s.commit((p) => ({ ...p, name: "flushed on leave" }));
    await s.dispose();
    expect(written).toEqual(["saved by Ctrl+S", "flushed on leave"]);
  });

  it("a release after the session is closed arms no timer", async () => {
    const written = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("start"), { debounceMs: IDLE_MS });
    const release = s.holdAutosave();
    s.commit((p) => ({ ...p, name: "edited" }));
    await vi.advanceTimersByTimeAsync(IDLE_MS); // the debounce comes due while held
    s.discard();
    expect(vi.getTimerCount()).toBe(0);
    release(); // a pointer-up landing after the editor closed
    // Timers, not writes: a closed session's save() writes nothing anyway, so
    // only the timer count can tell a stray re-armed debounce apart.
    expect(vi.getTimerCount()).toBe(0);
    expect(written).toEqual([]);
  });

  it("treats a debounceMs that is not a finite, non-negative number as absent", async () => {
    const written = recordWrites();
    for (const odd of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      const s = new ProjectSession(PROJECT_PATH, createProject(`odd ${odd}`), { debounceMs: odd });
      s.commit((p) => ({ ...p, name: `saved ${odd}` }));
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS); // the video debounce
      s.discard();
    }
    expect(written).toEqual(["saved NaN", "saved -1", "saved Infinity"]);
  });
});

/**
 * `discarded` — the one thing a disposed session could not tell its owner.
 *
 * `discard()` and `dispose()` both end in the same private `disposed` flag, so
 * the editor tearing a session down had no way to know whether the project
 * lives on (Back, Keep: its media's proxies are wanted by the next open) or is
 * about to be deleted (Discard: nothing will ever reopen it, and a transcode
 * left running for it is pure waste). Each case below goes through the path
 * the other does not, so a getter that read `disposed` fails one of them.
 */
describe("ProjectSession.discarded", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
    vi.spyOn(ipc, "saveProject").mockImplementation(async (_path, project) => ({
      modifiedAt: project.modifiedAt,
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is false on a live session", () => {
    const s = new ProjectSession(PROJECT_PATH, createProject("live"), { temp: true });
    expect(s.discarded).toBe(false);
    s.discard();
  });

  it("turns true on discard, and stays true through the dispose that follows", async () => {
    const s = new ProjectSession(PROJECT_PATH, createProject("thrown away"), { temp: true });
    s.commit((p) => ({ ...p, name: "edited, then discarded" }));
    s.discard();
    expect(s.discarded).toBe(true);
    // The editor's own teardown still runs dispose() after a Discard.
    await s.dispose();
    expect(s.discarded).toBe(true);
  });

  it("stays false when the session is only disposed — the project lives on", async () => {
    const s = new ProjectSession(PROJECT_PATH, createProject("kept"), { temp: true });
    s.commit((p) => ({ ...p, name: "edited, then kept" }));
    await s.dispose();
    expect(s.discarded).toBe(false);
  });
});

/* ======================================================================== */
/* Sessions and settings: the 0.9.1 fixes                                    */
/* ======================================================================== */

// The leave prompt is a modal (no DOM under node). Hoisted, so it also stands
// in for the dynamic import core/app-close makes when a final save fails.
const leavePrompt = vi.hoisted(() => ({ askCloseAnyway: vi.fn() }));
vi.mock("../ui/temp-project", () => ({ askCloseAnyway: leavePrompt.askCloseAnyway }));

describe("cacheLimitMB", () => {
  // The backend reads it as a u64: 1536.5 made serde reject every trim call,
  // and every caller swallowed the error, so the cache grew without bound.
  it("is a whole number of megabytes", () => {
    expect(sanitizeSettings({ cacheLimitMB: 1536.5 }).cacheLimitMB).toBe(1537);
    expect(sanitizeSettings({ cacheLimitMB: "2047.4" }).cacheLimitMB).toBe(2047);
    expect(sanitizeSettings({ cacheLimitMB: 0.2 }).cacheLimitMB).toBe(1);
  });
});

describe("two writes in a session whose boot read found nothing", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // Each write used to run its own re-read. The second one reset the store to
  // the file AFTER the first had merged its patch, so the first preference was
  // missing from every write that followed. The values differ from the
  // defaults AND from the file, so a patch lost to either shows.
  it("keeps both patches when they land inside one re-read", async () => {
    const onDisk: Settings = { ...DEFAULT_SETTINGS, defaultExportDir: "E:\\Renders", monitorVolume: 0.35 };
    let answer!: (r: SettingsRead) => void;
    const readSettings = vi
      .spyOn(ipc, "readSettings")
      .mockResolvedValueOnce({ status: "absent" }) // boot: unverified
      .mockImplementationOnce(
        () =>
          new Promise<SettingsRead>((resolve) => {
            answer = resolve;
          }),
      );
    const saveSettings = vi.spyOn(ipc, "saveSettings").mockResolvedValue(undefined);
    await initSettings();

    const volume = updateSettings({ monitorVolume: 0.8 }); // the debounced volume write
    const toggle = updateSettings({ hardwareAccel: !DEFAULT_SETTINGS.hardwareAccel }); // a Settings switch
    answer({ status: "ok", settings: onDisk, recovered: false });
    await Promise.all([volume, toggle]);

    expect(readSettings).toHaveBeenCalledTimes(2); // boot + ONE shared re-read
    const last = saveSettings.mock.calls.at(-1)![0];
    expect(last.monitorVolume).toBe(0.8);
    expect(last.hardwareAccel).toBe(!DEFAULT_SETTINGS.hardwareAccel);
    expect(last.defaultExportDir).toBe("E:\\Renders"); // adopted from the file
  });
});

describe("ProjectSession autosave plumbing", () => {
  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    vi.useFakeTimers(fakeTimerOptions());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Every write that reaches disk, as (path, project). */
  function recordWrites(): Array<{ path: string; project: ProjectFile }> {
    const writes: Array<{ path: string; project: ProjectFile }> = [];
    vi.spyOn(ipc, "saveProject").mockImplementation(async (path, project) => {
      writes.push({ path, project });
      return { modifiedAt: project.modifiedAt };
    });
    return writes;
  }

  // A save used to push its restamped project back through the store, which
  // rebuilt the bin and the inspector and re-armed the audio envelopes on
  // every autosave, mid-playback included.
  it("writes a restamped project without notifying the store's subscribers", async () => {
    const writes = recordWrites();
    const start = { ...createProject("cut"), modifiedAt: "2026-01-02T03:04:05.000Z" };
    const s = new ProjectSession(PROJECT_PATH, start);
    s.commit((p) => ({ ...p, name: "renamed" }));
    const edited = s.project;
    await Promise.resolve(); // let the commit's own notification go out first
    const seen: ProjectFile[] = [];
    s.store.subscribe((p) => seen.push(p));
    await s.save();
    await Promise.resolve(); // store notifications are microtask-batched

    expect(seen).toEqual([]);
    expect(s.project).toBe(edited);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.project.name).toBe("renamed");
    expect(writes[0]!.project.modifiedAt).not.toBe("2026-01-02T03:04:05.000Z");
    s.discard();
  });

  // An editor left open with nothing to save used to wake a 3 s timer forever.
  it("runs no autosave interval until an edit, and none once everything is saved", async () => {
    const writes = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("idle"));
    expect(vi.getTimerCount()).toBe(0);

    s.commit((p) => ({ ...p, name: "one edit" }));
    expect(vi.getTimerCount()).toBe(2); // the debounce and the interval
    await vi.advanceTimersByTimeAsync(500); // the debounce saves it
    expect(writes.map((w) => w.project.name)).toEqual(["one edit"]);
    expect(s.saveState.get()).toBe("saved");
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(TICK_MS * 5);
    expect(writes).toHaveLength(1);
    s.discard();
  });

  // The interval is what saves during a long slider drag: the debounce is
  // re-armed by every input, so it never fires while the drag lasts. Re-arming
  // the interval per edit would starve it the same way.
  it("still writes within the autosave period under a stream of edits 400 ms apart", async () => {
    const writes = recordWrites();
    const s = new ProjectSession(PROJECT_PATH, createProject("drag"));
    for (let at = 0; at < TICK_MS + 400; at += 400) {
      s.replace({ ...s.project, name: `drag ${at}` });
      await vi.advanceTimersByTimeAsync(400);
    }
    // The first tick, TICK_MS after the first input, wrote the state of the
    // moment (the input at 2800 ms) while the drag was still going.
    expect(writes.map((w) => w.project.name)).toEqual(["drag 2800"]);
    s.discard();
  });

  it("keeps the interval for a retry after a failed write, and stops it once the retry lands", async () => {
    let attempts = 0;
    vi.spyOn(ipc, "saveProject").mockImplementation(async (_path, project) => {
      if (++attempts === 1) throw new Error("locked by a sync client");
      return { modifiedAt: project.modifiedAt };
    });
    const s = new ProjectSession(PROJECT_PATH, createProject("retry"));
    await s.save(); // an explicit save with no edit behind it, and it fails
    expect(s.saveState.get()).toBe("error");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(TICK_MS);
    expect(attempts).toBe(2);
    expect(s.saveState.get()).toBe("saved");
    expect(vi.getTimerCount()).toBe(0);
    s.discard();
  });

  it("arms nothing when the final save on dispose fails", async () => {
    vi.spyOn(ipc, "saveProject").mockRejectedValue(new Error("the drive is gone"));
    const s = new ProjectSession(PROJECT_PATH, createProject("leaving"));
    s.commit((p) => ({ ...p, name: "last edit" }));
    await s.dispose();
    expect(s.saveState.get()).toBe("error");
    expect(vi.getTimerCount()).toBe(0);
  });

  /* ---- tempEdited: what lets the startup sweep keep a crash orphan ---- */

  const KEPT = "C:\\Users\\adirh\\Documents\\Taroting\\Harbour walk.trt";

  it("stamps a temporary project's scratch file only once the user has edited it", async () => {
    const writes = recordWrites();
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.replace({ ...s.project, name: "decoded-size fix-up" }, { edit: false });
    await s.save();
    s.commit((p) => ({ ...p, name: "trimmed" }));
    await s.save();
    expect(writes.map((w) => [w.path, w.project.tempEdited])).toEqual([
      [TEMP_PATH, undefined],
      [TEMP_PATH, true],
    ]);
    expect("tempEdited" in writes[0]!.project).toBe(false);
    // Disk only: the live project never carries it.
    expect("tempEdited" in s.project).toBe(false);
    s.discard();
  });

  it("drops the stamp on Keep, and stamps again when a failed Keep moves back", async () => {
    let failNext = false;
    const writes: Array<{ path: string; project: ProjectFile }> = [];
    vi.spyOn(ipc, "saveProject").mockImplementation(async (path, project) => {
      writes.push({ path, project });
      if (failNext) {
        failNext = false;
        throw new Error("disk full");
      }
      return { modifiedAt: project.modifiedAt };
    });
    const s = new ProjectSession(TEMP_PATH, createProject("clip"), { temp: true });
    s.commit((p) => ({ ...p, name: "trimmed" }));

    failNext = true;
    await expect(s.relocate(KEPT)).rejects.toThrow("disk full");
    await s.save(); // back at the scratch file
    await s.relocate(KEPT); // the Keep that lands (temp is still true here)
    expect(writes.map((w) => [w.path, w.project.tempEdited === true])).toEqual([
      [KEPT, false],
      [TEMP_PATH, true],
      [KEPT, false],
    ]);
    expect(writes.every((w) => w.path !== KEPT || !("tempEdited" in w.project))).toBe(true);
    s.discard();
  });

  it("never stamps a permanent project, and strips a stamp a file arrived with", async () => {
    const writes = recordWrites();
    const s = new ProjectSession(KEPT, { ...createProject("cut"), tempEdited: true });
    expect(s.edited).toBe(false);
    s.commit((p) => ({ ...p, name: "cut 2" }));
    await s.save();
    expect("tempEdited" in writes[0]!.project).toBe(false);
    s.discard();
  });

  // A crash orphan reopened from Home is already the user's work: its first
  // fix-up write must keep the stamp, and leaving must ask, not discard.
  it("treats a temporary project loaded with the stamp as edited", async () => {
    const writes = recordWrites();
    const s = new ProjectSession(TEMP_PATH, { ...createProject("orphan"), tempEdited: true }, { temp: true });
    expect(s.edited).toBe(true);
    s.replace({ ...s.project, name: "relinked" }, { edit: false });
    await s.save();
    expect(writes[0]!.project.tempEdited).toBe(true);
    s.discard();
  });
});

/**
 * Leaving a PERMANENT project used to go straight to the editor's dispose,
 * whose one save cannot tell anyone it failed. An OS open from File Explorer is
 * the exit this check answers for; the gate's own exits (Back, Ctrl+W, the
 * gear) are covered in ui/temp-project.test.ts.
 */
describe("confirmLeaveCurrentSession on a permanent project", () => {
  const SAVE_FAILED = "Your latest changes couldn't be saved.";

  beforeEach(() => {
    installGlobalStubs();
    settingsStore.set(DEFAULT_SETTINGS);
    leavePrompt.askCloseAnyway.mockReset();
  });

  afterEach(() => {
    currentSession.set(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function failingSession(): ProjectSession {
    vi.spyOn(ipc, "saveProject").mockRejectedValue(new Error("OneDrive has it locked"));
    const s = new ProjectSession(PROJECT_PATH, createProject("cut"));
    s.commit((p) => ({ ...p, name: "unsaved edit" }));
    currentSession.set(s);
    return s;
  }

  it("asks when the final save fails, and Stay cancels the leave", async () => {
    const s = failingSession();
    leavePrompt.askCloseAnyway.mockResolvedValue(false);
    expect(await confirmLeaveCurrentSession()).toBe(false);
    expect(leavePrompt.askCloseAnyway).toHaveBeenCalledWith(SAVE_FAILED, "leave");
    expect(s.saveState.get()).toBe("error");
    s.discard();
  });

  it("leaves when the user says Leave anyway", async () => {
    const s = failingSession();
    leavePrompt.askCloseAnyway.mockResolvedValue(true);
    expect(await confirmLeaveCurrentSession()).toBe(true);
    s.discard();
  });

  it("writes the pending edit first, and leaves without asking when it lands", async () => {
    const saveProject = vi.spyOn(ipc, "saveProject").mockImplementation(async (_p, project) => ({
      modifiedAt: project.modifiedAt,
    }));
    const s = new ProjectSession(PROJECT_PATH, createProject("cut"));
    s.commit((p) => ({ ...p, name: "pending" }));
    currentSession.set(s);
    expect(await confirmLeaveCurrentSession()).toBe(true);
    expect(saveProject).toHaveBeenCalledTimes(1);
    expect(leavePrompt.askCloseAnyway).not.toHaveBeenCalled();
    s.discard();
  });

  it("writes nothing for a project that is already on disk", async () => {
    const saveProject = vi.spyOn(ipc, "saveProject");
    const s = new ProjectSession(PROJECT_PATH, createProject("untouched"));
    currentSession.set(s);
    expect(await confirmLeaveCurrentSession()).toBe(true);
    expect(saveProject).not.toHaveBeenCalled();
    s.discard();
  });

  /** A permanent session whose writes are held until `land()`; every write
   *  after that lands at once (a coalesced save asks the drain for one more
   *  pass, which is a second write). */
  function heldSaveSession(): { s: ProjectSession; land: () => void } {
    let open = false;
    const held: (() => void)[] = [];
    vi.spyOn(ipc, "saveProject").mockImplementation(
      (_p, project) =>
        new Promise((resolve) => {
          const done = () => resolve({ modifiedAt: project.modifiedAt });
          if (open) done();
          else held.push(done);
        }),
    );
    const s = new ProjectSession(PROJECT_PATH, createProject("cut"));
    s.commit((p) => ({ ...p, name: "unsaved edit" }));
    currentSession.set(s);
    return {
      s,
      land: () => {
        open = true;
        for (const done of held.splice(0)) done();
      },
    };
  }

  // Back (the gate's latch) and an OS open (no leaveGuard on a permanent
  // session, so straight here) used to both pass while one save was out: the
  // saves coalesced, both resolved true, and Back's navigation home landed
  // over the screen the open had just shown.
  it("a second leave while the first is still saving stays at once", async () => {
    const { s, land } = heldSaveSession();
    let first: boolean | undefined;
    let second: boolean | undefined;
    const run = flushOrAsk(s, "leave").then((v) => (first = v));
    void flushOrAsk(s, "leave").then((v) => (second = v));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // Settled, and false, while the first is still waiting on its save.
    expect(second).toBe(false);
    expect(first).toBeUndefined();
    land();
    await run;
    expect(first).toBe(true);
    // Released once settled: a later leave is judged on its own again.
    expect(await flushOrAsk(s, "leave")).toBe(true);
    expect(leavePrompt.askCloseAnyway).not.toHaveBeenCalled();
    s.discard();
  });

  it("a close is never turned away by a leave in flight", async () => {
    const { s, land } = heldSaveSession();
    const leave = flushOrAsk(s, "leave");
    const close = flushOrAsk(s, "close");
    land();
    expect(await leave).toBe(true);
    expect(await close).toBe(true);
    s.discard();
  });

  it("an OS open during Back's final save is not opened, and says so", async () => {
    const { s, land } = heldSaveSession();
    const log: string[] = [];
    const route = createOpenRouter({
      navigate: (r) => void log.push(`nav:${r.view}`),
      currentSession: () => currentSession.get(),
      confirmLeave: () => confirmLeaveCurrentSession(),
      leaveBlockedReason: () => leaveBlockedReason(),
      isTempProjectPath: async () => false,
      openMediaAsProject: async () => "T:\\tmp-projects\\clip-9.trt",
      openWith: () => "viewer",
      activeViewer: () => null,
      toast: {
        info: (m) => void log.push(`info:${m}`),
        error: (m) => void log.push(`error:${m}`),
        refuse: (m) => void log.push(`refuse:${m}`),
      },
    });
    const back = flushOrAsk(s, "leave");
    let routed = false;
    void route("E:\\holiday\\clip.mp4").then(() => (routed = true));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(routed).toBe(true);
    expect(log).toEqual(["info:Still editing. clip.mp4 wasn't opened."]);
    land();
    expect(await back).toBe(true);
    s.discard();
  });
});
