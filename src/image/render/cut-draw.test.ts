// The Cut out drawing code (cut-draw.ts) and its loading slot (cut-slot.ts),
// driven through a recording Canvas2D double and a recording Path2D (vitest
// runs in node: there is no canvas). The outline geometry is the real one.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClipHole, ClipPiece, ClipTransform, MediaRef, ProjectFile } from "../../core/types";
import { DEFAULT_EXPORT_PRESET } from "../../core/types";
import { encodeOutline } from "../../core/cut-outline";
import type { Layer } from "../layers";

/* ---------------- recording doubles ---------------- */

let made = 0;
class FakePath {
  readonly ops: string[] = [];
  constructor() {
    made++;
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.ops.push(`rect(${x},${y},${w},${h})`);
  }
  moveTo(x: number, y: number): void {
    this.ops.push(`M${+x.toFixed(3)},${+y.toFixed(3)}`);
  }
  lineTo(x: number, y: number): void {
    this.ops.push(`L${+x.toFixed(3)},${+y.toFixed(3)}`);
  }
  bezierCurveTo(...a: number[]): void {
    this.ops.push(`C${a.map((n) => +n.toFixed(3)).join(",")}`);
  }
  closePath(): void {
    this.ops.push("Z");
  }
}

interface Call {
  op: string;
  args: unknown[];
  gco: string;
  fill: string;
  alpha: number;
  xf: string;
  clips: readonly string[];
}

class RecCtx {
  readonly calls: Call[] = [];
  globalCompositeOperation = "source-over";
  fillStyle = "#000000";
  globalAlpha = 1;
  imageSmoothingEnabled = false;
  imageSmoothingQuality = "low";
  private xf = "T(1,0,0,1,0,0)";
  private path = "";
  private clips: readonly string[] = [];
  private stack: { clips: readonly string[]; gco: string; fill: string; alpha: number; xf: string }[] = [];
  constructor(readonly canvas: { width: number; height: number; name: string }) {}
  private rec(op: string, args: unknown[] = []): void {
    this.calls.push({ op, args, gco: this.globalCompositeOperation, fill: this.fillStyle, alpha: this.globalAlpha, xf: this.xf, clips: this.clips });
  }
  ops(): string[] {
    return this.calls.map((c) => c.op);
  }
  save(): void {
    this.stack.push({ clips: this.clips, gco: this.globalCompositeOperation, fill: this.fillStyle, alpha: this.globalAlpha, xf: this.xf });
    this.rec("save");
  }
  restore(): void {
    const s = this.stack.pop();
    if (s) {
      this.clips = s.clips;
      this.globalCompositeOperation = s.gco;
      this.fillStyle = s.fill;
      this.globalAlpha = s.alpha;
      this.xf = s.xf;
    }
    this.rec("restore");
  }
  setTransform(...a: number[]): void {
    this.xf = `T(${a.map((n) => +n.toFixed(6)).join(",")})`;
    this.rec("setTransform", a);
  }
  beginPath(): void {
    this.path = "";
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.path = `rect(${x},${y},${w},${h})`;
  }
  clip(p?: FakePath, rule?: string): void {
    const what = p ? `path[${p.ops.join(" ")}]/${rule}` : this.path;
    this.clips = [...this.clips, what];
    this.rec("clip", [what]);
  }
  fill(p: FakePath, rule: string): void {
    this.rec("fill", [p.ops.join(" "), rule]);
  }
  clearRect(...a: number[]): void {
    this.rec("clearRect", a);
  }
  drawImage(src: { name?: string }, ...a: number[]): void {
    this.rec("drawImage", [src?.name ?? "?", ...a]);
  }
}

class FakeCanvas {
  static made: FakeCanvas[] = [];
  readonly name: string;
  private ctx: RecCtx | null = null;
  constructor(
    public width: number,
    public height: number,
  ) {
    this.name = `off${FakeCanvas.made.length}`;
    FakeCanvas.made.push(this);
  }
  getContext(): RecCtx {
    this.ctx ??= new RecCtx(this);
    return this.ctx;
  }
}

/* ---------------- the layers each test sets ---------------- */

let layers: Layer[] = [];
vi.mock("../layers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../layers")>()),
  layersOf: () => layers,
}));

import { drawCutPhoto, insidePiece, pieceThumb } from "./cut-draw";
import { releaseRenderScratch } from "./composite";
import type { RenderResources, ViewXf } from "./index";

