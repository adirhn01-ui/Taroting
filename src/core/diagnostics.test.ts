import { describe, expect, it, vi } from "vitest";
import {
  MAX_REPORT_CHARS,
  buildReport,
  createRedactor,
  redactEntryText,
  redactProjectShape,
  sweepUsernames,
  type ReportContext,
} from "./diagnostics";
import type { Clip, MediaRef, ProjectFile, Settings } from "./types";
import { DEFAULT_EXPORT_PRESET, DEFAULT_SETTINGS } from "./types";

/* ------------------------------------------------------------------ */
/* Fixtures — every axis deliberately DIFFERENT, so a value that lines */
/* up by accident can't hide a bug (canvas 1920x1080 vs media 1280x718 */
/* vs generator 398x934, timeline 25fps vs media 30000/1001).          */
/* ------------------------------------------------------------------ */

const VIDEO_PATH = "C:\\Users\\adirh\\Videos\\holiday in crete.mp4";
const AUDIO_PATH = "C:\\Users\\adirh\\Music\\secret playlist.mp3";
const SECRET_TEXT = "Happy birthday Dana";

function clip(over: Partial<Clip> & { id: string }): Clip {
  return {
    mediaId: "m1",
    timelineStart: 0,
    srcIn: 0,
    srcOut: 10,
    speed: 1,
    audio: {
      volume: 1,
      muted: false,
      fadeInSec: 0,
      fadeOutSec: 0,
      gainOffsetDb: 0,
      detached: false,
    },
    ...over,
  };
}

function makeProject(): ProjectFile {
  return {
    schema: 1,
    app: "taroting",
    id: "proj-1",
    name: "Wedding rough cut",
    createdAt: "2026-01-02T03:04:05.000Z",
    modifiedAt: "2026-01-02T03:04:05.000Z",
    media: [
      {
        id: "m1",
        path: VIDEO_PATH,
        size: 12_345_678,
        mtimeMs: 111,
        kind: "video",
        duration: 61.5,
        fps: { num: 30000, den: 1001 },
        width: 1280,
        height: 718,
        container: "mov,mp4",
        vcodec: "h264",
        acodec: "aac",
        pixFmt: "yuv420p",
        hasAudio: true,
      },
      {
        id: "m2",
        path: AUDIO_PATH,
        size: 4321,
        mtimeMs: 222,
        kind: "audio",
        duration: 123.25,
        hasAudio: true,
      },
      {
        id: "m3",
        path: `Text: ${SECRET_TEXT}`,
        size: 0,
        mtimeMs: 0,
        kind: "image",
        duration: 0,
        width: 398,
        height: 934,
        hasAudio: false,
        generator: {
          type: "text",
          text: SECRET_TEXT,
          fontFamily: "Georgia",
          sizePx: 64,
          color: "#ff00aa",
          bold: true,
          italic: false,
        },
      },
      {
        id: "m4",
        path: "Solid #112233",
        size: 0,
        mtimeMs: 0,
        kind: "image",
        duration: 0,
        width: 640,
        height: 480,
        hasAudio: false,
        generator: { type: "solid", color: "#112233" },
      },
    ],
    timeline: {
      fps: { num: 25, den: 1 },
      width: 1920,
      height: 1080,
      tracks: [
        {
          id: "t1",
          kind: "video",
          name: "V1",
          muted: false,
          clips: [
            clip({
              id: "c1",
              keyframes: {
                opacity: [
                  { t: 0, v: 0 },
                  { t: 5, v: 1 },
                ],
              },
            }),
            clip({ id: "c2", timelineStart: 10, srcIn: 2, srcOut: 6, speed: 2 }),
          ],
        },
        {
          id: "t2",
          kind: "video",
          name: "V2",
          muted: false,
          clips: [
            clip({
              id: "c3",
              mediaId: "m3",
              timelineStart: 3,
              srcOut: 4,
              keyframes: {
                x: [
                  { t: 0, v: 0 },
                  { t: 1, v: 40 },
                  { t: 2, v: 80 },
                ],
                y: [
                  { t: 0, v: 0 },
                  { t: 1, v: 10 },
                  { t: 2, v: 20 },
                ],
              },
            }),
          ],
        },
        {
          id: "t3",
          kind: "audio",
          name: "A1",
          muted: false,
          clips: [clip({ id: "c4", mediaId: "m2", srcOut: 30 })],
        },
      ],
      markers: [
        { id: "k1", t: 1, color: 0 },
        { id: "k2", t: 2, color: 3 },
      ],
    },
    export: { ...DEFAULT_EXPORT_PRESET },
  };
}

function makeSettings(over: Partial<Settings> = {}): Settings {
  return { ...DEFAULT_SETTINGS, ...over };
}

function baseCtx(over: Partial<ReportContext> = {}): ReportContext {
  return {
    at: "2026-07-28T09:00:00.000Z",
    appVersion: "0.7.3",
    platform: "Win32",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/141.0.0.0",
    ...over,
  };
}

/* ------------------------------------------------------------------ */

