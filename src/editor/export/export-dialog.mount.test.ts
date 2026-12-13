import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectSession } from "../../core/session";
import type { MediaRef, ProjectFile } from "../../core/types";
import { DEFAULT_EXPORT_PRESET } from "../../core/types";
import { installFakeDom, settle, type FakeDocument, type FakeElement } from "./dialog-fake-dom";

// The video export dialog mounted against the fake DOM in ./dialog-fake-dom,
// with the backend (export-ipc, core/ipc) and settings replaced by recorders.
// These are the behaviours that live inside the dialog's closure: what it
// renders from a crafted preset, what it persists (and when), where focus
// lands, and what the result views say.

const h = vi.hoisted(() => ({
  toasts: [] as { kind: string; message: string }[],
  settingsWrites: [] as Record<string, unknown>[],
  estimates: [] as Record<string, unknown>[],
  /** Paths `pathExists` answers true for. */
  onDisk: new Set<string>(),
  jobs: null as null | {
    onDone?: (e: { id: number; kind: string; output: Record<string, unknown> }) => void;
  },
  settings: { lastExportDir: null as string | null, defaultExportDir: null as string | null, hardwareAccel: true },
  /** The font runtime and `fonts_missing_glyphs`, as recorders. */
  fontEnsures: [] as unknown[],
  fontsGone: new Set<string>(),
  glyphAsks: [] as unknown[],
  glyphsLacking: [] as number[],
  /** startExport's arguments, per call */
  starts: [] as unknown[][],
  discards: [] as string[][],
  /** the window-close tasks the dialog registered */
  closeTasks: [] as (() => void | Promise<void>)[],
  /** how often ./text-rasters was loaded, and the preparations it was asked for */
  rasterLoads: 0,
  /** Project paths `isTempProjectPath` answers true for. */
  tempPaths: new Set<string>(),
  preps: [] as {
    aborted: () => boolean;
    release: (refs: { mediaId: string; key: string }[]) => void;
    fail: (message: string) => void;
  }[],
}));
vi.mock("../../fonts", () => ({
  ensureFonts: (reqs: unknown) => {
    h.fontEnsures.push(reqs);
    return Promise.resolve();
  },
  missingFonts: (reqs: { id: string }[]) => reqs.filter((r) => h.fontsGone.has(r.id)).map((r) => r.id),
}));

vi.mock("./export-ipc", () => ({
  detectEncoders: () => Promise.resolve({ h264: "h264_nvenc", hevc: "hevc_nvenc", av1: "libsvtav1", detail: [] }),
  estimateExport: (input: Record<string, unknown>) => {
    h.estimates.push(input);
    return Promise.resolve({ bytes: 1000, exact: false });
  },
  pathExists: (p: string) => Promise.resolve(h.onDisk.has(p)),
  saveFileDialog: () => Promise.resolve(null),
  startExport: (...args: unknown[]) => {
    h.starts.push(args);
    return Promise.resolve(7);
  },
  putTextRaster: () => Promise.reject(new Error("the preparation is faked")),
  discardTextRasters: (keys: string[]) => {
    h.discards.push([...keys]);
    return Promise.resolve();
  },
  cancelJob: () => Promise.resolve(true),
  revealInExplorer: () => Promise.resolve(),
  setTaskbarProgress: () => Promise.resolve(),
  clearTaskbarProgress: () => Promise.resolve(),
}));
vi.mock("../../core/ipc", () => ({
  appVersion: () => Promise.resolve("0.0.0"),
  describeError: (e: unknown) => String(e),
  errorDetail: (e: unknown) => ({ code: "", message: String(e) }),
  ipc: {
    exportFailureReport: () => Promise.reject(new Error("n/a")),
    saveDiagnosticReport: () => Promise.resolve(""),
    fontsMissingGlyphs: (items: unknown[]) => {
      h.glyphAsks.push(items);
      return Promise.resolve(items.map(() => h.glyphsLacking));
    },
  },
  onJobEvents: (handlers: typeof h.jobs) => {
    h.jobs = handlers;
    return Promise.resolve(() => {});
  },
}));
vi.mock("../../core/session", () => ({
  settingsStore: { get: () => h.settings },
  updateSettings: (patch: Record<string, unknown>) => {
    h.settingsWrites.push(patch);
    return Promise.resolve();
  },
  ProjectSession: class {},
}));
vi.mock("../../core/app-close", () => ({
  registerCloseTask: (task: () => void | Promise<void>) => {
    h.closeTasks.push(task);
    return () => {
      h.closeTasks = h.closeTasks.filter((t) => t !== task);
    };
  },
}));
// The preparation of styled texts, held open until the test releases it; at
// release it answers as the real one does at its last check (null once
// aborted).
vi.mock("./text-rasters", () => {
  h.rasterLoads++;
  return {
    prepareTextRasters: (_media: unknown, _timeline: unknown, aborted: () => boolean) =>
      new Promise((resolve, reject) => {
        h.preps.push({ aborted, release: (refs) => resolve(aborted() ? null : refs), fail: (message) => reject(new Error(message)) });
      }),
  };
});
vi.mock("../../core/open-media", () => ({
  isTempProjectPath: (p: string) => Promise.resolve(h.tempPaths.has(p)),
}));
vi.mock("../../ui/icons", () => ({ icon: () => "" }));
vi.mock("../../ui/errors", () => ({
  detailPane: () => (globalThis as unknown as { document: FakeDocument }).document.createElement("div"),
  recentErrors: () => [],
  recordError: () => {},
}));
vi.mock("../../ui/toast", () => ({
  toast: {
    info: (message: string) => void h.toasts.push({ kind: "info", message }),
    error: (message: string) => void h.toasts.push({ kind: "error", message }),
    refuse: (message: string) => void h.toasts.push({ kind: "refuse", message }),
  },
}));

