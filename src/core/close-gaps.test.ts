import { describe, expect, it } from "vitest";
import { closeAllGaps, closeGaps, emptySpans, GAP_EPS, mapTime, packClips } from "./close-gaps";
import { addMedia, checkInvariants, createProject } from "./project";
import { clipEnd, timelineDuration } from "./time";
import type { Clip, Marker, ProjectFile, Track } from "./types";

/* ---------------- fixtures ---------------- */

type Kind = "video" | "audio";
type TrackSpec = [Kind, Array<[number, number]>] | [Kind, Array<[number, number]>, { muted: true }];

/** A video project whose tracks hold the given [start, duration] clips. One
 *  image media backs every clip (a still has no duration bound, so any length
 *  is legal). Track ids are v0, v1, … / a0, a1, …; clip ids `<track>-<n>`. */
function proj(tracks: TrackSpec[], markers?: number[]): ProjectFile {
  const base = createProject("Close gaps");
  const { project, media } = addMedia(base, {
    path: "D:/stills/card.png",
    size: 1,
    mtimeMs: 1,
    kind: "image",
    duration: 0,
    width: 640,
    height: 360,
    hasAudio: false,
  });
  const counts = { video: 0, audio: 0 };
  const built: Track[] = tracks.map(([kind, clips, opts]) => {
    const id = `${kind[0]}${counts[kind]++}`;
    return {
      id,
      kind,
      name: id,
      muted: opts?.muted ?? false,
      clips: clips.map(
        ([start, dur], n): Clip => ({
          id: `${id}-${n}`,
          mediaId: media.id,
          timelineStart: start,
          srcIn: 0,
          srcOut: dur,
          speed: 1,
          audio: { volume: 1, muted: false, fadeInSec: 0, fadeOutSec: 0, gainOffsetDb: 0, detached: false },
        }),
      ),
    };
  });
  const timeline = { ...project.timeline, tracks: built };
  if (markers) timeline.markers = markers.map((t, i): Marker => ({ id: `m${i}`, t, color: i % 6 }));
  return { ...project, timeline };
}

const starts = (p: ProjectFile, trackId: string): number[] =>
  p.timeline.tracks.find((t) => t.id === trackId)!.clips.map((c) => c.timelineStart);
const markerTimes = (p: ProjectFile): number[] => (p.timeline.markers ?? []).map((m) => m.t);

/* ---------------- emptySpans ---------------- */

describe("emptySpans", () => {
  const cases: Array<[string, TrackSpec[], Array<[number, number]>]> = [
    ["no clips", [["video", []]], []],
    ["one clip at 0", [["video", [[0, 2]]]], []],
    ["one clip at 2: the lead-in is a span", [["video", [[2, 2]]]], [[0, 2]]],
    ["a gap on the only layer", [["video", [[0, 2], [5, 2]]]], [[2, 5]]],
    [
      "another layer covers the gap",
      [
        ["video", [[0, 2], [5, 2]]],
        ["audio", [[1, 5]]],
      ],
      [],
    ],
    ["touching clips", [["video", [[0, 2], [2, 1]]]], []],
    ["a gap shorter than GAP_EPS", [["video", [[0, 2], [2 + 5e-7, 1]]]], []],
    [
      "a muted layer still occupies time",
      [
        ["video", [[0, 2], [5, 2]]],
        ["audio", [[1, 5]], { muted: true }],
      ],
      [],
    ],
    [
      "spans across several layers, in time order",
      [
        ["video", [[1, 1], [8, 1]]],
        ["audio", [[4, 2]]],
      ],
      [
        [0, 1],
        [2, 4],
        [6, 8],
      ],
    ],
  ];
  for (const [name, tracks, want] of cases) {
    it(name, () => {
      expect(emptySpans(proj(tracks).timeline.tracks)).toEqual(want.map(([start, end]) => ({ start, end })));
    });
  }
});

/* ---------------- mapTime ---------------- */

describe("mapTime", () => {
  const spans = [
    { start: 0, end: 1 },
    { start: 3, end: 5 },
  ];
  const table: Array<[number, number]> = [
    [0, 0],
    [0.5, 0],
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 2],
    [5, 2],
    [8, 5],
    [100, 97],
  ];
  for (const [t, want] of table) {
    it(`${t} -> ${want}`, () => expect(mapTime(t, spans)).toBe(want));
  }
  it("is the identity with no spans", () => expect(mapTime(7.25, [])).toBe(7.25));
});

/* ---------------- closeAllGaps ---------------- */

