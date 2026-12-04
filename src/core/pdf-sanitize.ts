// PDF projects: load-time sanitation and invariants. Split from
// core/project.ts so the boot path never parses it: ipc.loadProject imports
// this module only for a `kind: "pdf"` file, and importing it registers the
// rules with project.ts (`registerPdfProjectHooks`), which sanitizeProject and
// checkInvariants dispatch through.
//
// A `.trt` is plain JSON that `load_project` hands over RAW, and it is the
// file people share — so everything in a PDF project's `pdf` block is read as
// hostile (see the comment block at the end of core/project.ts). It must never
// import src/pdf/** or pdf.js, and it does not import core/session (session
// imports project.ts): the helpers it needs from elsewhere are MIRRORED here
// with a test pinning each copy to its original.

import type {
  CutShape,
  FontFamily,
  MediaRef,
  PdfAnnot,
  PdfElement,
  PdfExportPreset,
  PdfFormValue,
  PdfMeta,
  PdfPage,
  PdfSource,
  PdfTextRun,
  ProjectFile,
  Rational,
  Timeline,
  Track,
} from "./types";
import { ELEMENTS_MAX, PDF_MAX_ANNOTS_PER_PAGE, PDF_MAX_PAGES, PDF_TEXT_MAX_RUNS } from "./types";
import { isFontId } from "./font-id";
import { normalizeRuns, type PdfRunBase } from "./pdf-runs";
import { cleanShapeLook, optOpacity } from "./shape-look";
import { CUT_SHAPE_TOTAL_POINTS, cleanCutShape, cutShapePoints, sameCutShape } from "./cut-shape";
import { MAX_CANVAS, MIN_CANVAS, ProjectFileError, registerPdfProjectHooks, sanitizeFps, sanitizeMediaRef, uid } from "./project";

/** Blank page side, points (PDF's own user-space limit is 14400). */
export const PDF_PAGE_SIDE_MIN = 1;
export const PDF_PAGE_SIDE_MAX = 14_400;
/** Any page-space coordinate or extent: far beyond a 14400 pt page, so only a
 *  crafted value is refused. */
export const PDF_COORD_MAX = 1e6;
/** Stroke width, points: (0, PDF_STROKE_WIDTH_MAX]. */
export const PDF_STROKE_WIDTH_MAX = 1000;
/** Characters in a text mark, and in a form text value / one choice. */
export const PDF_TEXT_MAX_CHARS = 20_000;
export const PDF_FONT_SIZE_MIN = 4;
export const PDF_FONT_SIZE_MAX = 288;
export const PDF_HIGHLIGHT_MAX_RECTS = 1000;
export const PDF_SIGNATURE_MAX_STROKES = 1000;
/** Points in one ink stroke / across the whole document. Lower than the image
 *  editor's MAX_STROKE_POINTS / MAX_TOTAL_POINTS (src/image/strokes.ts; a
 *  test pins them no higher): every PDF point becomes vector text in the
 *  exported file (outline ring + InkList), and at the image editor's 20M a
 *  crafted `.trt` made an export run for minutes and take GBs (2M points
 *  measured 58 s / 3.5 GB before the build became cancellable).
 *  Real use: a pointer reports ~120-240 points a second, so one 100k-point
 *  stroke is 7-14 minutes of drawing without lifting the pen; a page of
 *  dense handwriting is ~30k points, so 2M is ~65 such pages. */
export const PDF_STROKE_MAX_POINTS = 100_000;
export const PDF_TOTAL_MAX_POINTS = 2_000_000;
/** Filled-in form fields kept per source, and selected options per field. */
export const PDF_FORM_MAX_FIELDS = 10_000;
export const PDF_FORM_MAX_CHOICES = 500;
/** Longest path Windows can name (the \\?\ form). */
export const PDF_PATH_MAX_CHARS = 32_767;

/** Every id in a PDF block (source, page, mark): what `uid()` produces. The
 *  three keys that can REWRITE a prototype are refused; other built-in names
 *  ("toString", "valueOf", "hasOwnProperty"…) still pass, so every lookup by
 *  one of these ids must be an own-property read, a Map or a null-prototype
 *  record — never a plain `{}[id]`. */
const PDF_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isPdfId(v: unknown): v is string {
  return typeof v === "string" && PDF_ID_RE.test(v) && !RESERVED_KEYS.has(v);
}

/** A form field key: a pdf.js widget annotation id — its object reference
 *  ("12R", or "12R3" for generation 3) or, for a widget written inline in
 *  /Annots, "annot_p<page>_<n>". Nothing else: pdf.js reads a storage key
 *  starting "pdfjs_internal_editor_" as a NEW annotation, and a form value
 *  there breaks the export. */
const PDF_FIELD_ID_RE = /^(?:\d{1,10}R(?:\d{1,5})?|annot_p\d{1,6}_\d{1,9})$/;

export function isPdfFieldId(v: unknown): v is string {
  return typeof v === "string" && PDF_FIELD_ID_RE.test(v);
}

/** The turn of a text, image or signature mark (`r`), or null for none. */
function markTurnOf(v: unknown): 90 | 180 | 270 | null {
  return v === 90 || v === 180 || v === 270 ? v : null;
}

/** The FontFamily whitelist as a value. Typed `Record<FontFamily, true>` so
 *  the compiler fails if the union and this table ever disagree. */
const PDF_FONTS: Record<FontFamily, true> = {
  "Segoe UI": true,
  Arial: true,
  Georgia: true,
  "Times New Roman": true,
  "Courier New": true,
  Impact: true,
};

function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function isPdfFont(v: unknown): v is FontFamily {
  return typeof v === "string" && hasOwn(PDF_FONTS, v);
}