describe("sweepUsernames", () => {
  it("replaces the account name in a Windows profile path", () => {
    expect(sweepUsernames("open C:\\Users\\adirh\\Videos\\a.mp4 failed")).toBe(
      "open C:\\Users\\<user>\\Videos\\a.mp4 failed",
    );
  });

  it("handles forward slashes and POSIX homes", () => {
    expect(sweepUsernames("C:/Users/adirh/x")).toBe("C:/Users/<user>/x");
    expect(sweepUsernames("/home/adirh/x")).toBe("/home/<user>/x");
  });

  it("leaves paths outside a user profile alone", () => {
    const s = "C:\\Program Files\\Taroting\\ffmpeg.exe";
    expect(sweepUsernames(s)).toBe(s);
  });

  // An apostrophe is LEGAL in a Windows account name. The old class stopped the
  // match at it, so O'Brien redacted to `<user>'Brien…` — the account tail and
  // everything after it survived into the "redacted" text.
  it("redacts an account name containing an apostrophe", () => {
    expect(sweepUsernames("save C:\\Users\\O'Brien\\Documents\\x.trt failed")).toBe(
      "save C:\\Users\\<user>\\Documents\\x.trt failed",
    );
  });
});

describe("createRedactor", () => {
  it("maps a path to a token that keeps only the extension", () => {
    const r = createRedactor();
    expect(r.path(VIDEO_PATH)).toBe("<file 1.mp4>");
  });

  it("is a stable mapping — the same path always gets the same token", () => {
    const r = createRedactor([VIDEO_PATH, AUDIO_PATH]);
    expect(r.path(VIDEO_PATH)).toBe("<file 1.mp4>");
    expect(r.path(AUDIO_PATH)).toBe("<file 2.mp3>");
    expect(r.path(VIDEO_PATH)).toBe("<file 1.mp4>");
    expect(r.text(`opening ${VIDEO_PATH} now`)).toBe("opening <file 1.mp4> now");
  });

  it("replaces a known path containing spaces in free text", () => {
    const r = createRedactor([VIDEO_PATH]);
    const scrubbed = r.text(`[in#0] Error opening input file ${VIDEO_PATH}.`);
    expect(scrubbed).not.toContain("holiday");
    expect(scrubbed).not.toContain("adirh");
    expect(scrubbed).toContain("<file 1.mp4>");
  });

  // The exposed channel: a path that was never registered (the project's own
  // .trt is not in project.media), under an apostrophe account name, with a
  // space in the file name. Asserted as the WHOLE string so every part of the
  // behaviour is pinned: the free-text match ends at the space (so half of a
  // spaced name survives — the documented residual, same as any spaced name),
  // but the account tail that used to leak is gone with the rest of the path.
  it("keeps an apostrophe account name out of a free-text path it never knew", () => {
    const r = createRedactor();
    const scrubbed = r.text(
      "cannot save C:\\Users\\O'Brien\\Documents\\Taroting\\Wedding film.trt (locked)",
    );
    expect(scrubbed).toBe("cannot save <file 1> film.trt (locked)");
  });

  // PATH_LIKE no longer stops at apostrophes, so in a single-quoted ffmpeg
  // filtergraph it swallows the closing quote — the trailing trim must give it
  // back to the filtergraph rather than bake it into the token.
  it("returns the closing quote of a single-quoted filtergraph path", () => {
    const r = createRedactor();
    expect(r.text("fontfile='C:/Users/adirh/AppData/seg.ttf' failed")).toBe(
      "fontfile='<file 1.ttf>' failed",
    );
  });

  it("tokenizes an unknown absolute path found in free text", () => {
    const r = createRedactor();
    const scrubbed = r.text("could not read C:\\temp\\thing.log");
    expect(scrubbed).toBe("could not read <file 1.log>");
  });

  it("gives a label with no extension a bare token", () => {
    const r = createRedactor();
    expect(r.path("Solid #112233")).toBe("<file 1>");
  });
});

