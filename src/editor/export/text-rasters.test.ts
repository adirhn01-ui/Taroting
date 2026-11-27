import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaRef, Timeline } from "../../core/types";

// The styled texts' pictures for the video export, with the backend, the
// painter and the font runtime replaced by recorders. The run engine
// (activeRuns, genFontRequests) is the real one.

const h = vi.hoisted(() => ({
  log: [] as string[],
  puts: [] as { w: number; h: number; bytes: number[] }[],
  discards: [] as string[][],
  /** font ids still loading (fontsReady answers false while one is asked) */
  loading: new Set<string>(),
  /** a media id whose painting rejects with this message */
  failFor: null as null | { id: string; message: string },
  /** called after each put: lets a test flip `aborted` mid-run */
  afterPut: null as null | (() => void),
  next: 0,
}));

vi.mock("./export-ipc", () => ({
  putTextRaster: (w: number, hh: number, bytes: Uint8Array) => {
    h.puts.push({ w, h: hh, bytes: [...bytes] });
    h.log.push(`put ${w}x${hh}`);
    const key = (h.next++).toString(16).padStart(16, "0");
    h.afterPut?.();
    return Promise.resolve(key);
  },
  discardTextRasters: (keys: string[]) => {
    h.discards.push([...keys]);
    h.log.push(`discard ${keys.join(",")}`);
    return Promise.resolve();
  },
}));
vi.mock("../media/styled-text", () => ({
  RASTER_TOO_LARGE: "A styled text is too large to export. Make it smaller, or remove the styles from part of it.",
  forgetTextMetrics: () => void h.log.push("forget"),
  rasterStyledText: (g: { text: string }, w: number, hh: number) => {
    h.log.push(`raster ${g.text} ${w}x${hh}`);
    if (h.failFor && g.text === h.failFor.id) return Promise.reject(new Error(h.failFor.message));
    // the bytes say which text and box were painted
    const bytes = new TextEncoder().encode(`${g.text}:${w}x${hh}`);
    return Promise.resolve({ arrayBuffer: () => Promise.resolve(bytes.buffer) } as unknown as Blob);
  },
}));
vi.mock("../../fonts", () => ({
  fontsReady: (reqs: { id: string }[]) => {
    h.log.push(`ready? ${reqs.map((r) => r.id).join(",")}`);
    return reqs.every((r) => !h.loading.has(r.id));
  },
  ensureFonts: (reqs: { id: string }[]) => {
    h.log.push(`ensure ${reqs.map((r) => r.id).join(",")}`);
    // resolved a turn later, as a real load is
    return new Promise<void>((r) =>
      setTimeout(() => {
        for (const q of reqs) h.loading.delete(q.id);
        h.log.push("loaded");
        r();
      }, 0),
    );
  },
}));

const { prepareTextRasters, styledTextMedia } = await import("./text-rasters");

beforeEach(() => {
  h.log = [];
  h.puts = [];
  h.discards = [];
  h.loading = new Set();
  h.failFor = null;
  h.afterPut = null;
  h.next = 0;
});

/** A text media; `runs` given = a styled one. Its text is its id, so the
 *  painter's log names it. */
function text(id: string, over: { runs?: unknown; w?: unknown; h?: unknown; text?: string; fontId?: string } = {}): MediaRef {
  return {
    id,
    path: "Text",
    size: 0,
    mtimeMs: 0,
    kind: "image",
    duration: 5,
    hasAudio: false,
    width: (over.w ?? 320) as number,
    height: (over.h ?? 90) as number,
    generator: {
      type: "text",
      text: over.text ?? id,
      fontFamily: "Arial",
      sizePx: 64,
      color: "#ffffff",
      bold: false,
      italic: false,
      ...(over.runs === undefined ? {} : { runs: over.runs }),
      ...(over.fontId === undefined ? {} : { fontId: over.fontId }),
    },
  } as MediaRef;
}

const RED = [{ s: 0, e: 2, c: "#ff3300" }];

/** One video track whose clips use `ids` in order. */
function timeline(ids: string[]): Timeline {
  return {
    fps: { num: 30, den: 1 },
    width: 640,
    height: 360,
    tracks: [
      {
        id: "v1",
        kind: "video",
        name: "V1",
        muted: false,
        clips: ids.map((mediaId, i) => ({
          id: `c${i}`,
          mediaId,
          timelineStart: i * 2,
          srcIn: 0,
          srcOut: 2,
          speed: 1,
          audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
        })),
      },
    ],
  } as Timeline;
}