const PDF_HEX_BODY = /^[0-9a-f]{3}$|^[0-9a-f]{6}$/;
/** `normalizeHexColor(v, "")` from core/session, MIRRORED (session imports
 *  this module, so importing it back would be a cycle): a readable colour as
 *  lowercase #rrggbb, or null. A test pins the two to the same answers. */
export function pdfHexColor(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 12) return null;
  const s = v.trim().toLowerCase();
  const body = s.startsWith("#") ? s.slice(1) : s;
  if (!PDF_HEX_BODY.test(body)) return null;
  if (body.length === 3) {
    const r = body[0]!;
    const g = body[1]!;
    const b = body[2]!;
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return `#${body}`;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** A scheme of two or more characters followed by `//` — a URL, never a file
 *  (a drive letter is one character). Media inputs are files, never URLs. */
const URL_LIKE = /^[a-z][a-z0-9+.-]+:\/\//i;

/** A path the app may stat/read as a source file. */
export function isPdfFilePath(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length > 0 &&
    v.length <= PDF_PATH_MAX_CHARS &&
    !CONTROL_CHARS.test(v) &&
    !URL_LIKE.test(v)
  );
}

function isCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= PDF_COORD_MAX;
}
function isExtent(v: unknown): v is number {
  return isCoord(v) && v >= 0;
}
function isStrokeWidth(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 && v <= PDF_STROKE_WIDTH_MAX;
}
function isCount(v: unknown, lo: number, hi: number): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi;
}
function isStamp(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}
/** Opacity: a finite number is clamped into [0, 1]; anything else is null. */
function opacityOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : null;
}
function pairOf(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const x: unknown = v[0];
  const y: unknown = v[1];
  return isCoord(x) && isCoord(y) ? [x, y] : null;
}
function boxOf(o: Record<string, unknown>): { x: number; y: number; w: number; h: number } | null {
  const { x, y, w, h } = o;
  return isCoord(x) && isCoord(y) && isExtent(w) && isExtent(h) ? { x, y, w, h } : null;
}

/** The smallest side a cut may have, points. The tool never makes one under
 *  0.5 pt; the floor keeps a crafted 1e-300 from turning into an infinite
 *  scale on screen and in the export. */
export const PDF_CUT_MIN_SIDE = 0.01;
/** A cut-out's `cut`: [x, y, w, h], finite page-space coordinates, w and h >=
 *  PDF_CUT_MIN_SIDE. A fresh tuple, or null. */
function cutRectOf(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v) || v.length !== 4) return null;
  const [x, y, w, h] = v as unknown[];
  return isCoord(x) && isCoord(y) && isExtent(w) && isExtent(h) && w >= PDF_CUT_MIN_SIDE && h >= PDF_CUT_MIN_SIDE ? [x, y, w, h] : null;
}

const PDF_B64_BODY = /^[A-Za-z0-9+/]+$/;
/** `decodePoints` (src/image/strokes.ts), MIRRORED — core never imports
 *  src/image — plus the page-space bound: unpadded base64 of Float32LE
 *  [x, y, pressure] triples (16 chars per point), every value finite,
 *  pressure in [0, 1], |x|,|y| <= PDF_COORD_MAX, at most `maxPoints` points
 *  (checked from the length BEFORE decoding). Null when it is not one.
 *  Total: never throws. */
export function decodePdfPoints(
  p: unknown,
  maxPoints: number = PDF_STROKE_MAX_POINTS,
): Float32Array | null {
  if (typeof p !== "string" || p.length === 0 || p.length % 16 !== 0) return null;
  if (p.length / 16 > maxPoints) return null;
  if (!PDF_B64_BODY.test(p)) return null;
  let bin: string;
  try {
    bin = atob(p);
  } catch {
    return null;
  }
  if (bin.length % 12 !== 0) return null;
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = new Float32Array(bin.length / 4);
  for (let i = 0; i < out.length; i++) {
    const v = view.getFloat32(i * 4, true);
    if (!Number.isFinite(v)) return null;
    if (i % 3 === 2 ? v < 0 || v > 1 : Math.abs(v) > PDF_COORD_MAX) return null;
    out[i] = v;
  }
  return out;
}

/** Points an annot carries (ink `p`, signature `strokes`), from lengths. */
export function pdfAnnotPointCount(a: PdfAnnot): number {
  if (a.t === "ink") return Math.floor(a.p.length / 16);
  if (a.t === "signature") {
    let n = 0;
    for (const s of a.strokes) n += Math.floor(s.length / 16);
    return n;
  }
  return 0;
}

const INK_KINDS: ReadonlySet<string> = new Set(["pen", "pencil", "marker"]);
const SHAPE_KINDS: ReadonlySet<string> = new Set(["line", "rect", "ellipse", "arrow"]);
const ALIGNS: ReadonlySet<string> = new Set(["left", "center", "right"]);

const isHighSurrogate = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;
/** True when offset `i` of `text` falls between the halves of a surrogate pair. */
function splitsSurrogate(text: string, i: number): boolean {
  return i > 0 && i < text.length && isHighSurrogate(text.charCodeAt(i - 1)) && isLowSurrogate(text.charCodeAt(i));
}

/**
 * A text mark's untrusted `runs` (0.9.4) → canonical runs, or undefined (the
 * key is left out). The box itself is always kept.
 *  - STRUCTURE (any fault drops the whole array): an array of at most
 *    PDF_TEXT_MAX_RUNS records; `s` / `e` integers with 0 <= s < e <=
 *    text.length; sorted and non-overlapping (each `s` >= the previous `e`);
 *    neither `s` nor `e` splits a surrogate pair
 *  - FIELDS (a bad value drops that field only): `font` on the whitelist;
 *    `fontId` passes `isFontId` and is kept only beside a valid `font`; `size`
 *    4..288; `c` a readable colour (stored lowercase #rrggbb); `bold` /
 *    `italic` booleans; any other key is not copied
 *  - a run left with no field is dropped; then `normalizeRuns` (fields equal
 *    to the box's own style dropped, identical neighbours merged; nothing
 *    left = undefined)
 */