describe("redactProjectShape", () => {
  it("counts tracks, clips, keyframes, markers and generators", () => {
    const shape = redactProjectShape(makeProject());
    expect(shape.videoTracks).toBe(2);
    expect(shape.audioTracks).toBe(1);
    expect(shape.clips).toBe(4);
    expect(shape.animatedClips).toBe(2);
    expect(shape.keyframes).toBe(8);
    expect(shape.markers).toBe(2);
    expect(shape.generators).toBe(2);
    expect(shape.mediaCount).toBe(4);
    expect(shape.canvas).toBe("1920x1080");
    expect(shape.timebase).toBe("25/1");
    expect(shape.durationSec).toBe(30);
  });

  it("keeps media properties — they are the reproduction, not personal data", () => {
    const first = redactProjectShape(makeProject()).media[0]!;
    expect(first).toMatchObject({
      kind: "video",
      width: 1280,
      height: 718,
      fps: "30000/1001",
      vcodec: "h264",
      acodec: "aac",
      pixFmt: "yuv420p",
      durationSec: 61.5,
      sizeBytes: 12_345_678,
      hasAudio: true,
    });
  });

  it("never emits a file path, only stable tokens", () => {
    const shape = redactProjectShape(makeProject());
    const json = JSON.stringify(shape);
    expect(json).not.toContain("adirh");
    expect(json).not.toContain("holiday");
    expect(json).not.toContain("secret playlist");
    expect(shape.media.map((m) => m.ref)).toEqual([
      "<file 1.mp4>",
      "<file 2.mp3>",
      "<file 3>",
      "<file 4>",
    ]);
  });

  it("reports a text generator's shape but never its text", () => {
    const gen = redactProjectShape(makeProject()).media[2]!.generator!;
    expect(gen).toEqual({
      type: "text",
      chars: SECRET_TEXT.length,
      fontFamily: "Georgia",
      sizePx: 64,
      bold: true,
      italic: false,
    });
    expect(JSON.stringify(gen)).not.toContain("Dana");
  });

  it("reports a solid generator as a bare type", () => {
    expect(redactProjectShape(makeProject()).media[3]!.generator).toEqual({ type: "solid" });
  });

  it("reduces a drawing to two counts, never a colour or a coordinate", () => {
    // A drawing can be a signature. `p` lengths 32 and 48 are 2 and 3 points; a
    // shape carries none — so strokes (3) and points (5) can't stand in for
    // each other, and a count of chunks (2) would be wrong on both.
    const drawing: MediaRef = {
      id: "d1",
      path: "Drawing",
      size: 0,
      mtimeMs: 0,
      kind: "image",
      duration: 0,
      hasAudio: false,
      width: 641,
      height: 361,
      generator: {
        type: "drawing",
        chunks: [
          [
            { t: "pen", c: "#a1b2c3", w: 4, o: 1, p: "Q".repeat(32) },
            { t: "erase", w: 16, p: "R".repeat(48) },
          ],
          [{ t: "arrow", c: "#d4e5f6", w: 3, a: [123.5, 45.25], b: [678.75, 90.5] }],
        ],
      },
    };
    const project: ProjectFile = { ...makeProject(), schema: 3, kind: "image", media: [drawing] };
    const shape = redactProjectShape(project);
    expect(shape.kind).toBe("image");
    expect(shape.media[0]!.generator).toEqual({ type: "drawing", strokes: 3, points: 5 });

    const text = buildReport(baseCtx({ project }));
    expect(text).toContain("Project kind    image\n");
    expect(text).toContain("generator:drawing strokes=3 points=5");
    for (const leak of ["a1b2c3", "d4e5f6", "123.5", "45.25", "678.75", "QQQQ", "RRRR"]) {
      expect(text, leak).not.toContain(leak);
    }
  });

  it("calls a project without a kind a video project", () => {
    expect(redactProjectShape(makeProject()).kind).toBe("video");
    expect(buildReport(baseCtx({ project: makeProject() }))).toContain("Project kind    video\n");
  });

  it("caps the media table and reports how many rows were dropped", () => {
    const project = makeProject();
    const many = { ...project, media: [] as ProjectFile["media"] };
    for (let i = 0; i < 55; i++) {
      many.media.push({ ...project.media[0]!, id: `m${i}`, path: `C:\\clips\\${i}.mp4` });
    }
    const shape = redactProjectShape(many);
    expect(shape.mediaCount).toBe(55);
    expect(shape.media.length).toBe(40);
    expect(shape.mediaOmitted).toBe(15);
  });
});