const { openExportDialog, HW_FALLBACK_NOTE, MISSING_FOLDER, codecsForFormat } = await import("./export-dialog");
type AfterReplace = import("./export-dialog").AfterReplace;

let doc: FakeDocument;
let uninstall: () => void;
let closer: (() => void) | null = null;

beforeEach(() => {
  ({ doc, uninstall } = installFakeDom());
  h.toasts = [];
  h.settingsWrites = [];
  h.estimates = [];
  h.onDisk = new Set();
  h.jobs = null;
  h.settings = { lastExportDir: null, defaultExportDir: null, hardwareAccel: true };
  h.fontEnsures = [];
  h.fontsGone = new Set();
  h.glyphAsks = [];
  h.glyphsLacking = [];
  h.starts = [];
  h.discards = [];
  h.closeTasks = [];
  h.preps = [];
  h.tempPaths = new Set();
});
afterEach(() => {
  closer?.();
  closer = null;
  uninstall();
});

const video = (id: string, hasAudio: boolean): MediaRef => ({
  id,
  path: `D:\\Footage\\${id}.mp4`,
  size: 1,
  mtimeMs: 1,
  kind: "video",
  duration: 10,
  hasAudio,
  width: 1280,
  height: 720,
});
const textMedia = (id: string, text: string, fontId?: string): MediaRef => ({
  id,
  path: "Text",
  size: 0,
  mtimeMs: 0,
  kind: "image",
  duration: 5,
  hasAudio: false,
  width: 400,
  height: 90,
  generator: {
    type: "text",
    text,
    fontFamily: "Arial",
    sizePx: 64,
    color: "#ffffff",
    bold: false,
    italic: false,
    ...(fontId === undefined ? {} : { fontId }),
  },
});

function project(over: { export?: unknown; media?: MediaRef[]; mediaId?: string } = {}): ProjectFile {
  const media = over.media ?? [video("clip", false)];
  return {
    schema: 2,
    app: "taroting",
    id: "p1",
    name: "Harbour cut",
    createdAt: "",
    modifiedAt: "",
    media,
    timeline: {
      fps: { num: 30, den: 1 },
      width: 1280,
      height: 720,
      tracks: [
        {
          id: "v1",
          kind: "video",
          name: "V1",
          muted: false,
          clips: [
            {
              id: "c1",
              mediaId: over.mediaId ?? media[0]!.id,
              timelineStart: 0,
              srcIn: 0,
              srcOut: 4,
              speed: 1,
              audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
            },
          ],
        },
      ],
    },
    export: ("export" in over ? over.export : { ...DEFAULT_EXPORT_PRESET }) as ProjectFile["export"],
  } as ProjectFile;
}

interface FakeSession {
  project: ProjectFile;
  blockLeave: string | null;
  replaced: number;
  replace(p: ProjectFile): void;
  path: string;
  temp: { get(): boolean };
}