export function sanitizePdfRuns(raw: unknown, text: string, base: PdfRunBase): PdfTextRun[] | undefined {
  if (!Array.isArray(raw) || raw.length > PDF_TEXT_MAX_RUNS) return undefined;
  const out: PdfTextRun[] = [];
  let prevEnd = 0;
  for (const r of raw as unknown[]) {
    if (!isRecord(r)) return undefined;
    const { s, e } = r;
    if (!isCount(s, 0, text.length) || !isCount(e, 0, text.length) || !(s < e)) return undefined;
    if (s < prevEnd) return undefined;
    if (splitsSurrogate(text, s) || splitsSurrogate(text, e)) return undefined;
    prevEnd = e;
    const run: PdfTextRun = { s, e };
    if (isPdfFont(r.font)) {
      run.font = r.font;
      if (isFontId(r.fontId)) run.fontId = r.fontId;
    }
    if (typeof r.size === "number" && r.size >= PDF_FONT_SIZE_MIN && r.size <= PDF_FONT_SIZE_MAX) run.size = r.size;
    const c = pdfHexColor(r.c);
    if (c !== null) run.c = c;
    if (typeof r.bold === "boolean") run.bold = r.bold;
    if (typeof r.italic === "boolean") run.italic = r.italic;
    if (Object.keys(run).length > 2) out.push(run);
  }
  return normalizeRuns(text, base, out);
}

const NO_SOURCES: ReadonlyMap<string, PdfSource> = new Map();

/**
 * One untrusted mark → a FRESH annot carrying only its kind's fields, or null
 * when it cannot be one. Rules (any failure drops the mark):
 *  - `id` passes `isPdfId`; `t` is one of the thirteen kinds
 *  - colours via the hex normaliser (stored lowercase #rrggbb)
 *  - coordinates finite with |v| <= 1e6; box w/h also >= 0
 *  - stroke width in (0, 1000]; ink / highlight opacity finite (clamped into
 *    [0, 1])
 *  - text, shapes, image, signature: `o` (0.9.6) kept only when a finite
 *    number below 1 (clamped at 0; `optOpacity`); else left out and the mark
 *    kept
 *  - whiteout and a page picture never keep `o`
 *  - shapes: the 0.9.6 look `o` / `f` / `d` / `r` per `cleanShapeLook` (a bad
 *    one is left out and the shape kept)
 *  - cutout (0.9.6): a box with area, `src` a kept source (`sources`), `page`
 *    within its recorded count, `cut` with sides >= PDF_CUT_MIN_SIDE, `r`
 *    90/180/270 else absent
 *  - cutfill (0.9.6): a box, `of` a valid id (sanitizePdfMeta then drops a
 *    fill whose cut-out is not kept), `c` a colour else absent
 *  - cutout and cutfill: `shape` (0.9.7) per `cleanCutShape` with at most
 *    `shapeBudget` points (the caller's remaining document budget); a bad
 *    or over-budget outline is left out and the mark kept as its box
 *  - ink: kind pen/pencil/marker, `p` decodes (`decodePdfPoints`)
 *  - highlight: 1..1000 rects of [x, y, w, h]
 *  - text: string <= 20k chars, font on the whitelist, size 4..288, bold and
 *    italic booleans, align left/center/right
 *  - text: `fontId` kept only when well-shaped (`isFontId`) — a bad one is
 *    left out and the box kept with its legacy `font`
 *  - text: `bg` / `border` kept only when readable colours — a bad one is
 *    left out and the box kept
 *  - text: `runs` (0.9.4) per `sanitizePdfRuns` — never drops the box
 *  - text, image, signature: `r` kept only when 90, 180 or 270 (else absent)
 *  - image: `media` names an image in `imageMedia`; `bg` (a page picture)
 *    kept only when exactly `true` (else absent)
 *  - signature: 1..1000 strokes, each decodes
 *  - ink + signature points of this mark at most `maxPoints` (the caller's
 *    remaining document budget)
 */
