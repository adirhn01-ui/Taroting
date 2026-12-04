import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPhotoImageProject } from "../core/image-project";
import { Store } from "../core/store";
import type { Clip, ClipTransform, ProjectFile } from "../core/types";
import { findLayer, insertLayer, layersOf, setLayerTransform, setPieceFill, type Layer } from "./layers";
import { setCutDrawer, type CutDraw } from "./render/cut-slot";

// maxRenderSize belongs to the renderer; the panel only words its answer.
vi.mock("./render/export", () => ({
  maxRenderSize: (w: number, h: number) =>
    w * h > 268_435_456
      ? { w: Math.floor(w / 2), h: Math.floor(h / 2), reduced: true }
      : { w, h, reduced: false },
}));

const { dropGap, dropIndex, layerSubLabel, mountLayersPanel, thumbDensity } = await import("./layers-panel");

function layer(kind: Layer["kind"], w: number, h: number): Layer {
  return {
    trackId: "t", clipId: "c", mediaId: "m", kind, name: "n", hidden: false, index: 0,
    clip: {} as Layer["clip"],
    media: { id: "m", path: "p", size: 0, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: w, height: h },
    transform: { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 },
  };
}

describe("row drag reorder", () => {
  // Four rows of uneven heights (midpoints 17, 58, 101, 139), so a gap test
  // cannot pass by dividing evenly.
  const mids = [17, 58, 101, 139];

  it("the gap is the number of rows whose midpoint is above the pointer", () => {
    expect(dropGap(mids, 3)).toBe(0);
    expect(dropGap(mids, 17.5)).toBe(1);
    expect(dropGap(mids, 100)).toBe(2);
    expect(dropGap(mids, 138)).toBe(3);
    expect(dropGap(mids, 400)).toBe(4);
  });

  it("maps a gap to the index the layer ends at (its own two gaps = stay)", () => {
    // dragging row 1 (second from the top)
    expect(dropIndex(1, 0)).toBe(0); // to the very top
    expect(dropIndex(1, 1)).toBe(1); // the gap above itself: no move
    expect(dropIndex(1, 2)).toBe(1); // the gap below itself: no move
    expect(dropIndex(1, 3)).toBe(2); // below the next row
    expect(dropIndex(1, 4)).toBe(3); // to the bottom
    // dragging the top row below the photo underneath it
    expect(dropIndex(0, 2)).toBe(1);
  });
});

describe("layer sub-label", () => {
  it("names the kind and a photo's pixel size", () => {
    expect(layerSubLabel(layer("photo", 4032, 3024), 0)).toBe("Photo · 4032×3024");
    expect(layerSubLabel(layer("solid", 641, 361), 0)).toBe("Solid color · 641×361");
    expect(layerSubLabel(layer("drawing", 641, 361), 1)).toBe("Drawing · 1 stroke");
    expect(layerSubLabel(layer("drawing", 641, 361), 12)).toBe("Drawing · 12 strokes");
  });

  it("says when a photo is too big to render at full size", () => {
    expect(layerSubLabel(layer("photo", 20000, 15000), 0)).toBe(
      "Photo · 20000×15000 · exports at 10000×7500",
    );
  });
});

/* ------------------------------------------------------------------ */
/* Cut-outs (0.9.7)                                                    */
/* ------------------------------------------------------------------ */

const T0: ClipTransform = { rotate: 0, flipH: false, flipV: false, scale: 1, x: 0, y: 0, opacity: 1 };

describe("layer sub-label: a cut-out", () => {
  it("reads Cut-out and its piece box, rounded, not the photo's size", () => {
    // not square, not at 0, not whole px
    const l = layer("photo", 4032, 3024);
    l.clip = { piece: { box: [10.2, 5, 411.6, 299.5] } } as Clip;
    expect(layerSubLabel(l, 0)).toBe("Cut-out · 412×300");
  });

  it("the photo a cut was taken from is still a photo", () => {
    const l = layer("photo", 4032, 3024);
    l.clip = { holes: [{ of: "x", box: [1, 2, 3, 4] }] } as Clip;
    expect(layerSubLabel(l, 0)).toBe("Photo · 4032×3024");
  });
});

describe("thumbDensity", () => {
  it("is the composite's density: the scale along the denser axis, times the zoom", () => {
    expect(thumbDensity({ ...T0, scale: 0.5 }, 0.37)).toBeCloseTo(0.5 * 0.37, 12);
    // squished taller: the vertical axis is the denser one
    expect(thumbDensity({ ...T0, scale: 0.5, sy: 3 }, 0.37)).toBeCloseTo(1.5 * 0.37, 12);
    // squished flatter: the width still needs scale
    expect(thumbDensity({ ...T0, scale: 0.5, sy: 0.25 }, 0.37)).toBeCloseTo(0.5 * 0.37, 12);
    // a crafted scale asks for something the cache can hit
    expect(thumbDensity({ ...T0, scale: Number.NaN }, 0.37)).toBeCloseTo(0.37, 12);
  });
});