function open(
  p: ProjectFile = project(),
  opts: { path?: string; temp?: boolean; afterReplace?: AfterReplace } = {},
): { s: FakeSession; $: (sel: string) => FakeElement } {
  const s: FakeSession = {
    project: p,
    blockLeave: null,
    replaced: 0,
    replace(next) {
      this.project = next;
      this.replaced++;
    },
    path: opts.path ?? "D:\\Projects\\Harbour cut.trt",
    temp: { get: () => opts.temp === true },
  };
  closer = openExportDialog({
    session: s as unknown as ProjectSession,
    ...(opts.afterReplace ? { afterReplace: opts.afterReplace } : {}),
  });
  const backdrop = doc.body.children[doc.body.children.length - 1]!;
  return {
    s,
    $: (sel) => {
      const el = backdrop.querySelector(sel);
      if (!el) throw new Error(`no ${sel}`);
      return el;
    },
  };
}

/** Destination field + Export click, then let the async flow run. */
async function exportTo(d: ReturnType<typeof open>, folder: string): Promise<void> {
  d.$("#ex-folder").typeText(folder);
  d.$("#ex-run").click();
  await settle();
}

describe("export dialog: a crafted preset (C115)", () => {
  it("renders a crafted preset as plain values, adding no markup of its own", () => {
    const d = open(
      project({
        export: {
          format: "mp4",
          vcodec: "h264",
          resolution: { w: '640" onfocus="x', h: 360 },
          fps: '30" autofocus data-pwn="1',
          videoBitrate: '8000"><img src=x>',
          audioBitrate: '<b id="injected">',
          useHardware: true,
        },
      }),
    );
    const all = doc.body.querySelectorAll("*");
    for (const el of all) {
      for (const a of el.attributeNames()) expect(["onfocus", "autofocus", "data-pwn"], a).not.toContain(a);
    }
    expect(doc.body.querySelectorAll("img")).toHaveLength(0);
    expect(doc.body.querySelector("#injected")).toBeNull();
    // The form is all there, on its defaults for the fields that were garbage.
    expect(d.$("#ex-res").value).toBe("original");
    expect(d.$("#ex-fps").value).toBe("original");
    expect(d.$("#ex-vbr-mode").value).toBe("auto");
  });

  it("opens on defaults for a null preset and a null resolution instead of throwing or painting nothing", () => {
    const a = open(project({ export: null }));
    expect(a.$("#ex-name").value).toBe("Harbour cut");
    closer!();
    const b = open(project({ export: { ...DEFAULT_EXPORT_PRESET, resolution: null } }));
    expect(b.$("#ex-res").value).toBe("original");
    expect(b.$("#ex-run")).toBeTruthy();
  });
});

describe("export dialog: the destination (C116)", () => {
  it("refuses a folder that is not a full path, and remembers nothing", async () => {
    const d = open();
    await exportTo(d, "Videos");
    expect(h.toasts).toEqual([{ kind: "refuse", message: "Enter a full folder path, like C:\\Videos, or choose one." }]);
    expect(h.settingsWrites).toEqual([]);
    expect(d.s.replaced).toBe(0);
    expect(h.jobs).toBeNull();
  });

  it("refuses a full path to a folder that does not exist, and remembers nothing", async () => {
    const d = open();
    await exportTo(d, "E:\\Nowhere");
    expect(h.toasts).toEqual([{ kind: "refuse", message: MISSING_FOLDER }]);
    expect(h.settingsWrites).toEqual([]);
    expect(d.s.replaced).toBe(0);
  });

  it("remembers a folder that exists, then exports into it", async () => {
    h.onDisk.add("E:\\Out");
    const d = open();
    await exportTo(d, "E:\\Out");
    expect(h.toasts).toEqual([]);
    expect(h.settingsWrites).toEqual([{ lastExportDir: "E:\\Out" }]);
    expect(d.s.replaced).toBe(1);
    expect(d.$("#ex-cancel")).toBeTruthy();
  });

  it("refuses an empty file name as a refusal, not a recorded error", async () => {
    h.onDisk.add("E:\\Out");
    const d = open();
    d.$("#ex-name").typeText("");
    await exportTo(d, "E:\\Out");
    expect(h.toasts).toEqual([{ kind: "refuse", message: "Please enter a file name." }]);
  });
});