export function sanitizePdfAnnot(
  raw: unknown,
  imageMedia: ReadonlySet<string>,
  maxPoints: number = PDF_STROKE_MAX_POINTS,
  sources: ReadonlyMap<string, PdfSource> = NO_SOURCES,
  shapeBudget: number = CUT_SHAPE_TOTAL_POINTS,
): PdfAnnot | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  if (!isPdfId(id)) return null;
  const t = raw.t;
  if (typeof t !== "string") return null;

  if (t === "cutout") {
    const b = boxOf(raw);
    if (!b || !(b.w > 0) || !(b.h > 0)) return null;
    const src = raw.src;
    if (!isPdfId(src)) return null;
    const source = sources.get(src);
    if (!source || !isCount(raw.page, 0, source.pages - 1)) return null;
    const cut = cutRectOf(raw.cut);
    if (!cut) return null;
    const r = markTurnOf(raw.r);
    // the outline (0.9.7): a bad one leaves the key out and the piece shows
    // its whole box, as 0.9.6 does for the same file; never drops the cut
    const shape = cleanCutShape(raw.shape, shapeBudget);
    return { id, t, ...b, src, page: raw.page, cut, ...(r === null ? {} : { r }), ...(shape === undefined ? {} : { shape }) };
  }
  if (t === "cutfill") {
    const b = boxOf(raw);
    if (!b || !isPdfId(raw.of)) return null;
    // a bad colour is left out and the fill kept (= None), as a text box's bg
    const c = pdfHexColor(raw.c);
    const shape = cleanCutShape(raw.shape, shapeBudget);
    return { id, t, ...b, of: raw.of, ...(c === null ? {} : { c }), ...(shape === undefined ? {} : { shape }) };
  }

  if (t === "whiteout" || t === "image" || t === "signature" || t === "text") {
    const b = boxOf(raw);
    if (!b) return null;
    // whiteout has no turn; any other value than 90/180/270 is no turn
    const r = t === "whiteout" ? null : markTurnOf(raw.r);
    const turn = r === null ? {} : { r };
    // the optional opacity (0.9.6): never on whiteout, a cover
    const op = t === "whiteout" ? undefined : optOpacity(raw.o);
    const alpha = op === undefined ? {} : { o: op };
    if (t === "image") {
      const media = raw.media;
      if (typeof media !== "string" || !imageMedia.has(media)) return null;
      // a page picture (0.9.5): kept only when literally `true`, so a project
      // without one keeps exactly the shape it always had; it is the page
      // itself, so it never keeps an opacity
      return { id, t, ...b, media, ...turn, ...(raw.bg === true ? { bg: true as const } : alpha) };
    }
    const c = pdfHexColor(raw.c);
    if (c === null) return null;
    if (t === "whiteout") return { id, t, ...b, c };
    if (t === "signature") {
      const strokes = raw.strokes;
      if (!Array.isArray(strokes) || strokes.length === 0) return null;
      if (strokes.length > PDF_SIGNATURE_MAX_STROKES) return null;
      let budget = maxPoints;
      const out: string[] = [];
      for (const s of strokes as unknown[]) {
        if (decodePdfPoints(s, Math.min(budget, PDF_STROKE_MAX_POINTS)) === null) return null;
        const str = s as string;
        budget -= str.length / 16;
        out.push(str);
      }
      return { id, t, ...b, c, strokes: out, ...turn, ...alpha };
    }
    // text
    const { text, font, size, bold, italic, align } = raw;
    if (typeof text !== "string" || text.length > PDF_TEXT_MAX_CHARS) return null;
    if (!isPdfFont(font)) return null;
    if (typeof size !== "number" || !(size >= PDF_FONT_SIZE_MIN && size <= PDF_FONT_SIZE_MAX))
      return null;
    if (typeof bold !== "boolean" || typeof italic !== "boolean") return null;
    if (typeof align !== "string" || !ALIGNS.has(align)) return null;
    const bg = pdfHexColor(raw.bg);
    const border = pdfHexColor(raw.border);
    // A non-legacy font rides beside `font` (its fallback): kept only when
    // well-shaped; an ill-shaped one is left out and the mark kept.
    const fontId = raw.fontId;
    const style: PdfRunBase = { font, ...(isFontId(fontId) ? { fontId } : {}), size, c, bold, italic };
    // style runs: only when the key is there, so a 0.9.3 mark comes back
    // exactly as before (no `runs` key at all)
    const runs = hasOwn(raw, "runs") ? sanitizePdfRuns(raw.runs, text, style) : undefined;
    return {
      id,
      t,
      ...b,
      text,
      font,
      ...(isFontId(fontId) ? { fontId } : {}),
      size,
      c,
      bold,
      italic,
      align: align as "left" | "center" | "right",
      ...turn,
      ...(bg === null ? {} : { bg }),
      ...(border === null ? {} : { border }),
      ...(runs === undefined ? {} : { runs }),
      ...alpha,
    };
  }

  const c = pdfHexColor(raw.c);
  if (c === null) return null;

  if (t === "ink") {
    const kind = raw.kind;
    if (typeof kind !== "string" || !INK_KINDS.has(kind)) return null;
    const w = raw.w;
    if (!isStrokeWidth(w)) return null;
    const o = opacityOf(raw.o);
    if (o === null) return null;
    if (decodePdfPoints(raw.p, Math.min(maxPoints, PDF_STROKE_MAX_POINTS)) === null) return null;
    return { id, t, kind: kind as "pen" | "pencil" | "marker", c, w, o, p: raw.p as string };
  }

  if (t === "highlight") {
    const o = opacityOf(raw.o);
    if (o === null) return null;
    const rects = raw.rects;
    if (!Array.isArray(rects) || rects.length === 0 || rects.length > PDF_HIGHLIGHT_MAX_RECTS)
      return null;
    const out: [number, number, number, number][] = [];
    for (const r of rects as unknown[]) {
      if (!Array.isArray(r) || r.length !== 4) return null;
      const [x, y, w, h] = r as unknown[];
      if (!isCoord(x) || !isCoord(y) || !isExtent(w) || !isExtent(h)) return null;
      out.push([x, y, w, h]);
    }
    return { id, t, c, o, rects: out };
  }

  if (SHAPE_KINDS.has(t)) {
    const w = raw.w;
    if (!isStrokeWidth(w)) return null;
    const a = pairOf(raw.a);
    const b = pairOf(raw.b);
    if (!a || !b) return null;
    // the 0.9.6 look (opacity, fill, dash, corners): only what is valid is
    // kept, the shape always; a 0.9.5 shape comes back with exactly its keys
    return { id, t: t as "line" | "rect" | "ellipse" | "arrow", c, w, a, b, ...cleanShapeLook(raw, t) };
  }
  return null;
}

/** A form value: string (<= 20k chars), boolean, or <= 500 strings. A fresh
 *  copy, or null. */