describe("buildReport", () => {
  it("writes a header with the app version, platform and operation", () => {
    const text = buildReport(baseCtx({ operation: "Export" }));
    expect(text).toContain("Taroting diagnostic report");
    expect(text).toContain("App version     0.7.3");
    expect(text).toContain("Platform        Win32");
    expect(text).toContain("Operation       Export");
    expect(text).toContain("Redaction notice");
  });

  it("adds the demo number to the app version in a review build, and only there", async () => {
    vi.resetModules();
    vi.doMock("./build-info", () => ({ DEMO_LABEL: "3" }));
    try {
      const demo = await import("./diagnostics");
      expect(demo.buildReport(baseCtx())).toContain("App version     0.7.3 demo 3\n");
    } finally {
      vi.doUnmock("./build-info");
      vi.resetModules();
    }
    vi.doMock("./build-info", () => ({ DEMO_LABEL: "" }));
    try {
      const plain = await import("./diagnostics");
      expect(plain.buildReport(baseCtx())).toContain("App version     0.7.3\n");
    } finally {
      vi.doUnmock("./build-info");
      vi.resetModules();
    }
  });

  it("labels a report with no failing operation as a system report", () => {
    expect(buildReport(baseCtx())).toContain("Operation       none (system report)");
  });

  it("includes the error code the IPC boundary would otherwise discard", () => {
    const text = buildReport(
      baseCtx({ error: { code: "export_failed", message: "ffmpeg exited with 0xffffffea" } }),
    );
    expect(text).toContain("Code            export_failed");
    expect(text).toContain("ffmpeg exited with 0xffffffea");
  });

  it("elides the filter graph unless the caller asks for the full report", () => {
    const ctx = baseCtx({
      ffmpeg: {
        argv: ["ffmpeg", "-y", "-i", VIDEO_PATH],
        filterComplex: "x".repeat(9000),
        message: "boom",
        logTail: [],
        ffmpegVersion: "n7.1",
      },
    });
    const short = buildReport({ ...ctx, full: false });
    expect(short).toContain("9000 chars");
    expect(short).not.toContain("x".repeat(200));

    const full = buildReport({ ...ctx, full: true });
    expect(full).toContain("x".repeat(200));
  });

  it("uses one stable token across the ffmpeg command, the log and the media table", () => {
    const text = buildReport(
      baseCtx({
        project: makeProject(),
        ffmpeg: {
          argv: ["ffmpeg", "-i", VIDEO_PATH, "C:\\Users\\adirh\\Desktop\\my film.mp4"],
          filterComplex: "",
          message: "boom",
          logTail: [`Error opening ${VIDEO_PATH}`, "Conversion failed!"],
          ffmpegVersion: "n7.1",
        },
      }),
    );
    // three sections, one token
    expect(text.match(/<file 1\.mp4>/g)?.length).toBeGreaterThanOrEqual(3);
    // the output path is not project media, so it gets its own token — and
    // its spaces don't leak because an argv element is a whole path
    expect(text).toContain("<file 5.mp4>");
    expect(text).not.toContain("my film");
  });

  it("never leaks a user name, a path, the project name or generator text", () => {
    const text = buildReport(
      baseCtx({
        operation: "Export",
        project: makeProject(),
        settings: makeSettings({ defaultExportDir: "C:\\Users\\adirh\\Desktop" }),
        error: { code: "ffmpeg_failed", message: `could not open ${AUDIO_PATH}` },
        ffmpeg: {
          argv: ["ffmpeg", "-i", VIDEO_PATH],
          filterComplex: `drawtext=text='${SECRET_TEXT}'`,
          message: "boom",
          logTail: [`No such file: ${AUDIO_PATH}`],
          ffmpegVersion: "n7.1",
        },
        full: true,
      }),
    );
    expect(text).not.toContain("adirh");
    expect(text).not.toContain("holiday in crete");
    expect(text).not.toContain("secret playlist");
    expect(text).not.toContain("Wedding rough cut");
    // the filter graph is verbatim by design, so the generator text may appear
    // there — but never in the project shape or the media table
    const shapeSection = text.slice(text.indexOf("Project shape"));
    expect(shapeSection).not.toContain(SECRET_TEXT);
    expect(shapeSection).toContain(`chars=${SECRET_TEXT.length}`);
  });

  it("reports export folders as set / not set, never as a path", () => {
    const text = buildReport(
      baseCtx({
        settings: makeSettings({
          defaultExportDir: null,
          lastExportDir: "C:\\Users\\adirh\\Videos\\out",
        }),
        preset: { ...DEFAULT_EXPORT_PRESET },
        destinationSet: true,
      }),
    );
    expect(text).toContain("Default export  not set");
    expect(text).toContain("Last export     set");
    expect(text).toContain("Destination     set");
    expect(text).not.toContain("Videos");
  });

  it("summarises settings and counts customised shortcuts", () => {
    const stock = buildReport(baseCtx({ settings: makeSettings() }));
    expect(stock).toContain("Shortcuts       default");
    const custom = buildReport(
      baseCtx({
        settings: makeSettings({
          shortcuts: { ...DEFAULT_SETTINGS.shortcuts, split: "Q", undo: "Ctrl+U" },
        }),
      }),
    );
    expect(custom).toContain("Shortcuts       2 customised");
  });

  it("counts the recent ink colours and never prints one", () => {
    const text = buildReport(
      baseCtx({ settings: makeSettings({ inkColors: ["#a1b2c3", "#d4e5f6", "#0f1e2d"] }) }),
    );
    expect(text).toContain("Ink colors      3\n");
    for (const c of ["a1b2c3", "d4e5f6", "0f1e2d"]) expect(text).not.toContain(c);
    expect(buildReport(baseCtx({ settings: makeSettings() }))).toContain("Ink colors      0\n");
  });

  it("says whether Check spelling is on, as its own padded line", () => {
    // Both values, each with the other's line absent, so a row that ignored
    // the setting (or printed the default) fails one of the two halves.
    const on = buildReport(baseCtx({ settings: makeSettings() }));
    expect(on).toContain("Check spelling  on\n");
    expect(on).not.toContain("Check spelling  off");
    const off = buildReport(baseCtx({ settings: makeSettings({ spellCheck: false }) }));
    expect(off).toContain("Check spelling  off\n");
    expect(off).not.toContain("Check spelling  on");
  });

  it("says where a file opened from File Explorer lands, as its own padded line", () => {
    // "editor" first: it is NOT the default, so a row that ignored the setting
    // and printed DEFAULT_SETTINGS.openWith fails here. The exact line (label,
    // padding, value, newline) is asserted so a label longer than the column
    // — which padEnd cannot shorten, gluing it onto the value — fails too.
    const editor = buildReport(baseCtx({ settings: makeSettings({ openWith: "editor" }) }));
    expect(editor).toContain("Explorer opens  editor\n");
    expect(editor).not.toContain("Explorer opens  viewer");
    const viewer = buildReport(baseCtx({ settings: makeSettings({ openWith: "viewer" }) }));
    expect(viewer).toContain("Explorer opens  viewer\n");
    expect(viewer).not.toContain("Explorer opens  editor");
  });

  it("never echoes a raw openWith string into the report", () => {
    // Settings reach buildReport typed, but the row must not be the one place
    // an unsanitized value is copied out verbatim. Anything but "viewer" is
    // reported as the only other thing the app can do with it.
    const junk = { ...makeSettings(), openWith: "C:\\Users\\adirh\\evil" } as unknown as Settings;
    const text = buildReport(baseCtx({ settings: junk }));
    expect(text).toContain("Explorer opens  editor\n");
    expect(text).not.toContain("evil");
  });

  it("names the three custom colours — under a custom theme they are the repro", () => {
    // Every hex differs from every other AND from DEFAULT_CUSTOM_THEME, so a
    // swapped role, a dropped role or a fallback to the stock palette each
    // changes the line. Legibility under a custom theme is measured from these
    // exact values, so a report without them cannot reproduce a "can't read it"
    // complaint.
    const text = buildReport(
      baseCtx({
        settings: makeSettings({
          theme: "custom",
          customTheme: { background: "#241a3d", accent: "#c58e8e", text: "#453274" },
        }),
      }),
    );
    expect(text).toContain(
      "Theme           custom  background #241a3d  accent #c58e8e  text #453274",
    );
  });

  it("leaves a built-in theme's line as the bare name", () => {
    for (const theme of ["dark", "light", "system"] as const) {
      const text = buildReport(baseCtx({ settings: makeSettings({ theme }) }));
      expect(text).toContain(`Theme           ${theme}\n`);
      // makeSettings still carries DEFAULT_CUSTOM_THEME — an unconditional dump
      // would emit it even though the user is not on a custom theme.
      expect(text).not.toContain("#111113");
      expect(text).not.toContain("background #");
    }
  });

  it("lists the recent-errors ring", () => {
    const text = buildReport(
      baseCtx({
        recentErrors: [
          { at: Date.parse("2026-07-28T08:59:00.000Z"), op: "Export", message: "boom" },
          { at: Date.parse("2026-07-28T08:59:30.000Z"), op: "Settings", message: "no cache" },
        ],
      }),
    );
    expect(text).toContain("Recent errors (2 this session)");
    expect(text).toContain("Export");
    expect(text).toContain("no cache");
  });

  it("carries no machine, install or session identifier", () => {
    const full = buildReport(
      baseCtx({ project: makeProject(), settings: makeSettings(), operation: "Export" }),
    );
    // everything except the notice, which names these only to say they do not exist
    const body = full.slice(0, full.indexOf("Redaction notice")).toLowerCase();
    expect(body.length).toBeGreaterThan(200);
    for (const banned of [
      "machine id",
      "machineid",
      "install id",
      "installid",
      "session id",
      "sessionid",
      "uuid",
    ]) {
      expect(body).not.toContain(banned);
    }
  });

  it("caps the report length however big the log is", () => {
    const text = buildReport(
      baseCtx({
        ffmpeg: {
          argv: [],
          filterComplex: "y".repeat(500_000),
          message: "boom",
          logTail: Array.from({ length: 4000 }, (_, i) => `line ${i} ${"z".repeat(2000)}`),
          ffmpegVersion: "n7.1",
        },
        full: true,
      }),
    );
    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS + 80);
    expect(text).toContain("report truncated");
  });

  it("is pure — the same context always builds the same text", () => {
    const ctx = baseCtx({ operation: "Export", project: makeProject(), settings: makeSettings() });
    expect(buildReport(ctx)).toBe(buildReport(ctx));
  });
});