describe("closeAllGaps", () => {
  it("removes every all-layer gap, the lead-in included, and moves the markers with the time", () => {
    const p = proj(
      [
        ["video", [[1, 2], [5, 2]]],
        ["audio", [[6, 3]]],
      ],
      [0.5, 4, 8, 12],
    );
    const out = closeAllGaps(p);
    expect(starts(out, "v0")).toEqual([0, 2]);
    expect(starts(out, "a0")).toEqual([3]);
    expect(markerTimes(out)).toEqual([0, 2, 5, 9]);
    expect(timelineDuration(out.timeline)).toBe(6);
  });

  it("keeps video, text and sound lined up: one block shifts by one amount", () => {
    const p = proj([
      ["video", [[2, 2]]],
      ["video", [[2.5, 0.5]]],
      ["audio", [[2, 2]]],
    ]);
    const out = closeAllGaps(p);
    expect(starts(out, "v0")).toEqual([0]);
    expect(starts(out, "v1")).toEqual([0.5]);
    expect(starts(out, "a0")).toEqual([0]);
  });

  it("returns the same project when there is nothing to close, and for image projects", () => {
    const tight = proj([["video", [[0, 2], [2, 3]]]]);
    expect(closeAllGaps(tight)).toBe(tight);
    const image = { ...proj([["video", [[3, 2]]]]), kind: "image" as const };
    expect(closeAllGaps(image)).toBe(image);
  });

  it("shares every untouched object, and a moved clip keeps its keyframes and audio", () => {
    const p0 = proj([
      ["video", [[0, 3], [5, 2]]],
      ["audio", [[0, 1]]],
    ]);
    const moved = p0.timeline.tracks[0]!.clips[1]!;
    const withKf: Clip = { ...moved, keyframes: { opacity: [{ t: 0.5, v: 0.2 }] } };
    const p: ProjectFile = {
      ...p0,
      timeline: {
        ...p0.timeline,
        tracks: [{ ...p0.timeline.tracks[0]!, clips: [p0.timeline.tracks[0]!.clips[0]!, withKf] }, p0.timeline.tracks[1]!],
      },
    };
    const out = closeAllGaps(p);
    expect(out.timeline.tracks[1]).toBe(p.timeline.tracks[1]); // audio track never moved
    expect(out.timeline.tracks[0]!.clips[0]).toBe(p.timeline.tracks[0]!.clips[0]); // first clip at 0
    const after = out.timeline.tracks[0]!.clips[1]!;
    expect(after.timelineStart).toBe(3);
    expect(after.keyframes).toBe(withKf.keyframes);
    expect(after.audio).toBe(withKf.audio);
    expect(out.media).toBe(p.media);
  });

  it("leaves absent markers absent", () => {
    const out = closeAllGaps(proj([["video", [[2, 1]]]]));
    expect("markers" in out.timeline).toBe(false);
  });

  it("keeps the same marker array when no marker moves", () => {
    const p = proj([["video", [[0, 1], [3, 1]]]], [0.5]);
    const out = closeAllGaps(p);
    expect(out.timeline.markers).toBe(p.timeline.markers);
  });

  it("leaves a timeline with no gap and valid invariants", () => {
    const p = proj(
      [
        ["video", [[1, 1], [4, 2], [9, 0.5]]],
        ["video", [[4.5, 1]]],
        ["audio", [[7, 1]]],
      ],
      [0.25, 3, 6.5, 20],
    );
    const out = closeAllGaps(p);
    expect(emptySpans(out.timeline.tracks)).toEqual([]);
    expect(checkInvariants(out)).toEqual([]);
  });
});

/* ---------------- packClips ---------------- */

describe("packClips", () => {
  const table: Array<[string, TrackSpec[], string[], Record<string, number[]>]> = [
    ["the second clip comes back to the first", [["video", [[0, 2], [5, 2]]]], ["v0-1"], { v0: [0, 2] }],
    ["the first clip of a layer goes to 0:00", [["video", [[3, 1]]]], ["v0-0"], { v0: [0] }],
    [
      "an unselected clip is a wall",
      [["video", [[0, 1], [3, 1], [6, 1]]]],
      ["v0-2"],
      { v0: [0, 3, 4] },
    ],
    [
      "selected neighbours pack as a chain",
      [["video", [[0, 1], [3, 1], [6, 1]]]],
      ["v0-1", "v0-2"],
      { v0: [0, 1, 2] },
    ],
    [
      "each selected clip packs on its own layer only",
      [
        ["video", [[0, 1], [4, 1]]],
        ["audio", [[0, 2], [7, 1]]],
      ],
      ["v0-1", "a0-1"],
      { v0: [0, 1], a0: [0, 2] },
    ],
  ];
  for (const [name, tracks, ids, want] of table) {
    it(name, () => {
      const p = proj(tracks, [2.5, 6]);
      const out = packClips(p, new Set(ids));
      for (const [track, s] of Object.entries(want)) expect(starts(out, track)).toEqual(s);
      expect(out.timeline.markers).toBe(p.timeline.markers);
      expect(checkInvariants(out)).toEqual([]);
    });
  }

  it("returns the same project for a clip already touching, an unknown id, an empty set and image projects", () => {
    const p = proj([["video", [[0, 2], [2, 2]]]]);
    expect(packClips(p, new Set(["v0-1"]))).toBe(p);
    expect(packClips(p, new Set(["nope"]))).toBe(p);
    expect(packClips(p, new Set())).toBe(p);
    const image = { ...proj([["video", [[3, 2]]]]), kind: "image" as const };
    expect(packClips(image, new Set(["v0-0"]))).toBe(image);
  });

  it("never moves another layer's clips or a track it did not change", () => {
    const p = proj([
      ["video", [[0, 1], [5, 1]]],
      ["video", [[2, 1]]],
    ]);
    const out = packClips(p, new Set(["v0-1"]));
    expect(out.timeline.tracks[1]).toBe(p.timeline.tracks[1]);
    expect(out.timeline.tracks[0]!.clips[0]).toBe(p.timeline.tracks[0]!.clips[0]);
  });
});