export function sanitizePdfFormValue(v: unknown): PdfFormValue | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.length <= PDF_TEXT_MAX_CHARS ? v : null;
  if (!Array.isArray(v) || v.length > PDF_FORM_MAX_CHOICES) return null;
  const out: string[] = [];
  for (const s of v as unknown[]) {
    if (typeof s !== "string" || s.length > PDF_TEXT_MAX_CHARS) return null;
    out.push(s);
  }
  return out;
}

/** One untrusted source → a fresh PdfSource, or null. */
export function sanitizePdfSource(raw: unknown): PdfSource | null {
  if (!isRecord(raw)) return null;
  const { id, path, size, mtimeMs, pages } = raw;
  if (!isPdfId(id) || !isPdfFilePath(path) || !isStamp(size) || !isStamp(mtimeMs)) return null;
  if (!isCount(pages, 1, PDF_MAX_PAGES)) return null;
  return { id, path, size, mtimeMs, pages };
}

function isPageSide(v: unknown): v is number {
  return typeof v === "number" && v >= PDF_PAGE_SIDE_MIN && v <= PDF_PAGE_SIDE_MAX;
}

function sanitizePdfPage(raw: unknown, sources: ReadonlyMap<string, PdfSource>): PdfPage | null {
  if (!isRecord(raw)) return null;
  const { id, src, page, w, h } = raw;
  if (!isPdfId(id)) return null;
  const r = raw.rotate;
  const rotate = r === 90 || r === 180 || r === 270 ? r : 0;
  if (src === null) {
    if (!isPageSide(w) || !isPageSide(h)) return null;
    return { id, src: null, page: 0, rotate, w, h };
  }
  if (typeof src !== "string") return null;
  const source = sources.get(src);
  if (!source || !isCount(page, 0, source.pages - 1)) return null;
  return { id, src, page, rotate };
}

/** The orphan pass (0.9.6), in place on a freshly built record: a cut fill
 *  whose `of` names no kept cut-out is the spot of a piece that is gone, so
 *  it goes too. A list left empty loses its key. Nothing is walked twice
 *  when no list holds a fill. */
function dropOrphanFills(annots: Record<string, PdfAnnot[]>): void {
  let fills = false;
  const pieces = new Set<string>();
  for (const key of Object.keys(annots)) {
    for (const a of annots[key]!) {
      if (a.t === "cutout") pieces.add(a.id);
      else if (a.t === "cutfill") fills = true;
    }
  }
  if (!fills) return;
  for (const key of Object.keys(annots)) {
    const list = annots[key]!;
    if (!list.some((a) => a.t === "cutfill" && !pieces.has(a.of))) continue;
    const kept = list.filter((a) => !(a.t === "cutfill" && !pieces.has(a.of)));
    if (kept.length > 0) annots[key] = kept;
    else delete annots[key];
  }
}

/**
 * Rebuild an untrusted `pdf` block (see the section header). `media` is the
 * project's (already sanitized) media list: an image mark must name one of
 * its kind-"image" entries.
 *
 *  - sources: id valid + unique, path a file path (non-empty, no control
 *    characters, not a URL), size/mtime finite >= 0, pages an integer in
 *    1..PDF_MAX_PAGES; at most PDF_MAX_PAGES of them
 *  - pages: id valid + unique; src null (blank: w/h in 1..14400) or a kept
 *    source with `page` an integer within its page count; rotate one of
 *    0/90/180/270, else 0; at most PDF_MAX_PAGES. NONE left → throws
 *    `ProjectFileError`
 *  - annots: only under kept page ids, each mark per `sanitizePdfAnnot`, ids
 *    unique across the document, at most PDF_MAX_ANNOTS_PER_PAGE per page and
 *    PDF_TOTAL_MAX_POINTS ink points in all; an empty list is left out
 *  - cutout (0.9.6): a kept source, `page` within its recorded count, `cut`
 *    with area, `r` 90/180/270 else absent
 *  - cutfill (0.9.6): `of` a valid id naming a KEPT cut-out (else the fill
 *    is dropped, and a list left empty loses its key), `c` a colour else
 *    absent
 *  - cut outlines (0.9.7): at most CUT_SHAPE_TOTAL_POINTS across the
 *    document, spent in document order (pages in order, marks in list order;
 *    a piece and its fill each count their own copy); an outline past it is
 *    left out and its mark kept as the box
 *  - forms: only under kept source ids, field ids pdf.js widget ids
 *    (`isPdfFieldId`), values per
 *    `sanitizePdfFormValue`, at most PDF_FORM_MAX_FIELDS per source
 *  - export: absent stays absent; otherwise each flag is true only when it is
 *    literally `true`
 *
 * `annots`, `forms` and every per-source form record are created with
 * `Object.create(null)`, and every read of the raw input goes through an own-
 * property check after the key has passed `isPdfId` / `isPdfFieldId` — a
 * "__proto__" key can
 * neither be read through to Object.prototype nor written onto one.
 */