describe("styledTextMedia", () => {
  it("keeps only styled texts a clip uses, with a whole-pixel box, once each in media order", () => {
    const media = [
      text("plain"),
      text("binOnly", { runs: RED }),
      text("rtl", { runs: RED, text: "שלום world" }),
      text("half", { runs: RED, w: 320.5 }),
      text("zero", { runs: RED, h: 0 }),
      text("nan", { runs: RED, w: Number.NaN }),
      text("emptyRuns", { runs: [] }),
      text("b", { runs: RED }),
      text("a", { runs: RED }),
    ];
    const tl = timeline(["a", "plain", "rtl", "half", "zero", "nan", "emptyRuns", "b", "a"]);
    expect(styledTextMedia(media, tl).map((m) => m.id)).toEqual(["b", "a"]);
  });
});

describe("prepareTextRasters", () => {
  it("resolves [] and touches nothing for a project without styled text", async () => {
    const media = [text("plain"), text("other")];
    await expect(prepareTextRasters(media, timeline(["plain", "other"]), () => false)).resolves.toEqual([]);
    expect(h.log).toEqual([]);
  });

  it("paints each styled media once, at its own box, however many clips use it", async () => {
    const media = [text("styled", { runs: RED, w: 200, h: 40 }), text("plain")];
    const refs = await prepareTextRasters(media, timeline(["styled", "plain", "styled"]), () => false);
    expect(refs).toEqual([{ mediaId: "styled", key: "0000000000000000" }]);
    expect(h.puts).toEqual([{ w: 200, h: 40, bytes: [...new TextEncoder().encode("styled:200x40")] }]);
    expect(h.discards).toEqual([]);
  });

  it("waits for a run font still loading before painting, and forgets stale metrics then", async () => {
    h.loading.add("lib:Inter");
    const media = [text("styled", { runs: [{ s: 0, e: 3, font: "Arial", fontId: "lib:Inter" }] })];
    await prepareTextRasters(media, timeline(["styled"]), () => false);
    expect(h.log).toEqual(["ready? lib:Inter", "ensure lib:Inter", "loaded", "forget", "raster styled 320x90", "put 320x90"]);
  });

  it("neither waits nor forgets metrics when every font is ready", async () => {
    const media = [text("styled", { runs: [{ s: 0, e: 3, font: "Arial", fontId: "lib:Inter" }] })];
    await prepareTextRasters(media, timeline(["styled"]), () => false);
    expect(h.log).toEqual(["ready? lib:Inter", "raster styled 320x90", "put 320x90"]);
  });

  it("asks the font runtime nothing for a styled text in the six fonts", async () => {
    await prepareTextRasters([text("styled", { runs: RED })], timeline(["styled"]), () => false);
    expect(h.log).toEqual(["raster styled 320x90", "put 320x90"]);
  });

  it("discards what it handed over and resolves null once aborted", async () => {
    let aborted = false;
    h.afterPut = () => {
      aborted = true;
    };
    const media = [text("one", { runs: RED }), text("two", { runs: RED })];
    await expect(prepareTextRasters(media, timeline(["one", "two"]), () => aborted)).resolves.toBeNull();
    expect(h.log).toEqual(["raster one 320x90", "put 320x90", "discard 0000000000000000"]);
  });

  it("paints nothing when aborted before it starts", async () => {
    await expect(prepareTextRasters([text("one", { runs: RED })], timeline(["one"]), () => true)).resolves.toBeNull();
    expect(h.log).toEqual([]);
    expect(h.puts).toEqual([]);
  });

  it("rejects with the painter's error after discarding the earlier pictures", async () => {
    h.failFor = { id: "two", message: "A styled text is too large to export. Make it smaller, or remove the styles from part of it." };
    const media = [text("one", { runs: RED }), text("two", { runs: RED }), text("three", { runs: RED })];
    await expect(prepareTextRasters(media, timeline(["one", "two", "three"]), () => false)).rejects.toThrow(
      "A styled text is too large to export. Make it smaller, or remove the styles from part of it.",
    );
    expect(h.discards).toEqual([["0000000000000000"]]);
    expect(h.puts).toHaveLength(1);
  });
});