/* ---------------- fixtures ---------------- */

function transform(over: Partial<ClipTransform> = {}): ClipTransform {
  return { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1, ...over };
}

function media(id: string): MediaRef {
  return { id, path: "photo.png", size: 9, mtimeMs: 3, kind: "image", duration: 0, hasAudio: false, width: 400, height: 300 };
}

function photo(trackId: string, over: { piece?: ClipPiece; holes?: ClipHole[]; transform?: ClipTransform; hidden?: boolean } = {}): Layer {
  const t = over.transform ?? transform();
  const m = media(`m-${trackId}`);
  const clip: Layer["clip"] = {
    id: `c-${trackId}`,
    mediaId: m.id,
    timelineStart: 0,
    srcIn: 0,
    srcOut: 1,
    speed: 1,
    transform: t,
    audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
  };
  if (over.piece) clip.piece = over.piece;
  if (over.holes) clip.holes = over.holes;
  return { trackId, clipId: clip.id, mediaId: m.id, kind: "photo", name: trackId, hidden: over.hidden ?? false, index: 0, clip, media: m, transform: t };
}

const DOC: ProjectFile = {
  schema: 3,
  kind: "image",
  app: "taroting",
  id: "p",
  name: "p",
  createdAt: "",
  modifiedAt: "",
  media: [],
  timeline: { fps: { num: 30, den: 1 }, width: 500, height: 400, tracks: [] },
  export: DEFAULT_EXPORT_PRESET,
  image: { background: "transparent" },
};

const ELLIPSE = { k: "ellipse" } as const;
/** a triangle in its box: (0,0), (1,0), (0,1) */
const TRIANGLE = { k: "polygon" as const, p: encodeOutline([0, 0, 1, 0, 0, 1], 3) };
const SRC = { name: "src", width: 400, height: 300 } as unknown as CanvasImageSource;
const BOX = { w: 400, h: 300 };
/** a layer matrix that is not the identity: scale 0.5, moved (30, 40) */
const M = [0.5, 0, 0, 0.5, 30, 40] as const;
const VIEW: ViewXf = { zoom: 2, panX: 7, panY: 11 };

function target(w = 1200, h = 1000): RecCtx {
  return new RecCtx({ width: w, height: h, name: "target" });
}

/** resources with the export's own scratch, recorded */
function exportRes(): { res: RenderResources; scratch: RecCtx; asked: [number, number][] } {
  const scratch = new RecCtx({ width: 2000, height: 2000, name: "scratch" });
  const asked: [number, number][] = [];
  const res: RenderResources = {
    photo: () => SRC,
    drawingRaster: () => null,
    cutScratch: (w, h) => {
      asked.push([w, h]);
      return scratch as unknown as OffscreenCanvasRenderingContext2D;
    },
  };
  return { res, scratch, asked };
}

function draw(ctx: RecCtx, l: Layer, res: RenderResources, m: readonly number[] = M, view: ViewXf = VIEW, alpha = 0.8): void {
  drawCutPhoto(ctx as unknown as CanvasRenderingContext2D, view, l, SRC, BOX, m as typeof M, alpha, res, DOC);
}

beforeEach(() => {
  made = 0;
  layers = [];
  FakeCanvas.made = [];
  vi.stubGlobal("Path2D", FakePath);
  vi.stubGlobal("OffscreenCanvas", FakeCanvas);
});

afterEach(() => {
  releaseRenderScratch();
  vi.unstubAllGlobals();
});

/* ---------------- drawing ---------------- */