export function sanitizePdfMeta(raw: unknown, media: readonly MediaRef[] = []): PdfMeta {
  const src: Record<string, unknown> = isRecord(raw) ? raw : {};

  const sources: PdfSource[] = [];
  const byId = new Map<string, PdfSource>();
  if (Array.isArray(src.sources)) {
    for (const s of src.sources as unknown[]) {
      if (sources.length >= PDF_MAX_PAGES) break;
      const clean = sanitizePdfSource(s);
      if (!clean || byId.has(clean.id)) continue;
      byId.set(clean.id, clean);
      sources.push(clean);
    }
  }

  const pages: PdfPage[] = [];
  const pageIds = new Set<string>();
  if (Array.isArray(src.pages)) {
    for (const pg of src.pages as unknown[]) {
      if (pages.length >= PDF_MAX_PAGES) break;
      const clean = sanitizePdfPage(pg, byId);
      if (!clean || pageIds.has(clean.id)) continue;
      pageIds.add(clean.id);
      pages.push(clean);
    }
  }
  if (pages.length === 0) {
    throw new ProjectFileError("This PDF project is damaged: it has no page that can be opened.");
  }

  const imageMedia = new Set<string>();
  for (const m of media) if (m.kind === "image" && !m.generator) imageMedia.add(m.id);

  const annots = Object.create(null) as Record<string, PdfAnnot[]>;
  const rawAnnots = isRecord(src.annots) ? src.annots : null;
  if (rawAnnots) {
    const annotIds = new Set<string>();
    let points = 0;
    let shapePoints = 0;
    for (const page of pages) {
      if (!hasOwn(rawAnnots, page.id)) continue;
      const list = rawAnnots[page.id];
      if (!Array.isArray(list)) continue;
      const kept: PdfAnnot[] = [];
      for (const r of list as unknown[]) {
        if (kept.length >= PDF_MAX_ANNOTS_PER_PAGE) break;
        const a = sanitizePdfAnnot(r, imageMedia, PDF_TOTAL_MAX_POINTS - points, byId, CUT_SHAPE_TOTAL_POINTS - shapePoints);
        if (!a || annotIds.has(a.id)) continue;
        points += pdfAnnotPointCount(a);
        if (a.t === "cutout" || a.t === "cutfill") shapePoints += cutShapePoints(a.shape);
        annotIds.add(a.id);
        kept.push(a);
      }
      if (kept.length > 0) annots[page.id] = kept;
    }
    dropOrphanFills(annots);
  }

  const forms = Object.create(null) as Record<string, Record<string, PdfFormValue>>;
  const rawForms = isRecord(src.forms) ? src.forms : null;
  if (rawForms) {
    for (const s of sources) {
      if (!hasOwn(rawForms, s.id)) continue;
      const rec = rawForms[s.id];
      if (!isRecord(rec)) continue;
      const out = Object.create(null) as Record<string, PdfFormValue>;
      let n = 0;
      for (const key of Object.keys(rec)) {
        if (n >= PDF_FORM_MAX_FIELDS) break;
        if (!isPdfFieldId(key)) continue;
        const v = sanitizePdfFormValue(rec[key]);
        if (v === null) continue;
        out[key] = v;
        n++;
      }
      if (n > 0) forms[s.id] = out;
    }
  }

  const meta: PdfMeta = { sources, pages, annots, forms };
  const ex = src.export;
  if (isRecord(ex)) {
    const e: PdfExportPreset = {
      flattenMarks: ex.flattenMarks === true,
      flattenForms: ex.flattenForms === true,
    };
    meta.export = e;
  }
  return meta;
}

/**
 * The Elements shelf of a PDF project (0.9.7), untrusted → fresh entries
 * oldest first, or undefined (the key is left out). `sources` = the CLEANED
 * source records by id; `budget` = the outline points the project's marks
 * left over. Rules (any failure drops that entry alone, never repairs it into
 * something else):
 *  - an array, else undefined; only its last ELEMENTS_MAX entries are read,
 *    so a crafted million-entry list costs one slice
 *  - walked NEWEST first: of two equal ids the newer is kept, and the budget
 *    goes to the newest outlines, so the oldest are the first to load as
 *    their box (they are also the first a full shelf pushes out)
 *  - `id` passes `isPdfId`; `t` is "pdf" (an image project's "photo" entry
 *    never survives here); `src` names a kept source and `page` is within
 *    its recorded count; `cut` per `cutRectOf`; `shape` per `cleanCutShape`
 *    within what is left of the budget (a bad or over-budget outline is left
 *    out: the element becomes its rectangle); `rot` 90/180/270 else absent
 *  - any other key is not copied
 */
export function sanitizePdfElements(
  raw: unknown,
  sources: ReadonlyMap<string, PdfSource>,
  budget: number,
): PdfElement[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tail = (raw as unknown[]).slice(-ELEMENTS_MAX);
  const ids = new Set<string>();
  const newestFirst: PdfElement[] = [];
  let left = budget;
  for (let i = tail.length - 1; i >= 0; i--) {
    const e = tail[i];
    if (!isRecord(e)) continue;
    const { id, src } = e;
    if (!isPdfId(id) || ids.has(id) || e.t !== "pdf" || !isPdfId(src)) continue;
    const source = sources.get(src);
    if (!source || !isCount(e.page, 0, source.pages - 1)) continue;
    const cut = cutRectOf(e.cut);
    if (!cut) continue;
    const shape = cleanCutShape(e.shape, left);
    left -= cutShapePoints(shape);
    const rot = markTurnOf(e.rot);
    ids.add(id);
    newestFirst.push({
      id,
      t: "pdf",
      src,
      page: e.page,
      cut,
      ...(shape === undefined ? {} : { shape }),
      ...(rot === null ? {} : { rot }),
    });
  }
  return newestFirst.length > 0 ? newestFirst.reverse() : undefined;
}

const PDF_ELEMENT_KEYS: ReadonlySet<string> = new Set(["id", "t", "src", "page", "cut", "shape", "rot"]);

/** A stored element against its cleaned form, by value: the scalars by `===`,
 *  `cut` number by number, the outline by `sameCutShape`, and no key loading
 *  would not copy. (A fresh object is never the stored one, so `!==` would
 *  call every element changed.) */
function samePdfElementData(was: Record<string, unknown>, now: PdfElement): boolean {
  for (const k of Object.keys(was)) if (!PDF_ELEMENT_KEYS.has(k)) return false;
  if (was.id !== now.id || was.t !== now.t || was.src !== now.src || was.page !== now.page || was.rot !== now.rot) return false;
  const cut = was.cut as unknown[];
  if (!now.cut.every((v, i) => cut[i] === v)) return false;
  return sameCutShape(was.shape as CutShape | undefined, now.shape);
}

