// The video export's pictures of styled texts (0.9.6). A text with styled
// parts is drawn by the WebView, with the very layout the stage uses, into a
// PNG of exactly its media box (the box drawtext renders a plain text into),
// and handed to the backend, which feeds it to ffmpeg as a still. A plain
// text never comes here: it keeps drawtext.
//
// Loaded on demand by the export dialog, and only for a project holding a
// styled text, so a session that never exports one never parses this file.

import { activeRuns, genFontRequests, type TextGen } from "../../core/gen-text-runs";
import type { MediaRef, Timeline } from "../../core/types";
import { ensureFonts, fontsReady } from "../../fonts";
import { forgetTextMetrics, rasterStyledText } from "../media/styled-text";
import { discardTextRasters, putTextRaster, type TextRasterRef } from "./export-ipc";

/** A side of a media box the picture can be drawn at: a finite whole number
 *  of pixels, at least one. */
const wholeSide = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

/** The styled texts (activeRuns) a clip uses, once each, in media order,
 *  with a usable box (finite whole width/height >= 1). A styled text without
 *  one (only a crafted file) exports in its base style through drawtext. */
export function styledTextMedia(media: readonly MediaRef[], timeline: Timeline): MediaRef[] {
  const used = new Set<string>();
  for (const t of timeline.tracks) for (const c of t.clips) used.add(c.mediaId);
  const seen = new Set<string>();
  const out: MediaRef[] = [];
  for (const m of media) {
    const g = m.generator;
    if (g?.type !== "text" || typeof g.text !== "string" || !used.has(m.id) || seen.has(m.id)) continue;
    if (!activeRuns(g) || !wholeSide(m.width) || !wholeSide(m.height)) continue;
    seen.add(m.id);
    out.push(m);
  }
  return out;
}

/**
 * Paint each styled text a clip uses into a PNG of its media box and hand it
 * to the backend. Resolves the refs for start_export ([] when there are
 * none), or null when `aborted()` turned true (everything already handed
 * over is discarded first). Rejects with the raster error
 * (RASTER_TOO_LARGE, …) after discarding what it handed over.
 *
 * One media at a time, so at most one picture is held at once.
 */
export async function prepareTextRasters(
  media: readonly MediaRef[],
  timeline: Timeline,
  aborted: () => boolean,
): Promise<TextRasterRef[] | null> {
  const refs: TextRasterRef[] = [];
  const dropAll = (): Promise<void> =>
    refs.length === 0 ? Promise.resolve() : discardTextRasters(refs.map((r) => r.key)).catch(() => {});
  try {
    for (const m of styledTextMedia(media, timeline)) {
      if (aborted()) {
        await dropAll();
        return null;
      }
      const g = m.generator as TextGen;
      const w = m.width as number;
      const h = m.height as number;
      // Only a font still loading is waited for, and only then are the cached
      // metrics wiped: a caption-heavy project would otherwise re-measure every
      // font once per text for nothing. A font not on this PC counts as ready
      // and draws its legacy fallback, as the stage shows it.
      const reqs = genFontRequests(g);
      if (reqs.length > 0 && !fontsReady(reqs)) {
        await ensureFonts(reqs).catch(() => {});
        forgetTextMetrics();
      }
      const blob = await rasterStyledText(g, w, h);
      if (aborted()) {
        await dropAll();
        return null;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const key = await putTextRaster(w, h, bytes);
      refs.push({ mediaId: m.id, key });
      if (aborted()) {
        await dropAll();
        return null;
      }
    }
  } catch (e) {
    await dropAll();
    throw e;
  }
  return refs;
}