describe("export dialog: the overwrite strip keeps focus inside (C118)", () => {
  it("Cancel on the strip puts focus on Export, not on <body>", async () => {
    h.onDisk.add("E:\\Out");
    h.onDisk.add("E:\\Out\\Harbour cut.mp4");
    const d = open();
    await exportTo(d, "E:\\Out");
    const cancel = d.$('[data-w="cancel"]');
    cancel.focus();
    cancel.click();
    expect(doc.body.querySelector('[data-w="cancel"]')).toBeNull();
    expect(doc.activeElement.id).toBe("ex-run");
  });

  it("Rename with no free name left keeps focus inside and writes nothing", async () => {
    h.onDisk.add("E:\\Out");
    h.onDisk.add("E:\\Out\\Harbour cut.mp4");
    const d = open();
    await exportTo(d, "E:\\Out");
    // Every numbered candidate is taken too.
    const real = h.onDisk;
    h.onDisk = { has: (p: string) => p.startsWith("E:\\Out") } as unknown as Set<string>;
    const rename = d.$('[data-w="rename"]');
    rename.focus();
    rename.click();
    await settle(40);
    h.onDisk = real;
    expect(h.toasts.map((t) => t.message)).toContain("Couldn't find a free file name.");
    expect(doc.activeElement.id).toBe("ex-run");
    expect(h.jobs).toBeNull();
  });
});

describe("export dialog: the running and finished views", () => {
  async function run(d: ReturnType<typeof open>): Promise<void> {
    h.onDisk.add("E:\\Out");
    await exportTo(d, "E:\\Out");
  }

  it("progress Cancel is a plain button, not destructive red (C119)", async () => {
    const d = open();
    await run(d);
    const cancel = d.$("#ex-cancel");
    expect(cancel.className.split(" ")).toContain("btn");
    expect(cancel.className).not.toContain("btn--danger");
    expect(doc.activeElement.id).toBe("ex-cancel");
  });

  it("says so, calmly, when the backend redid a hardware export in software (C120)", async () => {
    const d = open();
    await run(d);
    h.jobs!.onDone!({ id: 7, kind: "export", output: { path: "E:\\Out\\Harbour cut.mp4", hwFallback: true } });
    expect(d.$("#ex-hw-fallback").textContent).toBe(HW_FALLBACK_NOTE);
    // A note, not a choice: Reveal and Close are the only buttons.
    expect(d.$("#ex-footer").querySelectorAll("button").map((b) => b.textContent)).toEqual(["Reveal in Explorer", "Close"]);
  });

  it("says nothing extra after an ordinary export", async () => {
    const d = open();
    await run(d);
    h.jobs!.onDone!({ id: 7, kind: "export", output: { path: "E:\\Out\\Harbour cut.mp4" } });
    expect(doc.body.querySelector("#ex-hw-fallback")).toBeNull();
    expect(doc.body.querySelector(".export-result__title")!.textContent).toBe("Exported");
  });
});

describe("export dialog: the estimate is told about silence (C121)", () => {
  it("sends hasAudio false for a project with no audible clip, and true once one is", async () => {
    open(project({ media: [video("clip", false)] }));
    await new Promise((r) => setTimeout(r, 350));
    expect(h.estimates.at(-1)!.hasAudio).toBe(false);
    closer!();
    open(project({ media: [video("clip", true)] }));
    await new Promise((r) => setTimeout(r, 350));
    expect(h.estimates.at(-1)!.hasAudio).toBe(true);
  });
});