/** Outline points the cleaned cut-outs and fills of a document hold. */
function markShapePoints(annots: Readonly<Record<string, readonly PdfAnnot[]>>): number {
  let n = 0;
  for (const key of Object.keys(annots)) {
    for (const a of annots[key]!) if (a.t === "cutout" || a.t === "cutfill") n += cutShapePoints(a.shape);
  }
  return n;
}

/** The timeline every PDF project carries: no time, no clips — the shape is
 *  shared with video projects and the Rust loader types it. 1920×1080 at 30/1
 *  so the video canvas rule (even, 16..8192) holds unchanged: no PDF branch
 *  is needed in the canvas repair or its invariant. */
export function emptyPdfTimeline(trackId: string = uid()): Timeline {
  return {
    fps: { num: 30, den: 1 },
    width: 1920,
    height: 1080,
    tracks: [{ id: trackId, kind: "video", name: "Video", muted: false, clips: [] }],
  };
}

/** True when `t` is a well-formed timeline with no clips and no markers. */
function isEmptyTimeline(t: unknown): boolean {
  if (!isRecord(t)) return false;
  const fps = t.fps;
  if (!isRecord(fps) || (sanitizeFps(fps as unknown as Rational) as unknown) !== fps) return false;
  for (const side of [t.width, t.height]) {
    if (!isCount(side, MIN_CANVAS, MAX_CANVAS) || side % 2 !== 0) return false;
  }
  const tracks = t.tracks;
  if (!Array.isArray(tracks) || tracks.length === 0) return false;
  for (const tr of tracks as unknown[]) {
    if (!isRecord(tr) || typeof tr.id !== "string" || typeof tr.name !== "string") return false;
    if (tr.kind !== "video" && tr.kind !== "audio") return false;
    if (typeof tr.muted !== "boolean") return false;
    if (!Array.isArray(tr.clips) || tr.clips.length !== 0) return false;
  }
  if ((tracks[0] as Track).kind !== "video") return false;
  const markers = t.markers;
  return markers === undefined || (Array.isArray(markers) && markers.length === 0);
}

/** A media row a PDF project may keep: a real (not generated) still on disk. */
function isPdfImageMedia(m: unknown): m is MediaRef {
  if (!isRecord(m)) return false;
  if (!isPdfId(m.id) || !isPdfFilePath(m.path) || m.kind !== "image") return false;
  if (m.generator !== undefined || !isStamp(m.size) || !isStamp(m.mtimeMs)) return false;
  for (const side of [m.width, m.height]) {
    if (side !== undefined && !(typeof side === "number" && Number.isFinite(side) && side > 0))
      return false;
  }
  return true;
}

/** The PDF branch of `sanitizeProject`: media → only real stills on disk
 *  (unique ids), `pdf` → `sanitizePdfMeta` (throws when no page survives),
 *  timeline → kept when already the empty one, else `emptyPdfTimeline()`,
 *  `tempEdited` → the same rule as every project, `elements` (only when the
 *  key is there) → `sanitizePdfElements`. Always a new object. */
function sanitizePdfProject(p: ProjectFile): ProjectFile {
  const rawMedia: unknown = (p as { media?: unknown }).media;
  const media: MediaRef[] = [];
  const mediaIds = new Set<string>();
  if (Array.isArray(rawMedia)) {
    for (const m of rawMedia as unknown[]) {
      if (!isPdfImageMedia(m) || mediaIds.has(m.id)) continue;
      mediaIds.add(m.id);
      media.push(sanitizeMediaRef(m));
    }
  }
  const pdf = sanitizePdfMeta((p as { pdf?: unknown }).pdf, media);
  const timeline = isEmptyTimeline(p.timeline) ? p.timeline : emptyPdfTimeline();
  const out: ProjectFile = { ...p, media, timeline, pdf };
  if ("tempEdited" in p && (p as { tempEdited?: unknown }).tempEdited !== true) {
    delete out.tempEdited;
  }
  // The shelf (0.9.7) spends what the marks left of the outline budget, so a
  // piece never loses its outline to an element. A project without the key
  // pays this one test and keeps exactly the graph it always had.
  const rawElements = (p as { elements?: unknown }).elements;
  if (rawElements !== undefined) {
    const sources = new Map(pdf.sources.map((s) => [s.id, s] as const));
    const elements = sanitizePdfElements(rawElements, sources, CUT_SHAPE_TOTAL_POINTS - markShapePoints(pdf.annots));
    if (elements !== undefined) out.elements = elements;
    else delete out.elements;
  }
  return out;
}

/** PDF-project invariants (test-only, like `checkInvariants`, which calls
 *  this for `kind: "pdf"`): exactly what `sanitizePdfMeta` guarantees, plus
 *  schema 4, an empty timeline and image-only media. */