describe("drawCutPhoto", () => {
  it("a piece without spots clips with its outline and uses no scratch", () => {
    const l = photo("pc", { piece: { box: [100, 50, 120, 80], shape: ELLIPSE }, transform: transform({ crop: { x: 100, y: 50, w: 120, h: 80 } }) });
    const { res, asked } = exportRes();
    const ctx = target();
    draw(ctx, l, res);
    expect(asked).toEqual([]);
    expect(FakeCanvas.made).toEqual([]);
    const img = ctx.calls.find((c) => c.op === "drawImage")!;
    expect(img.args).toEqual(["src", 0, 0, 400, 300]);
    expect(img.alpha).toBe(0.8);
    expect(img.xf).toBe("T(1,0,0,1,67,91)");
    // the crop window, then the ellipse traced into the cut box, nonzero
    expect(img.clips[0]).toBe("rect(100,50,120,80)");
    expect(img.clips[1]).toMatch(/^path\[M220,90 C.* Z\]\/nonzero$/);
    expect(ctx.ops().filter((o) => o === "save").length).toBe(ctx.ops().filter((o) => o === "restore").length);
  });

  it("a transparent spot is punched with destination-out and the cut's fill rule", () => {
    const l = photo("src", { holes: [{ of: "pc", box: [10, 20, 30, 40], shape: TRIANGLE }] });
    const { res, scratch } = exportRes();
    const ctx = target();
    draw(ctx, l, res);
    const fill = scratch.calls.find((c) => c.op === "fill")!;
    expect(fill.args).toEqual(["M10,20 L40,20 L10,60 Z", "nonzero"]);
    expect(fill.gco).toBe("destination-out");
    // the photo first, then the spot, on the scratch; the target gets the blit only
    expect(scratch.ops().indexOf("drawImage")).toBeLessThan(scratch.ops().indexOf("fill"));
    expect(ctx.ops().filter((o) => o === "drawImage")).toHaveLength(1);
    expect(ctx.calls.find((c) => c.op === "drawImage")!.args[0]).toBe("scratch");
    expect(ctx.calls.find((c) => c.op === "drawImage")!.alpha).toBe(0.8);
  });

  it("a colour spot is painted inside the crop", () => {
    const l = photo("src", {
      transform: transform({ crop: { x: 5, y: 6, w: 300, h: 200 } }),
      holes: [{ of: "pc", box: [10, 20, 30, 40], c: "#00ff00" }],
    });
    const { res, scratch } = exportRes();
    draw(target(), l, res);
    const fill = scratch.calls.find((c) => c.op === "fill")!;
    expect(fill.gco).toBe("source-over");
    expect(fill.fill).toBe("#00ff00");
    expect(fill.args).toEqual(["rect(10,20,30,40)", "nonzero"]);
    expect(fill.clips).toEqual(["rect(5,6,300,200)"]);
  });

  it("a colour that is not a stored colour reads as Transparent, never reaching fillStyle", () => {
    const l = photo("src", { holes: [{ of: "pc", box: [10, 20, 30, 40], c: "red" }] });
    const { res, scratch } = exportRes();
    draw(target(), l, res);
    const fill = scratch.calls.find((c) => c.op === "fill")!;
    expect(fill.gco).toBe("destination-out");
    expect(fill.fill).toBe("#000000");
  });

  it("a None spot draws nothing and needs no scratch", () => {
    const l = photo("src", { holes: [{ of: "pc", box: [10, 20, 30, 40], c: "none" }] });
    const { res, asked, scratch } = exportRes();
    const ctx = target();
    draw(ctx, l, res);
    expect(asked).toEqual([]);
    expect(scratch.calls).toEqual([]);
    const img = ctx.calls.find((c) => c.op === "drawImage")!;
    expect(img.args).toEqual(["src", 0, 0, 400, 300]);
    expect(ctx.calls.some((c) => c.op === "fill")).toBe(false);
  });

  it("the scratch is cleared and blitted over the layer's on-screen box only", () => {
    // window (40, 30, 200, 100) at scale 0.5 + (30, 40), view 2× + (7, 11):
    // x = 2·(0.5·40 + 30) + 7 = 107 … 2·(0.5·240 + 30) + 7 = 307
    // y = 2·(0.5·30 + 40) + 11 = 121 … 2·(0.5·130 + 40) + 11 = 221
    const l = photo("src", { transform: transform({ crop: { x: 40, y: 30, w: 200, h: 100 } }), holes: [{ of: "pc", box: [50, 40, 10, 10] }] });
    const res: RenderResources = { photo: () => SRC, drawingRaster: () => null };
    const ctx = target();
    draw(ctx, l, res);
    // the preview's shared scratch: made at the box's size and cleared over it
    expect(FakeCanvas.made).toHaveLength(1);
    expect([FakeCanvas.made[0]!.width, FakeCanvas.made[0]!.height]).toEqual([200, 100]);
    const shared = FakeCanvas.made[0]!.getContext();
    expect(shared.calls.find((c) => c.op === "clearRect")!.args).toEqual([0, 0, 200, 100]);
    // painted with the view shifted to the box's corner
    expect(shared.calls.find((c) => c.op === "drawImage")!.xf).toBe("T(1,0,0,1,-40,-30)");
    const blit = ctx.calls.find((c) => c.op === "drawImage")!;
    expect(blit.args).toEqual([FakeCanvas.made[0]!.name, 0, 0, 200, 100, 107, 121, 200, 100]);
    expect(blit.xf).toBe("T(1,0,0,1,0,0)");
  });

  it("the scratch box is cut to the target: nothing is drawn for a layer off it", () => {
    const l = photo("src", { holes: [{ of: "pc", box: [50, 40, 10, 10] }] });
    const { res, asked } = exportRes();
    const ctx = target(1200, 1000);
    draw(ctx, l, res, M, { zoom: 2, panX: 5000, panY: 0 });
    expect(asked).toEqual([]);
    expect(ctx.calls.some((c) => c.op === "drawImage")).toBe(false);
  });

  it("a spot whose visible piece is not ready is skipped when pieceReady says so, and drawn when the resources have no pieceReady", () => {
    const pc = photo("pc", { piece: { box: [10, 20, 30, 40] } });
    const src = photo("src", { holes: [{ of: "pc", box: [10, 20, 30, 40] }] });
    layers = [pc, src];
    const waiting: Layer[] = [];
    const preview: RenderResources = {
      photo: () => SRC,
      drawingRaster: () => null,
      pieceReady: (l) => {
        waiting.push(l);
        return false;
      },
    };
    const ctx = target();
    draw(ctx, src, preview);
    expect(waiting.map((l) => l.trackId)).toContain("pc");
    expect(FakeCanvas.made).toEqual([]);
    expect(ctx.calls.find((c) => c.op === "drawImage")!.args[0]).toBe("src");

    // a hidden piece does not hold its spot back: the spot belongs to the photo
    layers = [{ ...pc, hidden: true }, src];
    const ctx2 = target();
    draw(ctx2, src, preview);
    expect(ctx2.calls.find((c) => c.op === "drawImage")!.args[0]).toBe(FakeCanvas.made[0]!.name);

    const { res, scratch } = exportRes();
    layers = [pc, src];
    draw(target(), src, res);
    expect(scratch.calls.some((c) => c.op === "fill")).toBe(true);
  });

  it("the outline path is built once per spot across moves", () => {
    const piece: ClipPiece = { box: [10, 20, 30, 40], shape: ELLIPSE };
    const hole: ClipHole = { of: "x", box: [10, 20, 30, 40], shape: ELLIPSE, c: "#123456" };
    const { res } = exportRes();
    draw(target(), photo("pc", { piece, holes: [hole] }), res);
    expect(made).toBe(2);
    for (let i = 0; i < 10; i++) {
      draw(target(), photo("pc", { piece, holes: [hole], transform: transform({ x: i * 3, scale: 1 + i }) }), res, [1 + i, 0, 0, 1 + i, i * 3, 0]);
    }
    expect(made).toBe(2);
  });
});