describe("export dialog: text the export font cannot draw (C122)", () => {
  it("shows a note quoting the characters, and leaves Export alone", () => {
    const d = open(project({ media: [textMedia("t", "Party 🎉 time")] }));
    const note = d.$("#ex-glyph-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("🎉");
    expect(d.$("#ex-run").disabled).toBe(false);
  });

  it("stays hidden for text the font draws", () => {
    const d = open(project({ media: [textMedia("t", "Party time — Ωmega")] }));
    expect(d.$("#ex-glyph-note").hidden).toBe(true);
  });

  it("asks nothing of the font runtime or Rust for text in the six fonts", async () => {
    open(project({ media: [textMedia("t", "Party 🎉 time")] }));
    await settle();
    expect(h.fontEnsures).toEqual([]);
    expect(h.glyphAsks).toEqual([]);
  });
});

describe("export dialog: text in a library or installed font", () => {
  it("asks the font's own file once, then quotes what it cannot draw", async () => {
    h.glyphsLacking = [0x4e2d];
    // Arial's table lacks both Han characters; the font's file only the first.
    const d = open(project({ media: [textMedia("t", "Hi 中 文", "lib:Inter")] }));
    const note = d.$("#ex-glyph-note");
    // Nothing is claimed before the file has answered.
    expect(note.hidden).toBe(true);
    await settle();
    expect(h.glyphAsks).toEqual([[{ id: "lib:Inter", bold: false, italic: false, text: "Hi 中 文" }]]);
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("中");
    expect(note.textContent).not.toContain("文");
    expect(d.$("#ex-run").disabled).toBe(false);
  });

  it("names a font that is not on this PC and the font the export uses instead", async () => {
    h.fontsGone.add("lib:Gone");
    const d = open(project({ media: [textMedia("t", "Plain words", "lib:Gone")] }));
    await settle();
    expect(d.$("#ex-glyph-note").textContent).toBe(
      "Font Gone isn't on this PC, so the export uses Arial in its place.",
    );
    // A font with no file is not asked about.
    expect(h.glyphAsks).toEqual([]);
    expect(h.fontEnsures).toHaveLength(1);
  });
});

describe("export dialog: styled texts are drawn as pictures first (0.9.6)", () => {
  const styled = (): MediaRef => {
    const m = textMedia("t", "Hello world");
    return { ...m, generator: { ...m.generator!, runs: [{ s: 6, e: 11, c: "#ff3300" }] } } as MediaRef;
  };
  const REFS = [{ mediaId: "t", key: "0123456789abcdef" }];
  async function run(d: ReturnType<typeof open>): Promise<void> {
    h.onDisk.add("E:\\Out");
    await exportTo(d, "E:\\Out");
  }

  // First in this describe on purpose: nothing earlier in the file exports a
  // styled text, so the module has never been loaded when this runs.
  it("never loads the picture code for a project without styled text, and sends the spec alone", async () => {
    const d = open(project({ media: [textMedia("t", "Hello world")] }));
    await run(d);
    expect(h.rasterLoads).toBe(0);
    expect(h.preps).toEqual([]);
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0]).toHaveLength(1);
    expect(d.$("#ex-cancel")).toBeTruthy();
  });

  it("prepares the pictures before the job starts, and hands their refs to it", async () => {
    const d = open(project({ media: [styled()] }));
    await run(d);
    expect(h.rasterLoads).toBe(1);
    expect(h.preps).toHaveLength(1);
    // The progress view is up, no job yet.
    expect(h.starts).toEqual([]);
    expect(d.$("#ex-cancel")).toBeTruthy();
    h.preps[0]!.release(REFS);
    await settle();
    expect(h.starts).toHaveLength(1);
    expect(h.starts[0]![1]).toEqual(REFS);
    expect(h.discards).toEqual([]);
  });

  it("Cancel while preparing returns to the form with a toast and starts nothing", async () => {
    const d = open(project({ media: [styled()] }));
    await run(d);
    d.$("#ex-cancel").click();
    await settle();
    expect(h.preps[0]!.aborted()).toBe(true);
    h.preps[0]!.release(REFS);
    await settle();
    expect(h.starts).toEqual([]);
    expect(h.toasts).toEqual([{ kind: "info", message: "Export canceled" }]);
    expect(d.$("#ex-run")).toBeTruthy();
    expect(d.s.blockLeave).toBeNull();
    // The hold's close task went with it.
    expect(h.closeTasks).toEqual([]);
  });

  it("Cancel while a picture that then fails is drawn still returns to the form", async () => {
    const d = open(project({ media: [styled()] }));
    await run(d);
    d.$("#ex-cancel").click();
    await settle();
    h.preps[0]!.fail("A styled text is too large to export. Make it smaller, or remove the styles from part of it.");
    await settle();
    expect(h.starts).toEqual([]);
    expect(h.toasts).toEqual([{ kind: "info", message: "Export canceled" }]);
    expect(d.$("#ex-run")).toBeTruthy();
    expect(d.s.blockLeave).toBeNull();
  });

  it("a window close while preparing starts no job", async () => {
    const d = open(project({ media: [styled()] }));
    await run(d);
    expect(h.closeTasks).toHaveLength(1);
    const closing = h.closeTasks[0]!();
    await settle();
    expect(h.preps[0]!.aborted()).toBe(true);
    h.preps[0]!.release(REFS);
    await closing;
    await settle();
    expect(h.starts).toEqual([]);
    expect(h.toasts).toEqual([]);
    expect(d.$("#ex-run")).toBeTruthy();
  });

  it("a window close landing after the preparation's last check starts no job and drops its pictures", async () => {
    const d = open(project({ media: [styled()] }));
    await run(d);
    // The preparation answers its refs (not aborted yet) and the close task
    // runs before the dialog has seen that answer.
    h.preps[0]!.release(REFS);
    const closing = h.closeTasks[0]!();
    await closing;
    await settle();
    expect(h.starts).toEqual([]);
    expect(h.discards).toEqual([["0123456789abcdef"]]);
    expect(d.$("#ex-run")).toBeTruthy();
  });
});