/* ------------------------------------------------------------------ */
/* Paths the redactor finds on its own, and paths an entry names.      */
/*                                                                      */
/* Fixture names are chosen so the part BEFORE every space differs     */
/* from the part after it ("Client" / "Work", "Secret" / "Project",    */
/* "harbour" / "night", "John" / "Smith"): a match cut at a space      */
/* leaves a fragment no assertion can mistake for the other half.      */
/* ------------------------------------------------------------------ */

const SPACED_CLIP = "D:\\Client Work\\Secret Project\\harbour night.mov";

describe("free-text paths the redactor was never told about", () => {
  it("consumes spaced FOLDERS whole — a separator after them proves where they end", () => {
    const r = createRedactor();
    expect(r.text("could not read D:\\Client Work\\Secret Project\\clip.mp4 (locked)")).toBe(
      "could not read <file 1.mp4> (locked)",
    );
  });

  it("still cuts a spaced FILE name it never knew at the space (the residual paths close)", () => {
    const r = createRedactor();
    // Nothing marks where a spaced file name ends inside a sentence. Pinned
    // whole, so a change in either direction is a deliberate one.
    expect(r.text(`could not read ${SPACED_CLIP} (locked)`)).toBe("could not read <file 1> night.mov (locked)");
  });

  // A slash in the prose after a backslash path is not that path's separator,
  // so it cannot close a spaced folder. Before, "a.mp4 because H.265/" was read
  // as one more folder: the prose vanished into the token, the token lost its
  // extension, and the same file named cleanly earlier got a DIFFERENT token.
  it("stops at the file when slashed prose follows a backslash path", () => {
    const r = createRedactor();
    expect(
      r.text("Couldn't import D:\\Raw Footage\\harbour.mp4 because H.265/HEVC is unsupported"),
    ).toBe("Couldn't import <file 1.mp4> because H.265/HEVC is unsupported");
    expect(r.text("Error at D:\\Raw Footage\\harbour.mp4 (code 5) see the docs/faq")).toBe(
      "Error at <file 1.mp4> (code 5) see the docs/faq",
    );
    // The same file named on its own still reads as the same token.
    expect(r.text("retrying D:\\Raw Footage\\harbour.mp4")).toBe("retrying <file 1.mp4>");
    // A UNC path whose share uses forward slashes reads the same way.
    expect(r.text("Couldn't import \\\\nas-01/Raw Footage/boat.mov because H.265/HEVC is unsupported")).toBe(
      "Couldn't import <file 2.mov> because H.265/HEVC is unsupported",
    );
  });

  // A spaced folder AFTER the glued-on separator is what needs the rule's other
  // half: the last segment would swallow a lone `Taroting/reel.trt` anyway.
  it("still follows a path glued together from both separators", () => {
    const r = createRedactor();
    expect(r.text("saved C:\\Client Work\\Taroting/Old Cuts\\reel-07.trt today")).toBe("saved <file 1.trt> today");
    expect(r.text("font C:/Windows Fonts/segoe\\Ui Pack/ui.ttf loaded")).toBe("font <file 2.ttf> loaded");
  });

  // The fixtures above all close their spaced folders with the path's OWN
  // separator. These close one with the OTHER separator, which is where a
  // rule that only trusts the own separator cut the token short and printed
  // the rest of the path — file name included — in clear.
  it("keeps a spaced folder closed by the other separator inside the token", () => {
    const r = createRedactor();
    const cases: [string, string][] = [
      ["saved C:\\Client Work/reel.trt today", "saved <file 1.trt> today"],
      ["open C:\\Users\\John Smith\\My Videos/clip.mp4 failed", "open <file 2.mp4> failed"],
      ["cannot open \\\\nas-01\\footage\\Client Work/reel.mp4 now", "cannot open <file 3.mp4> now"],
      ["cannot open \\\\nas-01/footage/Client Work/reel.mp4 now", "cannot open <file 4.mp4> now"],
      ["saved C:/Client Work\\reel.trt today", "saved <file 5.trt> today"],
    ];
    for (const [input, want] of cases) {
      const out = r.text(input);
      expect(out).toBe(want);
      for (const leak of ["Client", "Work", "John", "Smith", "Videos", "reel", "clip", "footage"]) {
        expect(out).not.toContain(leak);
      }
    }
  });

  // The one case the file-word rule reads the wrong way: a spaced folder that
  // itself holds a file-like word, closed by the OTHER separator, is taken for
  // prose. Pinned whole so the residual cannot widen without a test noticing.
  it("pins the documented residual: a sentence-like folder closed by the other separator", () => {
    const r = createRedactor();
    expect(r.text("saved C:\\Docs\\notes.txt backup/reel.mp4 today")).toBe(
      "saved <file 1.txt> backup/reel.mp4 today",
    );
    // A digit-led "extension" is not a file-like word: the folder stays whole.
    expect(r.text("saved C:\\Proj\\v1.2 final/reel.mp4 today")).toBe("saved <file 2.mp4> today");
  });

  it("tokenises a UNC path", () => {
    const r = createRedactor();
    expect(r.text("cannot open \\\\nas-01\\footage\\Client Work\\reel.mp4: access denied")).toBe(
      "cannot open <file 1.mp4>: access denied",
    );
  });

  it("tokenises the \\\\?\\ long-path form through its drive", () => {
    const r = createRedactor();
    expect(r.text("missing \\\\?\\C:\\Client Work\\reel.mp4 now")).toBe("missing \\\\?\\<file 1.mp4> now");
  });

  it("removes a spaced account name inside a path, surname included", () => {
    const r = createRedactor();
    const out = r.text("open C:\\Users\\John Smith\\Videos\\harbour.mp4 failed");
    expect(out).toBe("open <file 1.mp4> failed");
  });

  it("removes a spaced account name that is the LAST segment of a path", () => {
    const r = createRedactor();
    const out = r.text("profile C:\\Users\\John Smith is read-only");
    expect(out).not.toContain("John");
    expect(out).not.toContain("Smith");
    // The sweep cannot tell where a spaced account name ends either, so the
    // rest of the line goes with it: over-redaction, the safe direction.
    expect(out).toBe("profile <file 1>");
  });

  it("does not let a folder run swallow the rest of an ffmpeg line past a colon", () => {
    const r = createRedactor();
    const line = "Input #0, mov, from 'C:\\x\\a.mp4': Stream #0:0 h264 (avc1 / 0x31637661)";
    expect(r.text(line)).toBe("Input #0, mov, from '<file 1.mp4>': Stream #0:0 h264 (avc1 / 0x31637661)");
  });

  it("stays linear on long separator-free and prefix-dense lines", () => {
    const r = createRedactor();
    const t0 = Date.now();
    expect(r.text(`C:\\${"a".repeat(10_000)} tail`)).toBe("<file 1> tail");
    const dense = r.text(`${"C:\\x ".repeat(3_000)}end`);
    expect(dense.endsWith("end")).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("gives a path found in free text and the same path registered whole one token", () => {
    // The free-text pass sees paths AFTER the profile sweep; the token must
    // not depend on which of the two shapes reached the redactor first.
    const r = createRedactor();
    expect(r.text("read C:\\Users\\adirh\\clips\\boat.mp4")).toBe("read <file 1.mp4>");
    expect(r.path("C:\\Users\\adirh\\clips\\boat.mp4")).toBe("<file 1.mp4>");
  });
});

describe("redactEntryText", () => {
  it("replaces a known spaced path whole, and the bare stem the message carries", () => {
    const r = createRedactor([SPACED_CLIP]);
    expect(
      redactEntryText(r, `Couldn't import harbour night: cannot read ${SPACED_CLIP}`, [SPACED_CLIP]),
    ).toBe("Couldn't import <file 1.mov>: cannot read <file 1.mov>");
  });

  it("replaces whole words only — a stem never bites into a longer word", () => {
    const exportPath = "D:\\Renders\\export.mp4";
    const r = createRedactor([exportPath]);
    expect(redactEntryText(r, "Couldn't import export: it was exported before", [exportPath])).toBe(
      "Couldn't import <file 1.mp4>: it was exported before",
    );
  });

  it("never rewrites a token, even when a stem is a word a token contains", () => {
    const named = "C:\\x\\file.mp4";
    const r = createRedactor([named]);
    expect(redactEntryText(r, "Couldn't read file: C:\\y\\other.mov", [named])).toBe(
      "Couldn't read <file 1.mp4>: <file 2.mov>",
    );
    // Nor a placeholder the backend's own scrubber wrote into export text.
    const temp = "C:\\x\\temp.mp4";
    const r2 = createRedactor([temp]);
    expect(redactEntryText(r2, "temp missing under <temp>\\taroting-text-0.txt", [temp])).toBe(
      "<file 1.mp4> missing under <temp>\\taroting-text-0.txt",
    );
  });

  it("replaces an entry's spaced path whole even when the redactor was not seeded with it", () => {
    const r = createRedactor();
    expect(redactEntryText(r, `cannot read ${SPACED_CLIP} (locked)`, [SPACED_CLIP])).toBe(
      "cannot read <file 1.mov> (locked)",
    );
  });

  it("leaves a one- or two-character stem alone but still replaces the file name", () => {
    const short = "C:\\x\\ab.mp4";
    const r = createRedactor([short]);
    expect(redactEntryText(r, "ab.mp4 failed, ab retried", [short])).toBe("<file 1.mp4> failed, ab retried");
  });

  // The swaps used to run one after another over the same text, so a token one
  // of them wrote was fair game for the next: the stem "file" matched inside
  // "<file 1.mp4>", and a stem equal to an extension matched the extension.
  it("never rewrites a token it wrote itself, for a file named file.<ext> or <ext>.<ext>", () => {
    const fileNamed = "C:\\Videos\\file.mp4";
    expect(redactEntryText(createRedactor(), "Couldn't import file.mp4: bad", [fileNamed])).toBe(
      "Couldn't import <file 1.mp4>: bad",
    );
    const extNamed = "C:\\Videos\\mov.mov";
    expect(redactEntryText(createRedactor(), "Couldn't import mov.mov, then mov", [extNamed])).toBe(
      "Couldn't import <file 1.mov>, then <file 1.mov>",
    );
  });

  it("never rewrites another path's token either, and each name keeps its own path's token", () => {
    // Different folders, stems, extensions and token numbers, so a token that
    // landed on the wrong name could not line up by accident.
    const clip = "C:\\Videos\\clip.mp4";
    const file = "D:\\x\\file.mov";
    expect(redactEntryText(createRedactor(), "clip.mp4 and file.mov, then clip", [clip, file])).toBe(
      "<file 1.mp4> and <file 2.mov>, then <file 1.mp4>",
    );
  });

  it("is exactly r.text when the entry names no paths", () => {
    const line = `could not read ${VIDEO_PATH}`;
    expect(redactEntryText(createRedactor(), line, undefined)).toBe(createRedactor().text(line));
  });
});

describe("buildReport and the paths recent errors name", () => {
  const at = Date.parse("2026-07-28T08:59:00.000Z");

  it("with no project open, keeps every part of a spaced path out of the report", () => {
    const text = buildReport(
      baseCtx({
        recentErrors: [
          { at, op: "Import", message: `Couldn't import harbour night: cannot read ${SPACED_CLIP}`, paths: [SPACED_CLIP] },
        ],
      }),
    );
    for (const part of ["Client", "Work", "Secret", "Project", "harbour", "night"]) {
      expect(text).not.toContain(part);
    }
    expect(text).toContain("Couldn't import <file 1.mov>: cannot read <file 1.mov>");
  });

  // Pins the seeding from `recent`, which only shows ACROSS entries: entry 1
  // names the clip in prose and lists no paths, only entry 2 lists it. Without
  // the seed the redactor first meets the clip in entry 1's free text and stops
  // at the space: "<file 1> night.mov".
  it("seeds from every listed error's paths, so an earlier entry naming one in prose goes whole", () => {
    const text = buildReport(
      baseCtx({
        recentErrors: [
          { at, op: "Import", message: `failed on ${SPACED_CLIP} today` },
          { at, op: "Import", message: "again", paths: [SPACED_CLIP] },
        ],
      }),
    );
    for (const part of ["Client", "Work", "Secret", "Project", "harbour", "night"]) {
      expect(text).not.toContain(part);
    }
    expect(text).toContain("failed on <file 1.mov> today");
  });

  it("numbers the project media first and the errors' paths after them", () => {
    const text = buildReport(
      baseCtx({
        project: makeProject(),
        recentErrors: [{ at, op: "Import", message: `cannot read ${SPACED_CLIP}`, paths: [SPACED_CLIP] }],
      }),
    );
    expect(text).toContain("<file 1.mp4>  video");
    expect(text).not.toContain("<file 1.mov>");
    expect(text).toMatch(/cannot read <file \d+\.mov>/);
    expect(text).not.toContain("Client");
  });

  it("keeps a stem that is an ordinary word in every OTHER entry", () => {
    const exportPath = "D:\\Renders\\export.mp4";
    const text = buildReport(
      baseCtx({
        recentErrors: [
          { at, op: "Import", message: "Couldn't import export: denied", paths: [exportPath] },
          { at, op: "Export", message: "export failed: encoder busy" },
        ],
      }),
    );
    expect(text).toContain("Couldn't import <file 1.mp4>: denied");
    expect(text).toContain("export failed: encoder busy");
  });
});
/* ------------------------------------------------------------------ */
/* PDF projects                                                        */
/* ------------------------------------------------------------------ */

describe("PDF projects in a report", () => {
  const PDF_PATH = "D:\\Contracts\\Tenant Moshe Levi\\lease agreement.pdf";
  const MARK_TEXT = "Signed under protest by Moshe";
  const FORM_TEXT = "passport 31415926";

  function pdfProject(): ProjectFile {
    return {
      schema: 4,
      kind: "pdf",
      app: "taroting",
      id: "proj-pdf",
      name: "Lease for Moshe",
      createdAt: "2026-01-02T03:04:05.000Z",
      modifiedAt: "2026-01-02T03:04:05.000Z",
      media: [],
      timeline: {
        fps: { num: 30, den: 1 },
        width: 1920,
        height: 1080,
        tracks: [{ id: "t", kind: "video", name: "Video", muted: false, clips: [] }],
      },
      export: DEFAULT_EXPORT_PRESET,
      pdf: {
        sources: [
          { id: "s1", path: PDF_PATH, size: 1, mtimeMs: 1, pages: 4 },
          { id: "s2", path: "D:\\Contracts\\annex.pdf", size: 1, mtimeMs: 1, pages: 1 },
        ],
        pages: [
          { id: "p1", src: "s1", page: 0, rotate: 0 },
          { id: "p2", src: "s1", page: 1, rotate: 90 },
          { id: "p3", src: null, page: 0, rotate: 0, w: 612, h: 792 },
        ],
        annots: {
          p1: [
            {
              id: "a1",
              t: "text",
              x: 123.456,
              y: 654.321,
              w: 100,
              h: 20,
              text: MARK_TEXT,
              font: "Arial",
              size: 12,
              c: "#123abc",
              bold: false,
              italic: false,
              align: "left",
            },
            { id: "a2", t: "whiteout", x: 1, y: 1, w: 1, h: 1, c: "#ffffff" },
          ],
          p3: [{ id: "a3", t: "line", c: "#000000", w: 1, a: [0, 0], b: [5, 5] }],
        },
        forms: { s1: { "12R": FORM_TEXT, "13R": true } },
      },
    };
  }

  it("calls it a pdf project and counts its parts", () => {
    const shape = redactProjectShape(pdfProject());
    expect(shape.kind).toBe("pdf");
    expect(shape.pdf).toEqual({ sources: 2, pages: 3, blankPages: 1, marks: 3, formValues: 2 });
    const text = buildReport(baseCtx({ project: pdfProject() }));
    expect(text).toContain("Project kind    pdf\n");
    expect(text).toContain("PDF sources     2\n");
    expect(text).toContain("PDF pages       3\n");
    expect(text).toContain("Blank pages     1\n");
    expect(text).toContain("PDF marks       3\n");
    expect(text).toContain("Form values     2\n");
  });

  it("gives no PDF counts for a video or image project", () => {
    expect(redactProjectShape(makeProject()).pdf).toBeUndefined();
    expect(buildReport(baseCtx({ project: makeProject() }))).not.toContain("PDF pages");
  });

  it("never prints a source path, a mark's text, a form value, a colour or a coordinate", () => {
    const text = buildReport(baseCtx({ project: pdfProject() }));
    for (const secret of [PDF_PATH, "Moshe", "lease agreement", "annex", MARK_TEXT, FORM_TEXT, "31415926", "#123abc", "123.456", "654.321"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("redacts a source path an error message names, though no media lists it", () => {
    const text = buildReport(
      baseCtx({
        project: pdfProject(),
        recentErrors: [{ at: 0, op: "Export", message: `Couldn't read ${PDF_PATH} as a PDF.` }],
      }),
    );
    expect(text).not.toContain("Moshe");
    expect(text).toContain("<file 1.pdf>");
  });

  it("never throws on a damaged pdf block", () => {
    for (const pdf of [null, "x", { sources: 5, pages: [null, 7], annots: { p: "x" }, forms: { s: null } }]) {
      const p = { ...pdfProject(), pdf } as unknown as ProjectFile;
      expect(() => buildReport(baseCtx({ project: p }))).not.toThrow();
      expect(redactProjectShape(p).pdf).toMatchObject({ formValues: 0 });
    }
  });
});