/* ---------------- hit test and thumbnail ---------------- */

describe("insidePiece", () => {
  it("answers by the outline, not the box", () => {
    const l = photo("pc", { piece: { box: [100, 50, 120, 80], shape: ELLIPSE }, transform: transform({ crop: { x: 100, y: 50, w: 120, h: 80 } }) });
    expect(insidePiece(l, 160, 90)).toBe(true); // the centre
    expect(insidePiece(l, 103, 53)).toBe(false); // a corner of the box, outside the ellipse
    expect(insidePiece(l, 90, 90)).toBe(false); // outside the window
    const rect = photo("pr", { piece: { box: [100, 50, 120, 80] }, transform: transform({ crop: { x: 100, y: 50, w: 120, h: 80 } }) });
    expect(insidePiece(rect, 103, 53)).toBe(true);
  });

  it("is true for a layer that is not a piece (the caller's box test stands)", () => {
    expect(insidePiece(photo("ph"), 1, 1)).toBe(true);
  });
});

describe("pieceThumb", () => {
  it("draws nothing for a plain photo, so the panel draws it the plain way", () => {
    const g = target();
    expect(pieceThumb(g as unknown as CanvasRenderingContext2D, photo("ph"), SRC, 400, 300)).toBe(false);
    expect(g.calls).toEqual([]);
  });

  it("clips a piece by its outline and punches its spots into the row's canvas", () => {
    const l = photo("pc", {
      piece: { box: [0, 0, 200, 100], shape: TRIANGLE },
      holes: [
        { of: "a", box: [10, 10, 20, 20] },
        { of: "b", box: [30, 10, 20, 20], c: "none" },
        { of: "c", box: [50, 10, 20, 20], c: "#abcdef" },
      ],
      transform: transform({ crop: { x: 0, y: 0, w: 200, h: 100 } }),
    });
    const g = target();
    expect(pieceThumb(g as unknown as CanvasRenderingContext2D, l, SRC, 400, 300)).toBe(true);
    const img = g.calls.find((c) => c.op === "drawImage")!;
    expect(img.args).toEqual(["src", 0, 0, 400, 300]);
    expect(img.clips).toEqual(["rect(0,0,200,100)", "path[M0,0 L200,0 L0,100 Z]/nonzero"]);
    const fills = g.calls.filter((c) => c.op === "fill");
    expect(fills.map((f) => [f.args[0], f.gco, f.fill])).toEqual([
      ["rect(10,10,20,20)", "destination-out", "#000000"],
      ["rect(50,10,20,20)", "source-over", "#abcdef"],
    ]);
    expect(g.ops()[0]).toBe("save");
    expect(g.ops()[g.ops().length - 1]).toBe("restore");
  });
});