describe("export dialog: Replace the original", () => {
  // Every value differs from its neighbour: the original is a MOV (upper-case
  // extension) in D:\Footage, the project remembers WebM + AV1, the last export
  // folder is E:\Out, and the project is called something else again.
  const TEMP_TRT = "C:\\Users\\u\\AppData\\Local\\Taroting\\tmp-projects\\Harbour Walk.trt";
  const ORIGINAL = "D:\\Footage\\Harbour Walk.MOV";

  const sound = (): MediaRef => ({ ...video("voice", true), path: "D:\\Footage\\Voice memo.m4a", kind: "audio" });
  const walk = (path = ORIGINAL): MediaRef => ({ ...video("walk", true), path });

  function replaceProject(media: MediaRef[] = [sound(), textMedia("t1", "Hello"), walk()]): ProjectFile {
    return project({
      media,
      mediaId: "walk",
      export: { ...DEFAULT_EXPORT_PRESET, format: "webm", vcodec: "av1", videoBitrate: 5000 },
    });
  }

  function recorder(): AfterReplace & { settled: number; heldAtSettle: (string | null)[]; left: string[] } {
    const r = {
      settled: 0,
      heldAtSettle: [] as (string | null)[],
      left: [] as string[],
      session: null as FakeSession | null,
      settle() {
        r.settled++;
        r.heldAtSettle.push(r.session?.blockLeave ?? null);
      },
      leave(path: string) {
        r.left.push(path);
      },
    };
    return r;
  }

  async function openEligible(
    p: ProjectFile = replaceProject(),
    over: { temp?: boolean; path?: string; afterReplace?: AfterReplace | null } = {},
  ): Promise<ReturnType<typeof open> & { r: ReturnType<typeof recorder> }> {
    h.settings = { lastExportDir: "E:\\Out", defaultExportDir: null, hardwareAccel: true };
    h.onDisk.add("E:\\Out");
    h.onDisk.add(ORIGINAL);
    h.tempPaths.add(TEMP_TRT);
    const r = recorder();
    const after = over.afterReplace === null ? undefined : (over.afterReplace ?? r);
    const d = open(p, { temp: over.temp ?? true, path: over.path ?? TEMP_TRT, ...(after ? { afterReplace: after } : {}) });
    (r as unknown as { session: FakeSession }).session = d.s;
    await settle();
    return { ...d, r };
  }

  const choiceShown = (): boolean => doc.body.querySelector("#ex-save") !== null || doc.body.querySelector("#ex-save-row") !== null;

  it("is offered for a temporary project of one video, beside a sound and a text", async () => {
    const d = await openEligible();
    expect(d.$("#ex-save").querySelectorAll("button").map((b) => b.textContent)).toEqual([
      "Save as a new video",
      "Replace the original",
    ]);
    expect(d.$('[data-save="new"]').className).toContain("btn--on");
    expect(d.$('[data-save="replace"]').className).not.toContain("btn--on");
    expect(d.$("#ex-run").textContent).toBe("Export");
  });

  describe("is not rendered at all", () => {
    it("for a project whose session is not temporary", async () => {
      await openEligible(replaceProject(), { temp: false });
      expect(choiceShown()).toBe(false);
    });
    it("for a project whose file is not in the temporary projects folder", async () => {
      await openEligible(replaceProject(), { path: "D:\\Projects\\Harbour Walk.trt" });
      expect(choiceShown()).toBe(false);
    });
    it("for a project with two videos", async () => {
      await openEligible(replaceProject([sound(), walk(), { ...video("pier", false), path: "D:\\Footage\\Pier.mp4" }]));
      expect(choiceShown()).toBe(false);
    });
    it("for a project with no file video (the text does not count)", async () => {
      await openEligible(replaceProject([sound(), { ...textMedia("t1", "Hello"), kind: "video", path: ORIGINAL }]));
      expect(choiceShown()).toBe(false);
    });
    it("for an MKV", async () => {
      h.onDisk.add("D:\\Footage\\Harbour Walk.mkv");
      await openEligible(replaceProject([sound(), walk("D:\\Footage\\Harbour Walk.mkv")]));
      expect(choiceShown()).toBe(false);
    });
    it("for a video that is no longer on disk", async () => {
      await openEligible(replaceProject([sound(), walk("D:\\Footage\\Gone.mov")]));
      expect(choiceShown()).toBe(false);
    });
    it("for a screen that cannot act on a replace", async () => {
      await openEligible(replaceProject(), { afterReplace: null });
      expect(choiceShown()).toBe(false);
    });
  });

  it("Replace locks the format to the original's and the destination to the original itself", async () => {
    const d = await openEligible();
    d.$('[data-save="replace"]').click();
    const formats = d.$("#ex-format").querySelectorAll("button");
    expect(formats.filter((b) => b.className.includes("btn--on")).map((b) => b.dataset.format)).toEqual(["mov"]);
    expect(formats.every((b) => b.disabled)).toBe(true);
    expect(d.$("#ex-codec").querySelectorAll("option").map((o) => o.getAttribute("value"))).toEqual(codecsForFormat("mov"));
    expect(d.$("#ex-codec").value).toBe("hevc");
    expect(d.$("#ex-name").value).toBe("Harbour Walk");
    expect(d.$("#ex-name").disabled).toBe(true);
    expect(d.$("#ex-ext").textContent).toBe(".MOV");
    expect(d.$("#ex-folder").value).toBe("D:\\Footage");
    expect(d.$("#ex-folder").disabled).toBe(true);
    expect(d.$("#ex-choose").disabled).toBe(true);
    expect(d.$("#ex-outpath").textContent).toBe(ORIGINAL);
    expect(d.$("#ex-replace-note").textContent).toBe("The original goes to the Recycle Bin.");
    expect(d.$("#ex-run").textContent).toBe("Replace original");
    // A click on a locked format changes nothing.
    d.$('[data-format="gif"]').dispatch("click");
    expect(d.$("#ex-outpath").textContent).toBe(ORIGINAL);
    // Quality stays free.
    expect(d.$("#ex-res").disabled).toBe(false);
    expect(d.$("#ex-vbr").value).toBe("5000");
  });

  it("the run asks for a replace of that path, shows no overwrite strip, and saves no Replace into the settings", async () => {
    const d = await openEligible();
    d.$('[data-save="replace"]').click();
    d.$("#ex-run").click();
    await settle();
    expect(doc.body.querySelector("[data-w]")).toBeNull();
    expect(h.starts).toHaveLength(1);
    const spec = h.starts[0]![0] as Record<string, unknown> & { preset: Record<string, unknown> };
    expect(spec.replaceOriginal).toBe(true);
    expect(spec.outPath).toBe(ORIGINAL);
    expect(spec.preset.format).toBe("mov");
    expect(spec.preset.vcodec).toBe("hevc");
    expect(spec.preset.videoBitrate).toBe(5000);
    // The remembered folder is not touched, and the project keeps its own format.
    expect(h.settingsWrites).toEqual([]);
    expect(d.s.project.export).toMatchObject({ format: "webm", vcodec: "av1", videoBitrate: 5000 });
  });

  it("an ordinary run sends no replace flag", async () => {
    const d = await openEligible();
    d.$("#ex-run").click();
    await settle();
    const spec = h.starts[0]![0] as Record<string, unknown>;
    expect("replaceOriginal" in spec).toBe(false);
    expect(spec.outPath).toBe("E:\\Out\\Harbour cut.webm");
  });

  it("switching back restores the format, codec, name and folder the user had", async () => {
    const d = await openEligible();
    d.$("#ex-name").typeText("Ferry day");
    d.$('[data-save="replace"]').click();
    d.$('[data-save="new"]').click();
    const formats = d.$("#ex-format").querySelectorAll("button");
    expect(formats.filter((b) => b.className.includes("btn--on")).map((b) => b.dataset.format)).toEqual(["webm"]);
    expect(formats.some((b) => b.disabled)).toBe(false);
    expect(d.$("#ex-codec").value).toBe("av1");
    expect(d.$("#ex-name").value).toBe("Ferry day");
    expect(d.$("#ex-name").disabled).toBe(false);
    expect(d.$("#ex-folder").value).toBe("E:\\Out");
    expect(d.$("#ex-outpath").textContent).toBe("E:\\Out\\Ferry day.webm");
    expect(doc.body.querySelector("#ex-replace-note")).toBeNull();
    expect(d.$("#ex-run").textContent).toBe("Export");
  });

  async function replaceRun(): Promise<Awaited<ReturnType<typeof openEligible>>> {
    const d = await openEligible();
    d.$('[data-save="replace"]').click();
    d.$("#ex-run").click();
    await settle();
    return d;
  }

  it("after a replace: settled while the export still holds the project, then its one way on leaves for the new video", async () => {
    const d = await replaceRun();
    h.jobs!.onDone!({ id: 7, kind: "export", output: { path: ORIGINAL, replaced: true } });
    expect(d.r.settled).toBe(1);
    expect(d.r.heldAtSettle[0]).not.toBeNull();
    expect(d.s.blockLeave).toBeNull();
    expect(d.$("#ex-replaced").textContent).toBe("Replaced Harbour Walk.MOV. The original is in the Recycle Bin.");
    expect(d.$("#ex-footer").querySelectorAll("button").map((b) => b.textContent)).toEqual(["Show video"]);
    expect(doc.activeElement.id).toBe("ex-show");
    expect(d.r.left).toEqual([]);
    d.$("#ex-show").click();
    expect(d.r.left).toEqual([ORIGINAL]);
    expect(doc.body.querySelector(".export-modal")).toBeNull();
  });

  it("after a replace, Escape leaves for the new video too", async () => {
    const d = await replaceRun();
    h.jobs!.onDone!({ id: 7, kind: "export", output: { path: ORIGINAL, replaced: true } });
    doc.key("Escape");
    expect(d.r.left).toEqual([ORIGINAL]);
    expect(doc.body.querySelector(".export-modal")).toBeNull();
  });

  it("when the original could not be replaced: says why and where the new video is, and the project stays", async () => {
    const d = await replaceRun();
    const beside = "D:\\Footage\\Harbour Walk (new).MOV";
    h.jobs!.onDone!({
      id: 7,
      kind: "export",
      output: { path: beside, notReplaced: "The file is open in another program." },
    });
    expect(d.$("#ex-not-replaced").textContent).toBe(
      "The original could not be replaced: The file is open in another program. The new video was saved as Harbour Walk (new).MOV.",
    );
    expect(d.r.settled).toBe(0);
    expect(d.$("#ex-footer").querySelectorAll("button").map((b) => b.textContent)).toEqual(["Reveal in Explorer", "Close"]);
    d.$("[data-close-btn]").click();
    expect(doc.body.querySelector(".export-modal")).toBeNull();
    expect(d.r.left).toEqual([]);
  });

  it("an ordinary export's done payload never settles or leaves the project", async () => {
    const d = await openEligible();
    d.$("#ex-run").click();
    await settle();
    h.jobs!.onDone!({ id: 7, kind: "export", output: { path: "E:\\Out\\Harbour cut.webm", replaced: true } });
    expect(d.r.settled).toBe(0);
    expect(doc.body.querySelector("#ex-replaced")).toBeNull();
    expect(d.$("#ex-footer").querySelectorAll("button").map((b) => b.textContent)).toEqual(["Reveal in Explorer", "Close"]);
  });

  it("is never remembered: the next opening starts on Save as a new video", async () => {
    const d = await replaceRun();
    h.jobs!.onDone!({
      id: 7,
      kind: "export",
      output: { path: "D:\\Footage\\Harbour Walk (new).MOV", notReplaced: "busy" },
    });
    d.$("[data-close-btn]").click();
    closer = null;
    const again = open(d.s.project, { temp: true, path: TEMP_TRT, afterReplace: recorder() });
    await settle();
    expect(again.$('[data-save="new"]').className).toContain("btn--on");
    expect(again.$("#ex-run").textContent).toBe("Export");
    expect(again.$("#ex-outpath").textContent).toBe("E:\\Out\\Harbour cut.webm");
  });
});