/* ---------------- closeGaps dispatch ---------------- */

describe("closeGaps", () => {
  const p = proj(
    [
      ["video", [[1, 1], [5, 1]]],
      ["audio", [[2, 1]]],
    ],
    [4],
  );
  it("an empty set closes every gap", () => {
    expect(closeGaps(p, new Set())).toEqual(closeAllGaps(p));
    expect(starts(closeGaps(p, new Set()), "v0")).toEqual([0, 2]);
  });
  it("a set packs just those clips", () => {
    expect(closeGaps(p, new Set(["v0-1"]))).toEqual(packClips(p, new Set(["v0-1"])));
    expect(starts(closeGaps(p, new Set(["v0-1"])), "v0")).toEqual([1, 2]);
    expect(starts(closeGaps(p, new Set(["v0-1"])), "a0")).toEqual([2]);
  });
});

/* ---------------- fuzz ---------------- */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Total length covered by at least one clip. */
function unionLength(p: ProjectFile): number {
  const iv = p.timeline.tracks.flatMap((t) => t.clips.map((c) => [c.timelineStart, clipEnd(c)] as const));
  iv.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cs = -Infinity;
  let ce = -Infinity;
  for (const [s, e] of iv) {
    if (s > ce) {
      if (ce > cs) total += ce - cs;
      cs = s;
      ce = e;
    } else ce = Math.max(ce, e);
  }
  if (ce > cs) total += ce - cs;
  return total;
}

describe("fuzz", () => {
  it("500 random timelines keep their invariants, order and lengths", () => {
    const rnd = mulberry32(0x6a9c05);
    // Every time sits on a 0.25 s grid, so no gap is below GAP_EPS and every
    // sum is exact in binary floating point.
    const q = (n: number): number => Math.floor(rnd() * n) * 0.25;
    for (let iter = 0; iter < 500; iter++) {
      const nTracks = 1 + Math.floor(rnd() * 4);
      const specs: TrackSpec[] = [];
      for (let k = 0; k < nTracks; k++) {
        // the first layer is video; video layers stay a prefix
        const kind: Kind = k === 0 || (specs[k - 1]![0] === "video" && rnd() < 0.5) ? "video" : "audio";
        const clips: Array<[number, number]> = [];
        let at = q(12);
        const n = Math.floor(rnd() * 5);
        for (let j = 0; j < n; j++) {
          const dur = 0.25 + q(12);
          clips.push([at, dur]);
          at += dur + q(8);
        }
        specs.push(rnd() < 0.2 ? [kind, clips, { muted: true }] : [kind, clips]);
      }
      const markers = Array.from({ length: Math.floor(rnd() * 5) }, () => q(120)).sort((a, b) => a - b);
      const p = proj(specs, markers);
      expect(checkInvariants(p)).toEqual([]);

      const all = closeAllGaps(p);
      expect(checkInvariants(all)).toEqual([]);
      expect(emptySpans(all.timeline.tracks)).toEqual([]);
      const mt = markerTimes(all);
      for (let i = 1; i < mt.length; i++) expect(mt[i]!).toBeGreaterThanOrEqual(mt[i - 1]!);
      expect(Math.abs(timelineDuration(all.timeline) - unionLength(p))).toBeLessThan(1e-9);

      const ids = new Set<string>();
      for (const t of p.timeline.tracks) for (const c of t.clips) if (rnd() < 0.4) ids.add(c.id);
      const packed = packClips(p, ids);
      expect(checkInvariants(packed)).toEqual([]);
      for (const [ti, t] of p.timeline.tracks.entries()) {
        t.clips.forEach((c, ci) => {
          const after = packed.timeline.tracks[ti]!.clips[ci]!;
          if (ids.has(c.id)) expect(after.timelineStart).toBeLessThanOrEqual(c.timelineStart);
          else expect(after).toBe(c);
        });
      }
      expect(packed.timeline.markers).toBe(p.timeline.markers);
    }
  });

  it("GAP_EPS is project.ts's overlap tolerance", () => expect(GAP_EPS).toBe(1e-6));
});