/* -------- the panel mounted on a small fake DOM -------- */

type Handler = (e: unknown) => void;

/** A row thumbnail's 2D context: counts the plain photo draws. */
class Ctx2D {
  drawn = 0;
  imageSmoothingQuality = "";
  setTransform(): void {}
  clearRect(): void {}
  beginPath(): void {}
  rect(): void {}
  clip(): void {}
  transform(): void {}
  drawImage(): void {
    this.drawn++;
  }
}

class El {
  readonly tagName: string;
  children: El[] = [];
  parentNode: El | null = null;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  cls = new Set<string>();
  attrs = new Map<string, string>();
  innerHTML = "";
  textContent = "";
  title = "";
  hidden = false;
  inert = false;
  tabIndex = -1;
  id = "";
  type = "";
  width = 0;
  height = 0;
  /** one per redraw attempt (drawPhotoThumb asks for its context first) */
  contextCalls = 0;
  g = new Ctx2D();
  private listeners = new Map<string, Set<Handler>>();
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  set className(v: string) {
    this.cls = new Set(v.split(" ").filter(Boolean));
  }
  get className(): string {
    return [...this.cls].join(" ");
  }
  classList = {
    add: (c: string) => void this.cls.add(c),
    remove: (c: string) => void this.cls.delete(c),
    toggle: (c: string, on?: boolean) => {
      const want = on ?? !this.cls.has(c);
      if (want) this.cls.add(c);
      else this.cls.delete(c);
      return want;
    },
    contains: (c: string) => this.cls.has(c),
  };
  addEventListener(t: string, fn: Handler): void {
    if (!this.listeners.has(t)) this.listeners.set(t, new Set());
    this.listeners.get(t)!.add(fn);
  }
  removeEventListener(t: string, fn: Handler): void {
    this.listeners.get(t)?.delete(fn);
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  appendChild(c: El): El {
    c.remove();
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  append(...cs: El[]): void {
    for (const c of cs) this.appendChild(c);
  }
  insertBefore(c: El, ref: El | null): El {
    c.remove();
    c.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(c);
    else this.children.splice(i, 0, c);
    return c;
  }
  replaceChildren(...cs: El[]): void {
    for (const c of [...this.children]) c.remove();
    this.append(...cs);
  }
  remove(): void {
    if (!this.parentNode) return;
    const s = this.parentNode.children;
    s.splice(s.indexOf(this), 1);
    this.parentNode = null;
  }
  contains(n: unknown): boolean {
    return n === this || this.children.some((c) => c.contains(n));
  }
  getContext(): Ctx2D {
    this.contextCalls++;
    return this.g;
  }
  find(pred: (e: El) => boolean): El | undefined {
    for (const c of this.children) {
      if (pred(c)) return c;
      const d = c.find(pred);
      if (d) return d;
    }
    return undefined;
  }
}

describe("layers panel: cut-out thumbnails", () => {
  beforeEach(() => {
    vi.stubGlobal("Element", El);
    vi.stubGlobal("HTMLElement", El);
    vi.stubGlobal("document", {
      createElement: (t: string) => new El(t),
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {}, devicePixelRatio: 1 });
  });
  afterEach(() => {
    setCutDrawer(null);
    vi.unstubAllGlobals();
  });

  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const BOX: [number, number, number, number] = [120.4, 40, 411.6, 299.7];

  function withClip(p: ProjectFile, trackId: string, fn: (c: Clip) => Clip): ProjectFile {
    const tracks = p.timeline.tracks.map((t) => (t.id === trackId ? { ...t, clips: [fn(t.clips[0]!)] } : t));
    return { ...p, timeline: { ...p.timeline, tracks } };
  }

  /** A 1000×500 photo with a cut-out above it (its spot on the photo), and
   *  the panel mounted over them. */
  function mount() {
    let p = createPhotoImageProject("p", {
      path: "C:/p.png", size: 1, mtimeMs: 0, kind: "image", duration: 0, hasAudio: false, width: 1000, height: 500,
    });
    const photo = layersOf(p)[0]!;
    const made = insertLayer(
      p,
      "Cut-out 1",
      { ...photo.media, id: "piece-media" },
      { ...photo.transform, scale: 0.5, x: 13, y: -7, crop: { x: 120, y: 40, w: 412, h: 300 } },
      photo.trackId,
      { piece: { box: BOX } },
    );
    p = withClip(made.project, photo.trackId, (c) => ({ ...c, holes: [{ of: made.trackId, box: BOX }] }));
    const store = new Store<ProjectFile>(p);
    const session = {
      store,
      get project() {
        return store.get();
      },
      commit(fn: (p: ProjectFile) => ProjectFile) {
        store.set(fn(store.get()));
      },
    };
    const photoCalls: number[] = [];
    const pixels = { bitmap: true };
    const ctx = {
      session,
      selection: new Store<string | null>(null),
      mode: new Store<"idle" | "crop-image" | "crop-layer">("idle"),
      view: { store: new Store({ zoom: 0.37, panX: 0, panY: 0, dpr: 1, stageW: 800, stageH: 600 }) },
      res: {
        photo: (_l: unknown, density: number) => {
          photoCalls.push(density);
          return pixels;
        },
        status: () => ({ state: "ready" }),
        onChange: () => () => {},
      },
      requestRender: () => {},
      registerOverlay: () => () => {},
    };
    const host = new El("div");
    const handle = mountLayersPanel(host as never, ctx as never);
    const thumb = (id: string) =>
      host.find((e) => e.dataset.track === id)!.find((e) => e.cls.has("imged-layer__thumb"))!;
    return { store, host, handle, photoCalls, photoId: photo.trackId, pieceId: made.trackId, thumb, pixels };
  }

  it("a Fill behind change repaints the photo's thumbnail, and nothing else", async () => {
    const t = mount();
    const photo = (): number => t.thumb(t.photoId).contextCalls;
    const piece = (): number => t.thumb(t.pieceId).contextCalls;
    const [p0, c0] = [photo(), piece()];
    expect(p0).toBe(1);
    t.store.set(setPieceFill(t.store.get(), t.pieceId, "none"));
    await flush();
    expect([photo(), piece()]).toEqual([p0 + 1, c0]);
    t.store.set(setPieceFill(t.store.get(), t.pieceId, "#00ff00"));
    await flush();
    expect(photo()).toBe(p0 + 2);
    // a move of the piece: neither thumbnail depends on it
    t.store.set(setLayerTransform(t.store.get(), t.pieceId, { x: 99 }));
    await flush();
    expect([photo(), piece()]).toEqual([p0 + 2, c0]);
    t.handle.dispose();
  });

  it("a squish repaints the piece's thumbnail and asks the composite's density", async () => {
    const t = mount();
    const c0 = t.thumb(t.pieceId).contextCalls;
    t.store.set(setLayerTransform(t.store.get(), t.pieceId, { sy: 3 }));
    await flush();
    expect(t.thumb(t.pieceId).contextCalls).toBe(c0 + 1);
    expect(t.photoCalls.at(-1)).toBeCloseTo(0.5 * 3 * 0.37, 12);
    t.handle.dispose();
  });

  it("hands a piece and a photo with spots to the cut drawing code, which may decline", async () => {
    const seen: { l: Layer; sw: number; sh: number; g: unknown; src: unknown }[] = [];
    let answer = true;
    setCutDrawer({
      pieceThumb: (g: unknown, l: Layer, src: unknown, sw: number, sh: number) => {
        seen.push({ g, l, src, sw, sh });
        return answer;
      },
    } as unknown as CutDraw);
    const t = mount();
    const ids = seen.map((s) => s.l.trackId).sort();
    expect(ids).toEqual([t.photoId, t.pieceId].sort());
    for (const s of seen) {
      expect([s.sw, s.sh, s.src]).toEqual([1000, 500, t.pixels]);
      expect(s.g).toBe(t.thumb(s.l.trackId).g);
      // it drew: the plain photo is not drawn under it
      expect(t.thumb(s.l.trackId).g.drawn).toBe(0);
    }
    // declined: the row draws the plain way
    answer = false;
    t.store.set(setPieceFill(t.store.get(), t.pieceId, "none"));
    await flush();
    expect(t.thumb(t.photoId).g.drawn).toBe(1);
    t.handle.dispose();
  });

  it("without the cut drawing code a cut layer draws plain, and again once it has loaded", async () => {
    const t = mount();
    expect(t.thumb(t.pieceId).g.drawn).toBe(1);
    expect(t.thumb(t.photoId).g.drawn).toBe(1);
    const asked: string[] = [];
    setCutDrawer({ pieceThumb: (_g: unknown, l: Layer) => (asked.push(l.trackId), true) } as unknown as CutDraw);
    // any later paint of the rows notices the code arrived (here: a rename),
    // for both cut layers: the piece and the photo that holds its spot
    const renamed = t.store.get();
    t.store.set({
      ...renamed,
      timeline: { ...renamed.timeline, tracks: renamed.timeline.tracks.map((tr) => (tr.id === t.pieceId ? { ...tr, name: "Lid" } : tr)) },
    });
    await flush();
    expect(asked.sort()).toEqual([t.photoId, t.pieceId].sort());
    expect(findLayer(t.store.get(), t.pieceId)!.name).toBe("Lid");
    t.handle.dispose();
  });
});
