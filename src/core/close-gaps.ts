// Close gaps: remove the empty time from a video timeline, or pull selected
// clips back against the clip before them. Pure: returns a NEW ProjectFile
// with structural sharing, or `p` itself when nothing would move (the
// session's "no change" signal, so a no-op pushes no undo step).
//
// Only `Clip.timelineStart` and `Marker.t` are ever rewritten. Keyframes are
// in source time and fades are clip-local, so everything attached to a clip
// moves with it by changing its start alone.

import type { Clip, Marker, ProjectFile, Track } from "./types";
import { clipEnd } from "./time";

/** Shorter than this is not a gap (the same tolerance as project.ts EPS). */
export const GAP_EPS = 1e-6;

/** A stretch [start, end) of timeline time. */
export interface Span {
  start: number;
  end: number;
}

/** Every stretch from 0:00 to the end of the last clip where EVERY track is
 *  empty, in time order, disjoint. Muted tracks count as occupied. Never
 *  includes the open tail after the last clip. */
export function emptySpans(tracks: readonly Track[]): Span[] {
  const intervals: Array<[number, number]> = [];
  for (const t of tracks) for (const c of t.clips) intervals.push([c.timelineStart, clipEnd(c)]);
  intervals.sort((a, b) => a[0] - b[0]);
  const spans: Span[] = [];
  let cursor = 0;
  for (const [start, end] of intervals) {
    if (start - cursor > GAP_EPS) spans.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  return spans;
}

/** Where time `t` lands once `spans` (from emptySpans) are removed. A time
 *  inside a span lands on that span's (shifted) start. Monotone, >= 0. */
export function mapTime(t: number, spans: readonly Span[]): number {
  let shift = 0;
  for (const s of spans) {
    if (s.end <= t) shift += s.end - s.start;
    else {
      if (s.start < t) shift += t - s.start;
      break;
    }
  }
  return Math.max(0, t - shift);
}

/** Rebuild `p` with per-track placements; `place` returns the new start for
 *  a clip given the end of the previous placed clip on its track. Keeps every
 *  untouched clip and track object, and returns `p` when nothing moved. */
function placeClips(p: ProjectFile, place: (c: Clip, cursor: number) => number): ProjectFile {
  let moved = false;
  const tracks = p.timeline.tracks.map((track) => {
    let cursor = 0;
    let changed = false;
    const clips = track.clips.map((c) => {
      const start = place(c, cursor);
      const placed = start === c.timelineStart ? c : { ...c, timelineStart: start };
      if (placed !== c) changed = true;
      cursor = clipEnd(placed);
      return placed;
    });
    if (!changed) return track;
    moved = true;
    return { ...track, clips };
  });
  return moved ? { ...p, timeline: { ...p.timeline, tracks } } : p;
}

/** Nothing selected: remove every empty span, shift clips and markers. */
export function closeAllGaps(p: ProjectFile): ProjectFile {
  if (p.kind !== undefined) return p;
  const spans = emptySpans(p.timeline.tracks);
  if (spans.length === 0) return p;
  // The cursor clamp (rippleDelete's) only guards float error: clips of one
  // occupied block all shift by the same amount, so layers stay lined up.
  const project = placeClips(p, (c, cursor) => Math.max(cursor, mapTime(c.timelineStart, spans)));
  const markers = p.timeline.markers;
  if (markers === undefined) return project;
  let markersChanged = false;
  const mapped = markers.map((m): Marker => {
    const t = mapTime(m.t, spans);
    if (t === m.t) return m;
    markersChanged = true;
    return { ...m, t };
  });
  if (!markersChanged) return project;
  return { ...project, timeline: { ...project.timeline, markers: mapped } };
}

/** Selected clips: each moves back to the end of the clip before it on its
 *  own track (or 0:00); unselected clips never move. Markers stay. */
export function packClips(p: ProjectFile, ids: ReadonlySet<string>): ProjectFile {
  if (p.kind !== undefined || ids.size === 0) return p;
  // Walking each track with the end of the previous PLACED clip as the cursor
  // makes an unselected clip a wall: a selected clip only moves into the empty
  // stretch right before it, so it can never reach an unselected one.
  return placeClips(p, (c, cursor) =>
    ids.has(c.id) && c.timelineStart - cursor > GAP_EPS ? cursor : c.timelineStart,
  );
}

/** The editor's one entry point: an empty set means closeAllGaps. */
export function closeGaps(p: ProjectFile, ids: ReadonlySet<string>): ProjectFile {
  return ids.size === 0 ? closeAllGaps(p) : packClips(p, ids);
}