/* ---------------- the preview's readiness answer ---------------- */

describe("PreviewResources.pieceReady", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is true once the piece's file is held, and never starts a load", async () => {
    const { PreviewResources } = await import("./index");
    const { PhotoCache } = await import("./photos");
    const { createBlankImageProject } = await import("../../core/image-project");
    const held = new Map<string, Blob>();
    vi.spyOn(PhotoCache.prototype, "blobFor").mockImplementation((m: MediaRef) => held.get(m.path) ?? null);
    const loads = vi.spyOn(PhotoCache.prototype, "photo");
    const docP = createBlankImageProject("Ready", 640, 360, "transparent");
    const res = new PreviewResources(() => docP);
    const pc = photo("pc", { piece: { box: [10, 20, 30, 40] } });
    expect(res.pieceReady(pc)).toBe(false);
    held.set("photo.png", new Blob([new Uint8Array(1)]));
    expect(res.pieceReady(pc)).toBe(true);
    expect(loads).not.toHaveBeenCalled();
    res.dispose();
  });
});

/* ---------------- the slot ---------------- */

describe("cut-slot", () => {
  afterEach(() => {
    vi.doUnmock("./cut-draw");
    vi.resetModules();
  });

  it("loads the drawing code once and keeps it", async () => {
    vi.resetModules();
    const slot = await import("./cut-slot");
    expect(slot.cutDrawer()).toBeNull();
    const a = slot.loadCutDraw();
    const b = slot.loadCutDraw();
    expect(a).toBe(b);
    const d = await a;
    expect(slot.cutDrawer()).toBe(d);
    expect(typeof d.drawCutPhoto).toBe("function");
    await expect(slot.loadCutDraw()).resolves.toBe(d);
  });

  it("emptying the slot while a load is in flight still leaves the loaded code there", async () => {
    vi.resetModules();
    const slot = await import("./cut-slot");
    const p = slot.loadCutDraw();
    slot.setCutDrawer(null);
    const d = await p;
    expect(slot.cutDrawer()).toBe(d);
    expect(typeof d.insidePiece).toBe("function");
  });

  it("a drawer put in the slot while a load is in flight stays, and the load resolves to it", async () => {
    vi.resetModules();
    const slot = await import("./cut-slot");
    const p = slot.loadCutDraw();
    const fake = { drawCutPhoto: () => {}, insidePiece: () => true, pieceThumb: () => false } as unknown as import("./cut-slot").CutDraw;
    slot.setCutDrawer(fake);
    await expect(p).resolves.toBe(fake);
    expect(slot.cutDrawer()).toBe(fake);
  });

  it("a failed load is forgotten: the next call tries again", async () => {
    vi.resetModules();
    vi.doMock("./cut-draw", () => {
      throw new Error("chunk gone");
    });
    const slot = await import("./cut-slot");
    await expect(slot.loadCutDraw()).rejects.toThrow();
    expect(slot.cutDrawer()).toBeNull();
    vi.doUnmock("./cut-draw");
    vi.resetModules();
    const d = await slot.loadCutDraw();
    expect(slot.cutDrawer()).toBe(d);
  });
});