export function checkPdfInvariants(p: ProjectFile): string[] {
  const errors: string[] = [];
  if (p.schema !== 4) errors.push(`pdf project has schema ${p.schema}, expected 4`);
  if (!isEmptyTimeline(p.timeline)) errors.push("pdf project timeline is not the empty one");
  for (const m of p.media as unknown[]) {
    if (!isPdfImageMedia(m)) errors.push(`pdf media ${String((m as MediaRef).id)}: not an image file`);
  }
  const pdf = p.pdf;
  if (!pdf) {
    errors.push("pdf project has no pdf block");
    return errors;
  }
  const sources = new Map<string, PdfSource>();
  for (const s of pdf.sources) {
    if (sources.has(s.id)) errors.push(`source ${s.id}: duplicate id`);
    // only a valid source can vouch for the pages that name it
    if (sanitizePdfSource(s) === null) errors.push(`source ${String(s.id)}: invalid`);
    else if (!sources.has(s.id)) sources.set(s.id, s);
  }
  if (pdf.pages.length < 1) errors.push("pdf project has no pages");
  if (pdf.pages.length > PDF_MAX_PAGES) errors.push(`more than ${PDF_MAX_PAGES} pages`);
  const pageIds = new Set<string>();
  for (const pg of pdf.pages) {
    const clean = sanitizePdfPage(pg, sources);
    if (clean === null || clean.rotate !== pg.rotate) errors.push(`page ${String(pg.id)}: invalid`);
    if (pageIds.has(pg.id)) errors.push(`page ${pg.id}: duplicate id`);
    pageIds.add(pg.id);
  }
  const imageMedia = new Set(p.media.filter((m) => m.kind === "image").map((m) => m.id));
  // the cut-outs of the whole document: a fill must name one of them
  const pieces = new Set<string>();
  for (const key of Object.keys(pdf.annots)) {
    const list: unknown = pdf.annots[key];
    if (!Array.isArray(list)) continue;
    for (const a of list as PdfAnnot[]) if (isRecord(a) && a.t === "cutout") pieces.add(a.id);
  }
  const annotIds = new Set<string>();
  for (const key of Object.keys(pdf.annots)) {
    if (!pageIds.has(key)) errors.push(`annots keyed by unknown page ${key}`);
    const list: unknown = pdf.annots[key];
    if (!Array.isArray(list)) {
      errors.push(`annots of page ${key}: not a list`);
      continue;
    }
    if (list.length > PDF_MAX_ANNOTS_PER_PAGE) errors.push(`page ${key}: too many marks`);
    for (const a of list as PdfAnnot[]) {
      const clean = sanitizePdfAnnot(a, imageMedia, PDF_STROKE_MAX_POINTS, sources);
      if (clean === null) errors.push(`mark ${String(a.id)}: invalid`);
      else {
        // the optional parts are dropped alone, not with the mark: each must
        // be exactly what loading keeps (a clamped or lowercased value is
        // not what the model may store either)
        const was = a as unknown as Record<string, unknown>;
        const now = clean as unknown as Record<string, unknown>;
        const lostOf = (keys: readonly string[]) => keys.filter((k) => k in was && !(k in now));
        const changedOf = (keys: readonly string[]) => keys.filter((k) => k in was && (!(k in now) || now[k] !== was[k]));
        // an outline is a fresh object after cleaning: compared by value; an
        // explicit undefined is the rectangle, as an absent key is
        const shapeChanged = () => "shape" in was && !sameCutShape(was.shape as CutShape | undefined, now.shape as CutShape | undefined);
        let lost: string[] = [];
        if (a.t === "text" && clean.t === "text") lost = [...lostOf(["bg", "border", "fontId", "runs"]), ...changedOf(["o"])];
        else if (a.t === "image" && clean.t === "image") lost = [...lostOf(["bg"]), ...changedOf(["o"])];
        else if (a.t === "signature" || a.t === "whiteout") lost = changedOf(["o"]);
        else if (a.t === "line" || a.t === "arrow" || a.t === "rect" || a.t === "ellipse") lost = changedOf(["o", "f", "d", "r"]);
        else if (a.t === "cutout") lost = [...changedOf(["r"]), ...(shapeChanged() ? ["shape"] : [])];
        else if (a.t === "cutfill") lost = [...changedOf(["c"]), ...(shapeChanged() ? ["shape"] : [])];
        if (lost.length) errors.push(`mark ${String(a.id)}: invalid ${lost.join(", ")}`);
        if (a.t === "cutfill" && !pieces.has(a.of)) errors.push(`mark ${String(a.id)}: fill of unknown cut-out ${String(a.of)}`);
      }
      if (annotIds.has(a.id)) errors.push(`mark ${a.id}: duplicate id`);
      annotIds.add(a.id);
    }
  }
  // the shelf (0.9.7): absent, or 1..ELEMENTS_MAX entries with unique ids,
  // each exactly what loading keeps (an outline is compared by value)
  const elements: unknown = (p as { elements?: unknown }).elements;
  if (elements !== undefined) {
    if (!Array.isArray(elements) || elements.length < 1 || elements.length > ELEMENTS_MAX) {
      errors.push(`elements: not a list of 1 to ${ELEMENTS_MAX}`);
    } else {
      const elementIds = new Set<string>();
      for (const e of elements as unknown[]) {
        const id = isRecord(e) ? String(e.id) : String(e);
        if (elementIds.has(id)) errors.push(`element ${id}: duplicate id`);
        elementIds.add(id);
        const clean = sanitizePdfElements([e], sources, Infinity)?.[0];
        if (clean === undefined || !samePdfElementData(e as Record<string, unknown>, clean)) {
          errors.push(`element ${id}: invalid`);
        }
      }
    }
  }
  for (const key of Object.keys(pdf.forms)) {
    if (!sources.has(key)) errors.push(`forms keyed by unknown source ${key}`);
    const rec: unknown = pdf.forms[key];
    if (!isRecord(rec)) {
      errors.push(`forms of source ${key}: not a record`);
      continue;
    }
    for (const field of Object.keys(rec)) {
      if (!isPdfFieldId(field)) errors.push(`form field ${field}: invalid id`);
      else if (sanitizePdfFormValue(rec[field]) === null)
        errors.push(`form field ${field}: invalid value`);
    }
  }
  return errors;
}

registerPdfProjectHooks({ sanitize: sanitizePdfProject, check: checkPdfInvariants });
