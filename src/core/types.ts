// Single source of truth for all shared data shapes.
// The Rust side mirrors these with serde(rename_all = "camelCase").

import MEDIA_EXT from "./media-extensions.json";

export interface Rational {
  num: number;
  den: number;
}

export type MediaKind = "video" | "audio" | "image" | "imageSeq" | "gif";

/** The 6 fonts available to text generators (all ship with Windows). */
export type FontFamily =
  | "Segoe UI"
  | "Arial"
  | "Georgia"
  | "Times New Roman"
  | "Courier New"
  | "Impact";

/** A font from the library or installed on this PC (see core/font-id.ts):
 *  an installed family's en-us Win32 family name, or `lib:` + a library
 *  family's name. Never a path. */
export type FontId = string;
/** How a face may be embedded in a PDF, from its OS/2 fsType. */
export type FontEmbed = "full" | "noSubset" | "none";
export interface FontFaceInfo {
  bold: boolean;
  italic: boolean;
  weight: number;
  style: string;
  embed: FontEmbed;
}
export interface FontFamilyInfo {
  id: FontId;
  name: string;
  source: "library" | "installed";
  faces: FontFaceInfo[];
  /** Library families only (absent for installed ones): when the family's
   *  newest file was added, in ms since the epoch. */
  addedMs?: number;
  /** Library families only: the size of the family's files, summed. */
  bytes?: number;
}
export interface FontCatalog {
  library: FontFamilyInfo[];
  installed: FontFamilyInfo[];
}
export interface FontRequest {
  id: FontId;
  bold: boolean;
  italic: boolean;
}
/** `found: false` = not on this PC: the other fields are empty and the caller
 *  uses the object's legacy font. `bold`/`italic` are the face actually used
 *  (a family without a bold face answers `bold: false`: no faux styles). */
export interface ResolvedFont {
  requested: FontId;
  found: boolean;
  bold: boolean;
  italic: boolean;
  path: string;
  lineHeightEm: number;
  embed: FontEmbed;
}
export type FontImportError =
  | "extension"
  | "tooLarge"
  | "notAFont"
  | "noUnicode"
  | "unsupported"
  | "exists"
  | "io";
export interface FontImportResult {
  path: string;
  ok: boolean;
  id?: FontId;
  family?: string;
  style?: string;
  error?: FontImportError;
}

/** A synthetic media source (no file on disk): a solid color fill, styled text,
 *  or an image project's drawing layer. Media carrying a generator has
 *  kind:"image"; its `path` is a display label. */
export type Generator =
  | { type: "solid"; color: string }
  | {
      type: "text";
      text: string;
      fontFamily: FontFamily;
      /** A non-legacy font. Absent for the six; when present `fontFamily` is
       *  the fallback shown if the font is not on this PC. */
      fontId?: FontId;
      sizePx: number;
      color: string;
      bold: boolean;
      italic: boolean;
      /** Styles on parts of the text (0.9.5): sparse overrides over the fields
       *  above, the PDF text box's run shape (`PdfTextRun`) with `size` in px,
       *  this generator's own unit. Stored in `normalizeRuns`' canonical form,
       *  never `[]` (no styles = no key); at most PDF_TEXT_MAX_RUNS. Edits
       *  write it through core/gen-text-runs.ts only (the load-time checks
       *  may drop or clip it). A text with runs is drawn styled
       *  only when `activeRuns` says so (a right-to-left text keeps its runs
       *  but is drawn in the base style everywhere). */
      runs?: PdfTextRun[];
    }
  /** A freehand/markup layer of an IMAGE project. Never valid in a video project:
   *  load_project refuses it there, save_project refuses it unless kind === "image",
   *  and the video exporter's build() pre-check refuses it. */
  | { type: "drawing"; chunks: Stroke[][] };

export type InkKind = "pen" | "pencil" | "marker";
export type ShapeKind = "line" | "rect" | "ellipse" | "arrow";
/** How a Brush preset uses pen pressure (0.9.6). A mouse or finger always
 *  reads full pressure. "size": width follows pressure; "opacity": the
 *  stroke's opacity follows its mean pressure; "both"; "off". The marker is a
 *  constant-width tip: only "off" / "opacity". */
export type PressureMode = "off" | "size" | "opacity" | "both";
/** How much a shaky hand is steadied (0.9.6). "medium" is 0.9.5's feel. */
export type SmoothingLevel = "off" | "low" | "medium" | "high";
/** The eraser (0.9.6, both editors): "stroke" = remove each whole mark it
 *  touches (the default, 0.9.5's behaviour), "pixel" = rub out only the part
 *  touched. */
export type InkEraseMode = "stroke" | "pixel";
/** 0.9.6 shape options, on image shape strokes and PDF shape marks alike.
 *  Each is ABSENT at its default and never written as the default; an older
 *  Taroting drops them and shows a plain opaque outline.
 *  Cleaned by src/core/shape-look.ts `cleanShapeLook`. */
export interface ShapeLook {
  /** whole-shape opacity, 0 <= o < 1 (outline and fill fade together); absent = opaque */
  o?: number;
  /** fill, lowercase #rrggbb — rect and ellipse only; absent = no fill */
  f?: string;
  /** dashed outline (an arrow's head stays solid); absent = solid */
  d?: true;
  /** rect only: corner radius as a FRACTION (0, 0.5] of the shorter side; absent = square */
  r?: number;
}

/** One committed mark on a drawing layer, in LAYER-LOCAL source px (origin = the
 *  layer media box's top-left — the same space as ClipCrop). Immutable once built:
 *  history snapshots share stroke objects by reference.
 *
 *  `p` = standard-alphabet base64, NO padding, of little-endian Float32 triples
 *  [x, y, pressure]*; length is a positive multiple of 16 chars (one point = 12 bytes).
 *  `w` = nominal width in source px (> 0). `c` = lowercase #rrggbb.
 *  `o` = per-stroke opacity 0..1 (pen 1, pencil 0.3+0.7·meanPressure, marker 0.4).
 *  `w` of a stroke made from 0.9.6 on: the size in picture px ÷ the layer's
 *  scale (a pencil's ÷ 1.5 as well, so its widest line is the size). Shapes may
 *  carry the 0.9.6 `ShapeLook` fields. */
export type Stroke =
  | { t: InkKind; c: string; w: number; o: number; p: string }
  | { t: "erase"; w: number; p: string }
  | ({ t: ShapeKind; c: string; w: number; a: [number, number]; b: [number, number] } & ShapeLook);

/** Image-project colour/tone adjustments of one PHOTO layer. Every field is an
 *  integer; 0 is identity. Ranges: hue -180..180 (degrees), all others -100..100.
 *  Absent `Clip.adjust` === identity. */
export interface ClipAdjust {
  exposure: number;
  brightness: number;
  contrast: number;
  highlights: number;
  shadows: number;
  saturation: number;
  hue: number;
  warmth: number;
  tint: number;
}

/** A reference to an original media file on disk. Originals are never modified. */
export interface MediaRef {
  id: string;
  path: string;
  /** size + mtime form the identity for cache keys and relink detection */
  size: number;
  mtimeMs: number;
  kind: MediaKind;
  duration: number;
  fps?: Rational;
  width?: number;
  height?: number;
  container?: string;
  vcodec?: string;
  acodec?: string;
  pixFmt?: string;
  bitDepth?: number;
  hasAudio: boolean;
  audioRate?: number;
  audioChannels?: number;
  /** present → synthetic media (solid/text); no file is probed */
  generator?: Generator;
  /** Stills only: `width`/`height` are what THIS app's decoders present, the
   *  same size in the preview and in export (the invariant schema 2 records for
   *  video). For a file the WebView turns by its EXIF orientation (a JPEG, a
   *  PNG with an eXIf before its image data — measured) that is the oriented
   *  size and export autorotates to match; for one it does not it is the coded
   *  size and the file also carries `noAutorotate` — one per-file rule,
   *  `exif::read_still` in the backend.
   *  Stamped by `probe_media` on every new still and by the load-time
   *  orientation repair; a still without it is re-checked against its file
   *  header once, and so, once, is a PNG or WebP stamped without
   *  `noAutorotate` by an earlier build of the rule. The repair is idempotent
   *  without the flag — it only saves the re-check — so a copy that loses it
   *  is safe. */
  oriented?: true;
  /** Stills only: the WebView draws this file's pixels UNTURNED whatever
   *  orientation tag it may carry — every WebP and TIFF, and a PNG whose first
   *  IDAT comes before any eXIf chunk (measured: WebView2 reads an eXIf only
   *  before IDAT; ffmpeg reads one anywhere). Export and thumbnails then decode
   *  it with `-noautorotate` too — a no-op on an untagged file — and
   *  `width`/`height` are the coded size. Decided PER FILE from the chunk
   *  headers by the backend (probe + the load-time repair), by where a tag
   *  could sit, never by reading one. Never set on a JPEG or a BMP. */
  noAutorotate?: true;
  /** Video only: this file's H.264 stream carries in-band headers that must
   *  not be believed — a damaged recording whose garbage frames happen to
   *  parse as parameter sets (SPS/PPS: they re-size ffmpeg's decoder and wreck
   *  every clean frame after them) or as SEI (a display-orientation SEI turns
   *  every later frame). Every ffmpeg decode of the file for EXPORT then
   *  removes the in-band SPS/PPS/SEI (input bitstream filter
   *  `filter_units=remove_types=6|7|8`), so the header's (`avcC`) parameter
   *  sets are the only ones in force — what the MP4 spec says an `avc1`
   *  stream carries anyway. Stamped by the editor only, when the preview's
   *  repair plan reports `repair.dropsHeaders` (see `RepairNote` in ipc.ts);
   *  the editor's plan then goes straight to the repair on later opens.
   *  Cleared by relink and Replace media (a different file). Only a literal
   *  `true` is the flag. */
  dropInbandHeaders?: true;
}

/** What `probe_media` returns — a MediaRef without an assigned id. */
export type MediaInfo = Omit<MediaRef, "id">;

export interface ClipCrop {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Applied in fixed order: crop → rotate → flip → scale → position → opacity. */
export interface ClipTransform {
  crop?: ClipCrop;
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  /** 1 = fit project canvas */
  scale: number;
  /** px offset from centered position, in project-canvas space */
  x: number;
  y: number;
  opacity: number;
  /** (0.9.7) Squish: the layer's own vertical size relative to `scale`
   *  (drawn at scale × w by scale × sy × h, before the turn). Absent = 1.
   *  Written only for Cut out pieces (side handles). An older Taroting
   *  ignores it: the piece shows unsquished. */
  sy?: number;
}

export interface ClipAudio {
  /** linear gain 0..2 */
  volume: number;
  muted: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  /** set by Normalize (peak scan); 0 by default */
  gainOffsetDb: number;
  /** true → this video clip contributes no audio (it lives as a detached audio clip) */
  detached: boolean;
}

/** A prop that can be animated over the life of a clip. */
export type AnimProp = "x" | "y" | "scale" | "opacity";

/** One animation control point.
 *  `t` is in SOURCE seconds — the same domain as srcIn/srcOut. Keyframes glue
 *  to media content (not timeline position), so move / trim / split / speed
 *  changes need no remapping: the value at any source time is unchanged, and a
 *  split simply lets both halves share the array (out-of-range "ghost"
 *  keyframes remain legal interpolation anchors). */
export interface Keyframe {
  t: number;
  v: number;
}

/** Per-prop keyframe tracks for a clip. Each array is sorted strictly ascending
 *  by `t`. The `x` and `y` arrays are kept PAIRED (same length, same times) by
 *  the mutations so position animates as a single 2D track. */
export type ClipKeyframes = Partial<Record<AnimProp, Keyframe[]>>;

export interface Clip {
  id: string;
  mediaId: string;
  /** seconds on the timeline */
  timelineStart: number;
  /** source seconds (pre-speed); timeline duration = (srcOut - srcIn) / speed */
  srcIn: number;
  srcOut: number;
  /** 0.25 .. 4 */
  speed: number;
  /** video clips only */
  transform?: ClipTransform;
  audio: ClipAudio;
  /** present → this clip animates one or more transform props */
  keyframes?: ClipKeyframes;
  /** image projects, photo layers only */
  adjust?: ClipAdjust;
  /** (0.9.7) photo layers only */
  piece?: ClipPiece;
  /** (0.9.7) photo layers only; at most CUT_HOLES_MAX, in cut order */
  holes?: ClipHole[];
}

/** (0.9.7) A Cut out piece: this photo layer is part of another one. */
export interface ClipPiece {
  /** the cut's box in this layer's own source px; may reach past the picture
   *  (an outline drawn past its edge); the crop is this box clipped to what
   *  the source showed */
  box: CutBox;
  /** the outline in `box` (a CutShape); absent = the box itself */
  shape?: CutShape;
}

/** (0.9.7) A spot a cut left on a photo layer (the source, or a later piece
 *  that was cut across it). */
export interface ClipHole {
  /** the piece layer's track id */
  of: string;
  /** the same box as the piece's, in this layer's own source px */
  box: CutBox;
  shape?: CutShape;
  /** Fill behind: absent = Transparent (the pixels are removed), "none" =
   *  None (the original shows; the piece is a copy), "#rrggbb" = that colour */
  c?: string;
}

export interface Track {
  id: string;
  kind: "video" | "audio";
  name: string;
  muted: boolean;
  /** invariant: sorted by timelineStart, non-overlapping */
  clips: Clip[];
  /** image projects: layer hidden (eye toggle). Absent = visible. */
  hidden?: true;
}

/** A ruler flag at timeline time `t`. `color` is a palette index 0..5. */
export interface Marker {
  id: string;
  t: number;
  color: number;
}

export interface Timeline {
  /** project timebase (adopted from first video) */
  fps: Rational;
  /** project canvas (adopted from first video) */
  width: number;
  height: number;
  /** invariant: >=1 video track; all video tracks form a contiguous prefix;
   *  array order = z-order with tracks[0] the TOPMOST layer. */
  tracks: Track[];
  /** ruler markers, sorted ascending by t */
  markers?: Marker[];
}

export type ResolutionPreset =
  | "original"
  | "4320p"
  | "2160p"
  | "1440p"
  | "1080p"
  | "720p"
  | "480p"
  | { w: number; h: number };

export interface ExportPreset {
  format: "mp4" | "mov" | "webm" | "gif" | "avi";
  vcodec: "h264" | "hevc" | "av1";
  resolution: ResolutionPreset;
  fps: "original" | number;
  /** kbps; "auto" = quality mode (CRF/CQ) */
  videoBitrate: "auto" | number;
  audioBitrate: "auto" | number;
  useHardware: boolean;
}

/** A `.trt` project file.
 *
 *  `schema` 2 = "media dimensions are display-oriented" (the rotation
 *  migration): the Rust loader re-probes a schema-1 file's video media once,
 *  corrects any transposed width/height, and persists it as 2. New projects
 *  are stamped 2 directly — their media is recorded post-rotation-fix, so the
 *  migration pass has nothing to do and skipping it is free.
 *
 *  `schema` 3 is an IMAGE project and nothing else: the Rust `migrate()`
 *  refuses 3 without `kind: "image"`, and `kind: "image"` below 3. A video
 *  project never carries `kind`, stays 2, and is byte-identical on disk. */
export interface ProjectFile {
  /** 3 = image project (requires kind === "image"), 4 = PDF project
   *  (requires kind === "pdf"). Video projects stay 2. */
  schema: 1 | 2 | 3 | 4;
  /** "image" → image project (schema 3); "pdf" → PDF project (schema 4).
   *  Absent → video project. */
  kind?: "image" | "pdf";
  app: "taroting";
  id: string;
  name: string;
  createdAt: string;
  modifiedAt: string;
  media: MediaRef[];
  timeline: Timeline;
  /** last-used export preset, persisted per project */
  export: ExportPreset;
  /** image projects only */
  image?: ImageMeta;
  /** PDF projects only (schema 4). `media` then holds only the pictures its
   *  image marks use; `timeline` is the empty one every project carries. */
  pdf?: PdfMeta;
  /** A TEMPORARY project the user has edited (mirrors schema.rs
   *  `temp_edited`). Set on the first save after a real edit, dropped on
   *  Keep, never present on a permanent file. Lets the startup sweep keep an
   *  edited orphan (a crash skipped the keep/discard prompt) for Home to offer
   *  back, while untouched ones are still cleared. */
  tempEdited?: true;
  /** (0.9.7) The Elements shelf, oldest first, at most ELEMENTS_MAX. PDF
   *  projects hold only `t: "pdf"` entries, image projects only
   *  `t: "photo"`; video projects never write it (and leave one they find
   *  untouched). Absent = no elements; never written as []. An older
   *  Taroting ignores it and keeps it on save. */
  elements?: ProjectElement[];
}

/* ---------------------------------------------------------------------------
 * PDF projects (schema 4, kind "pdf"). The source PDFs are never modified:
 * the project records which pages to show in which order, how each is turned,
 * the marks drawn on them and the form values typed in. Export writes a NEW
 * file. Every coordinate is in PAGE SPACE: PDF points (1/72 in) of the page as
 * the source stores it — UNROTATED, origin at the top-left of its crop box,
 * y growing DOWN. Turning a page never moves its marks relative to its text.
 * ------------------------------------------------------------------------- */

/** One source PDF. `size` + `mtimeMs` are the identity used to notice a
 *  changed or missing file (like MediaRef). `pages` = its page count when
 *  added (a changed file is re-checked on open). */
export interface PdfSource {
  id: string;
  path: string;
  size: number;
  mtimeMs: number;
  pages: number;
}

export type PdfRotation = 0 | 90 | 180 | 270;

/** One page of the document, in output order. `src` + `page` (0-based) name a
 *  source page; `src: null` is a blank page of `w`×`h` points. `rotate` is
 *  ADDED to the source page's own /Rotate (clockwise, like the viewer). */
export interface PdfPage {
  id: string;
  src: string | null;
  page: number;
  rotate: PdfRotation;
  /** blank pages only (src === null), points, 1..14400 */
  w?: number;
  h?: number;
}

/** A text box's font: the same whitelist as text generators (all ship with
 *  Windows), so export embeds a real system font file. */
export interface PdfTextStyle {
  font: FontFamily;
  /** A non-legacy font; `font` is its fallback (see Generator's fontId). */
  fontId?: FontId;
  /** points, 4..288 */
  size: number;
  c: string;
  bold: boolean;
  italic: boolean;
  align: "left" | "center" | "right";
}

/** A style override on part of a text box's text (0.9.4): sparse fields over
 *  the box's own style (`PdfTextStyle`). Canonical form (core/pdf-runs.ts
 *  `normalizeRuns`): sorted, non-overlapping, inside the text, never splitting
 *  a surrogate pair, at least one field, no field equal to the base, adjacent
 *  identical runs merged. */
export interface PdfTextRun {
  /** [s, e) in UTF-16 units of `text`; 0 <= s < e <= text.length */
  s: number;
  e: number;
  /** `font` and `fontId` travel TOGETHER: a run with `font` sets the pair (its
   *  `fontId` absent = none); `fontId` without `font` is invalid */
  font?: FontFamily;
  fontId?: FontId;
  /** points, 4..288 */
  size?: number;
  /** #rrggbb */
  c?: string;
  bold?: boolean;
  italic?: boolean;
}

/** A mark on a page (page space, see above). Colours are lowercase #rrggbb.
 *  `o` = opacity 0..1: required on ink and highlight; optional on text,
 *  shapes, pictures and signatures (0.9.6), where absent = opaque and it is
 *  never stored as 1; never on whiteout, a page picture, a cut-out or a cut
 *  fill. A text box's `o` fades its text, fill and border together. An older
 *  Taroting drops an optional `o` and shows the mark opaque. Ink reuses the
 *  image editor's Stroke point encoding (`p` = base64 Float32 [x, y,
 *  pressure] triples) so its input, smoothing and outline code serve both
 *  editors. */
export type PdfAnnot =
  | { id: string; t: "ink"; kind: InkKind; c: string; w: number; o: number; p: string }
  | { id: string; t: "highlight"; c: string; o: number; rects: [number, number, number, number][] }
  | ({
      id: string;
      t: "text";
      x: number;
      y: number;
      w: number;
      h: number;
      text: string;
      r?: PdfRotation;
      /** box fill, #rrggbb; absent = transparent */
      bg?: string;
      /** box border, #rrggbb (1 pt); absent = none */
      border?: string;
      /** per-range style overrides (0.9.4), canonical form; absent = none
       *  (never `[]`). An older Taroting drops them and shows the base style. */
      runs?: PdfTextRun[];
      /** opacity 0..1 of the whole box (0.9.6); absent = opaque */ o?: number;
    } & PdfTextStyle)
  | ({ id: string; t: ShapeKind; c: string; w: number; a: [number, number]; b: [number, number] } & ShapeLook)
  /** an opaque cover box (default white) — typically with a text box on top */
  | { id: string; t: "whiteout"; x: number; y: number; w: number; h: number; c: string }
  /** a picture: `media` is a ProjectFile.media id (kind "image"), so relink works.
   *  `bg` (0.9.5, "page picture"): the picture IS the page (pictures added as
   *  pages) — painted under every other mark of its page whatever its place in
   *  the list, never hit by a tool, and always drawn into the exported page's
   *  content. Absent = an ordinary picture mark (never `false`). An older
   *  Taroting drops the flag and shows an ordinary picture. */
  | { id: string; t: "image"; x: number; y: number; w: number; h: number; media: string; r?: PdfRotation; bg?: true; o?: number }
  /** a signature: vector strokes normalised to a 0..1 box, drawn into x,y,w,h */
  | { id: string; t: "signature"; x: number; y: number; w: number; h: number; c: string; strokes: string[]; r?: PdfRotation; o?: number }
  /** a cut-out (0.9.6): the part `cut` = [x, y, w, h] of a SOURCE page — in
   *  the page space of page `page` (0-based) of source `src` — lifted out and
   *  drawn into this mark's box x, y, w, h (stretched to it: the box need not
   *  keep the cut's proportions). Its content is turned by −r inside the box
   *  as a picture's is, but here `r` is a CONTENT turn relative to this
   *  page's space — 0 for a piece on a page that shows its source page the
   *  same way — never the page's display turn. Part of the page: drawn over
   *  the page's own content and its cut fills and under every other mark,
   *  whatever its place in the list, and always written into the exported
   *  page's content. An older Taroting drops it. */
  | { id: string; t: "cutout"; x: number; y: number; w: number; h: number; src: string; page: number; cut: [number, number, number, number]; r?: PdfRotation;
      /** (0.9.7) the outline in `cut`; absent = the box (every 0.9.6 cut). An
       *  older Taroting drops it. */
      shape?: CutShape }
  /** the spot a cut-out left behind (0.9.6): its box on the page it was cut
   *  from, filled with `c` (#rrggbb; absent = no fill — the original shows
   *  and the piece is a copy). `of` = that cut-out's id (it may sit on any
   *  page). Part of the page under every cut-out and mark, never hit by a
   *  tool, removed with its cut-out. A cut-out has none (a pasted or
   *  duplicated copy), one, or several (its page duplicated). An older
   *  Taroting drops it. */
  | { id: string; t: "cutfill"; x: number; y: number; w: number; h: number; of: string; c?: string;
      /** (0.9.7) the same outline as its piece's */
      shape?: CutShape };

/* `r` on text, image and signature marks: the page's DISPLAY turn when the
 * mark was placed (source /Rotate + PdfPage.rotate, clockwise). The mark's
 * content is drawn turned by -r inside its page-space box, so it reads upright
 * on screen on a page stored sideways (a landscape scan with /Rotate 90), and
 * in the exported file. Absent = 0. A box's x/y/w/h stay in page space. */

export type PdfAnnotKind = PdfAnnot["t"];
export type PdfCutout = Extract<PdfAnnot, { t: "cutout" }>;
export type PdfCutFill = Extract<PdfAnnot, { t: "cutfill" }>;

/** The four shapes Cut out cuts with (0.9.7). */
export type CutShapeKind = "rect" | "ellipse" | "lasso" | "polygon";

/** (0.9.7) The outline of a cut that is not a rectangle, in the cut's OWN
 *  box: (0, 0) is the box's top-left, (1, 1) its bottom-right, y down, in the
 *  space the cut was made in (source page space / picture px), before any
 *  turn. Absent on a mark = the box itself (a rectangle: every 0.9.6 cut).
 *  - ellipse: the ellipse inscribed in the box
 *  - polygon: straight edges through the corners in `p`, closed
 *  - lasso:   a smooth closed curve through the points in `p`
 *  `p` = standard padded base64 of little-endian Uint16 pairs [u, v], each
 *  value/65535 of the box's width / height; 3..CUT_SHAPE_MAX_POINTS points.
 *  An older Taroting drops it: the cut shows as its box. */
export type CutShape = { k: "ellipse" } | { k: "polygon"; p: string } | { k: "lasso"; p: string };

/** [x, y, w, h] in the cut's own space: source page points (PDF) or a
 *  photo layer's own source px (image). */
export type CutBox = [number, number, number, number];

/** (0.9.7) The most elements one project keeps. */
export const ELEMENTS_MAX = 100;

/** (0.9.7) A piece kept on the Elements shelf of a PDF project: the part
 *  `cut` of page `page` (0-based) of source `src`, in that page's space
 *  (PDF points, unrotated, origin top-left, as PdfCutout.cut), cut to
 *  `shape` (absent = the rectangle). `rot` = the DISPLAY turn of the page it
 *  was cut on (source /Rotate + PdfPage.rotate), absent = 0, so a placement
 *  on a page turned differently is turned by the difference. */
export interface PdfElement {
  id: string;
  t: "pdf";
  src: string;
  page: number;
  cut: [number, number, number, number];
  shape?: CutShape;
  rot?: PdfRotation;
}

/** (0.9.7) A piece kept on the Elements shelf of an image project. No
 *  pixels: the photo FILE (as a photo layer's MediaRef names it), its
 *  adjustments, the cut's box and outline in the file's own px (as
 *  ClipPiece), the window it showed when it was cut (absent = box ∩ the
 *  picture), and the size and turn it had on the canvas. */
export interface PhotoElement {
  id: string;
  t: "photo";
  media: ElementMedia;
  adjust?: ClipAdjust;
  box: CutBox;
  shape?: CutShape;
  win?: ClipCrop;
  look: ElementLook;
}

/** The file identity of a photo element: a subset of MediaRef. An element
 *  keeps its own copy because an image project drops a MediaRef no layer
 *  uses. */
export interface ElementMedia {
  path: string;
  size: number;
  mtimeMs: number;
  width: number;
  height: number;
  oriented?: true;
  noAutorotate?: true;
}

/** How a photo element was drawn: ClipTransform's scale (canvas px per
 *  source px in the image editor, `geom.ts` layerToCanvas), the squish `sy`
 *  (absent = 1), the quarter turn and the flips. */
export interface ElementLook {
  scale: number;
  sy?: number;
  rotate: 0 | 90 | 180 | 270;
  flipH?: true;
  flipV?: true;
}

export type ProjectElement = PdfElement | PhotoElement;

/** A typed form value: text / choice (selected export values) / checkbox or
 *  radio (on = true). Keyed per SOURCE by the pdf.js annotation id of the
 *  widget ("12R"), which is what pdf.js renders and saves by. */
export type PdfFormValue = string | boolean | string[];

export interface PdfExportPreset {
  /** draw marks into the page instead of writing them as annotations */
  flattenMarks: boolean;
  /** turn filled form fields into plain page content (no longer fillable) */
  flattenForms: boolean;
}

export interface PdfMeta {
  sources: PdfSource[];
  pages: PdfPage[];
  /** by PdfPage.id; absent / empty = no marks */
  annots: Record<string, PdfAnnot[]>;
  /** by PdfSource.id, then pdf.js widget annotation id */
  forms: Record<string, Record<string, PdfFormValue>>;
  export?: PdfExportPreset;
}

export const PDF_SCHEMA = 4;
/** Guards for crafted .trt files (load-time; never a user refusal). */
export const PDF_MAX_PAGES = 10_000;
export const PDF_MAX_ANNOTS_PER_PAGE = 5_000;
/** Style runs in one text mark (`runs`); more = the whole array is dropped. */
export const PDF_TEXT_MAX_RUNS = 2_000;

/** "pdf" (0.9.5): one page holding the rendered picture — a JPEG at
 *  quality < 100, a lossless PNG (alpha kept) at 100. */
export type ImageExportFormat = "png" | "jpeg" | "webp" | "pdf";
export interface ImageExportPreset {
  format: ImageExportFormat;
  /** 1..100; JPEG/WebP/PDF only. WebP 100 = lossless (Chromium's own rule);
   *  PDF 100 = a lossless PNG page, below = a JPEG page at that quality. */
  quality: number;
  /** percent of the canvas, or an explicit output size */
  size: 100 | 50 | 25 | { w: number; h: number };
}
export interface ImageMeta {
  /** "transparent" or a validated lowercase #rrggbb */
  background: string;
  /** last-used image export options, persisted per project */
  export?: ImageExportPreset;
}

export type ActionId =
  | "playPause"
  | "stop"
  | "stepFwd"
  | "stepBack"
  | "jumpFwd"
  | "jumpBack"
  | "goStart"
  | "goEnd"
  | "split"
  | "delete"
  | "rippleDelete"
  | "undo"
  | "redo"
  | "save"
  | "copy"
  | "paste"
  | "toggleSnap"
  | "toggleLoop"
  | "addMarker"
  | "export"
  | "goHome"
  | "fullscreen"
  | "redoAlt"
  | "prevFile"
  | "nextFile"
  | "seekBack"
  | "seekFwd"
  | "imgSelect"
  | "imgPen"
  | "imgPencil"
  | "imgMarker"
  | "imgEraser"
  | "imgShape"
  | "imgText"
  | "imgRuler"
  | "imgSizeDown"
  | "imgSizeUp"
  | "imgZoomIn"
  | "imgZoomOut"
  | "imgZoomFit"
  | "imgZoom100"
  | "imgPanHold"
  | "pdfHighlight"
  | "pdfText"
  | "pdfWhiteout"
  | "pdfFillForms"
  | "duplicate"
  | "find"
  | "pdfPages"
  | "pdfProperties"
  | "imageLayers"
  | "imageProperties"
  | "closeGaps"
  | "editorMedia"
  | "editorProperties"
  | "pdfCutOut";

/** The three user-settable colours of the "custom" theme.
 *
 *  Every one of them is a colour — there is no dark/light switch any more. The
 *  app's light-or-dark character is READ OFF the background's relative
 *  luminance (`deriveCustomTheme` in core/session.ts), so a near-black and a
 *  near-white background both produce a coherent app without asking.
 *
 *  All three are used EXACTLY as picked — no contrast floor, no readability
 *  nudge. The app can therefore be themed into something illegible on purpose;
 *  Settings → Appearance is deliberately exempt from the custom palette so that
 *  is always reversible (`SAFE_APPEARANCE` in core/session.ts).
 *
 *  All three are stored as validated lowercase `#rrggbb` and are re-validated
 *  at every sink (see `normalizeHexColor` in core/session.ts): settings.json is
 *  opaque to the backend, so a hand-edited or corrupt value reaches the
 *  frontend completely untyped.
 *
 *  MIGRATION: v0.7.4 pre-release carried `base: "dark" | "light"` plus
 *  `primary` / `secondary`. `sanitizeSettings` reads that shape — `base` maps
 *  to the matching stock background, `primary` to `accent`, `secondary` is
 *  dropped (audio clips and waveforms now follow the accent) — so an existing
 *  settings.json neither crashes nor produces a nonsense colour. */
export interface CustomTheme {
  /** The app background, exactly as picked. The whole surface ramp — panel,
   *  raised, input, hover, active, borders, ruler ticks — is derived from it,
   *  its luminance decides whether the app renders dark or light, and it is
   *  also the ink drawn on accent-filled surfaces (`--on-accent`). */
  background: string;
  /** Buttons, selection, focus rings, the toggled-on state, drop overlays, and
   *  the timeline's video clips, audio clips and waveforms. Used verbatim. */
  accent: string;
  /** The text ramp: --text-1 exactly as picked, plus the two quieter steps
   *  mixed from it toward the panel. */
  text: string;
}

/** Where a media file opened from File Explorer lands. Neither creates anything permanent:
 *  "viewer" shows it with no project; "editor" makes a TEMPORARY project. */
export type OpenWith = "viewer" | "editor";

export interface Settings {
  schema: 1;
  theme: "dark" | "light" | "system" | "custom";
  /** Only consulted when `theme === "custom"`; always present so the picker
   *  has something to open on. */
  customTheme: CustomTheme;
  autosaveSeconds: number;
  defaultExportDir: string | null;
  lastExportDir: string | null;
  hardwareAccel: boolean;
  cacheLimitMB: number;
  proxyMedia: boolean;
  /** drag a clip on the canvas → snap its center to the project center */
  snapCenterGuides: boolean;
  /** Underline misspelled words in the text boxes the user types content
   *  into (PDF text boxes, image and video text, Fill forms fields), with the
   *  WebView's own checker. Read when a box is built (core/spell-check.ts). */
  spellCheck: boolean;
  /** (0.9.7) the shape Cut out cuts with, in both editors; remembered */
  cutShape: CutShapeKind;
  /** where a media file opened from File Explorer lands (see `OpenWith`).
   *  Replaces 0.8's `tempOpenWith` boolean, which the sanitizer still reads
   *  once as a migration hint and never writes back. */
  openWith: OpenWith;
  /** preview/monitor listening level 0..1 — NOT baked into clips or exports */
  monitorVolume: number;
  /** Height of the timeline panel in px, written by dragging its top divider.
   *  Clamped to [TIMELINE_HEIGHT_MIN, TIMELINE_HEIGHT_MAX] on read AND write —
   *  settings.json is opaque to the backend, so a hand-edited value reaches the
   *  frontend untyped and must never produce an unusable layout. */
  timelineHeight: number;
  shortcuts: Record<ActionId, string>;
  /** image editor: recently used ink colours, most recent first, ≤ 6, lowercase
   *  #rrggbb. Sanitized on read like every field (`asInkColors` in
   *  core/session.ts); diagnostics report only how many there are. */
  inkColors: string[];
  /** PDF editor: saved signatures, newest first, ≤ PDF_SIGNATURES_MAX. Each is
   *  vector strokes normalised to a 0..1 box (`strokes` = Stroke-style base64
   *  Float32 [x, y, pressure] triples) and the box's width/height `aspect`.
   *  Sanitized on read (`asPdfSignatures` in core/session.ts). Local only:
   *  never in a project file except as a placed mark. */
  pdfSignatures: PdfSignature[];
  /** PDF editor: each tool's last colour / size / text style, so a tool
   *  comes back as the user left it. Sanitized on read (`asPdfToolStyle`). */
  pdfToolStyle: PdfToolStyle;
}

/** Remembered PDF tool styles. Every key optional; colours lowercase
 *  #rrggbb; sizes are points (every tool, 0.9.6; ink, shape and eraser sizes
 *  were CSS px before). */
export interface PdfToolStyle {
  colors?: Partial<Record<"highlight" | "pen" | "pencil" | "marker" | "shape" | "text", string>>;
  sizes?: Partial<Record<"pen" | "pencil" | "marker" | "eraser" | "shape" | "text", number>>;
  shape?: ShapeKind;
  font?: FontFamily;
  /** A non-legacy text font; `font` is its fallback. */
  fontId?: FontId;
  /** text boxes: last fill / border, null = none */
  textBg?: string | null;
  textBorder?: string | null;
  /** (0.9.6) the next mark's opacity 0..1: per Brush preset, and for Shapes
   *  and the Text tool */
  opacity?: Partial<Record<"pen" | "pencil" | "marker" | "shape" | "text", number>>;
  /** (0.9.6) how each Brush preset uses pen pressure */
  pressure?: Partial<Record<InkKind, PressureMode>>;
  /** (0.9.6) one value for the whole Brush */
  smoothing?: SmoothingLevel;
  /** (0.9.6) "stroke" = Whole, "pixel" = Part */
  eraserMode?: InkEraseMode;
  /** (0.9.6) the next shape's fill #rrggbb; null = none */
  shapeFill?: string | null;
  shapeDashed?: boolean;
  shapeRounded?: boolean;
}

export interface PdfSignature {
  strokes: string[];
  /** width / height of the box the strokes were drawn in, 0.1..20 */
  aspect: number;
}
export const PDF_SIGNATURES_MAX = 3;

/** The one clamp for `timelineHeight`, shared by the sanitizer and the drag
 *  handle so the two can never disagree about what a legal height is. The
 *  minimum keeps the ruler plus one lane usable; the maximum keeps the preview
 *  from collapsing on a 768-tall laptop. */
export const TIMELINE_HEIGHT_MIN = 160;
export const TIMELINE_HEIGHT_MAX = 640;

export interface RecentItem {
  path: string;
  name: string;
  modifiedAt: string;
  durationSec: number;
  thumb: string | null;
  /** on-disk size of the .trt file, refreshed by list_recents */
  sizeBytes: number;
  /** ISO 8601; stamped when the project is opened (absent until first open) */
  openedAt?: string;
  /** "image" / "pdf" for those project types; absent for video projects */
  kind?: "image" | "pdf";
}

export interface RecentsIndex {
  schema: 1;
  items: RecentItem[];
}

export const DEFAULT_SHORTCUTS: Record<ActionId, string> = {
  playPause: "Space",
  stop: "Shift+Space",
  stepFwd: "ArrowRight",
  stepBack: "ArrowLeft",
  jumpFwd: "Shift+ArrowRight",
  jumpBack: "Shift+ArrowLeft",
  goStart: "Home",
  goEnd: "End",
  split: "S",
  delete: "Delete",
  rippleDelete: "Shift+Delete",
  undo: "Ctrl+Z",
  redo: "Ctrl+Shift+Z",
  save: "Ctrl+S",
  copy: "Ctrl+C",
  paste: "Ctrl+V",
  toggleSnap: "N",
  toggleLoop: "L",
  addMarker: "M",
  export: "Ctrl+E",
  goHome: "Ctrl+W",
  fullscreen: "F",
  // New actions go at the END: key order is the binding order (a chord bound to
  // several actions of one mode dispatches the first one listed that has a
  // handler), so appending never changes what an existing chord does.
  redoAlt: "Ctrl+Y",
  prevFile: "ArrowLeft",
  nextFile: "ArrowRight",
  seekBack: "Shift+ArrowLeft",
  seekFwd: "Shift+ArrowRight",
  // The image editor's own actions, image mode only (ACTION_MODES). None shares
  // a mode with an editor or viewer action, so these defaults cannot collide
  // with a stock chord — only with a user's custom one, and sanitizeShortcuts
  // then leaves that chord to the user and this action unbound.
  imgSelect: "V",
  imgPen: "P",
  imgPencil: "B",
  imgMarker: "H",
  imgEraser: "E",
  imgShape: "U",
  // Image mode only: the PDF editor's own Text box tool keeps "T" there.
  imgText: "T",
  imgRuler: "R",
  imgSizeDown: "[",
  imgSizeUp: "]",
  imgZoomIn: "Ctrl+=",
  imgZoomOut: "Ctrl+-",
  imgZoomFit: "Ctrl+0",
  imgZoom100: "Ctrl+1",
  // Resolved by the image editor's own keydown/keyup pair through
  // `resolveChord`, never by a ShortcutManager handler: holding needs keyup.
  imgPanHold: "Space",
  // The PDF editor's own tools (pdf mode). The ink tools, ruler, brush size and
  // zoom are the image editor's actions, widened to pdf mode in ACTION_MODES.
  pdfHighlight: "L",
  pdfText: "T",
  pdfWhiteout: "W",
  pdfFillForms: "F",
  // Search the PDF's text (viewer showing a PDF, and the PDF editor).
  find: "Ctrl+F",
  duplicate: "Ctrl+D",
  // The PDF editor's two side panels (0.9.4): the page rail and the inspector.
  pdfPages: "F4",
  pdfProperties: "Shift+F4",
  // The image editor's two side panels (0.9.4): the layers panel and the
  // inspector. The same chords as the PDF pair: the two never share a screen.
  imageLayers: "F4",
  imageProperties: "Shift+F4",
  // Close gaps (0.9.6), video editor only. G is bound on no screen.
  closeGaps: "G",
  // The video editor's two side panels (0.9.6): the media bin and the
  // inspector, on the image and PDF editors' chords (no screen shares two).
  editorMedia: "F4",
  editorProperties: "Shift+F4",
  // The PDF editor's Cut out tool (0.9.6).
  pdfCutOut: "C",
};

/** Which screens an action lives on. A chord conflicts only with an action that shares a
 *  mode; a ShortcutManager binds only its own mode's actions. `image` is the Phase-3 image
 *  editor: Phase 3 adds its own ActionIds and may WIDEN an existing row (copy/paste/delete),
 *  never narrow one. Record<ActionId, …> makes the compiler demand a row per new action.
 *
 *  Why seekBack/seekFwd are their own actions rather than jumpBack/jumpFwd in the viewer:
 *  the viewer seeks ±5 s while the editor's jump is ±1 s ("Jump forward 1s"), one action
 *  cannot mean both, and both must stay rebindable. */
export type ShortcutMode = "editor" | "viewer" | "image" | "pdf";
export const ACTION_MODES: Readonly<Record<ActionId, readonly ShortcutMode[]>> = {
  playPause: ["editor", "viewer"],
  stop: ["editor"],
  stepFwd: ["editor"],
  stepBack: ["editor"],
  jumpFwd: ["editor"],
  jumpBack: ["editor"],
  goStart: ["editor", "viewer"],
  goEnd: ["editor", "viewer"],
  split: ["editor"],
  // Delete / Copy mean "the selected layer" / "the whole image" in image mode.
  delete: ["editor", "image", "pdf"],
  rippleDelete: ["editor"],
  undo: ["editor", "image", "pdf"],
  redo: ["editor", "image", "pdf"],
  redoAlt: ["editor", "image", "pdf"],
  save: ["editor", "image", "pdf"],
  copy: ["editor", "image", "pdf"],
  // Editor-only ON PURPOSE: a bound chord is preventDefault()ed by the
  // ShortcutManager, which would kill the DOM `paste` event the image editor
  // reads pasted pixels from.
  paste: ["editor", "pdf"],
  toggleSnap: ["editor"],
  toggleLoop: ["editor"],
  addMarker: ["editor"],
  export: ["editor", "image", "pdf"],
  goHome: ["editor", "viewer", "image", "pdf"],
  fullscreen: ["editor", "viewer"],
  prevFile: ["viewer"],
  nextFile: ["viewer"],
  seekBack: ["viewer"],
  seekFwd: ["viewer"],
  imgSelect: ["image", "pdf"],
  imgPen: ["image", "pdf"],
  imgPencil: ["image", "pdf"],
  imgMarker: ["image", "pdf"],
  imgEraser: ["image", "pdf"],
  imgShape: ["image", "pdf"],
  imgText: ["image"],
  imgRuler: ["image", "pdf"],
  imgSizeDown: ["image", "pdf"],
  imgSizeUp: ["image", "pdf"],
  imgZoomIn: ["image", "pdf", "viewer"],
  imgZoomOut: ["image", "pdf", "viewer"],
  imgZoomFit: ["image", "pdf", "viewer"],
  imgZoom100: ["image", "pdf", "viewer"],
  imgPanHold: ["image", "pdf"],
  pdfHighlight: ["pdf"],
  pdfText: ["pdf"],
  pdfWhiteout: ["pdf"],
  pdfFillForms: ["pdf"],
  find: ["viewer", "pdf"],
  duplicate: ["pdf"],
  pdfPages: ["pdf"],
  pdfProperties: ["pdf"],
  imageLayers: ["image"],
  imageProperties: ["image"],
  closeGaps: ["editor"],
  editorMedia: ["editor"],
  editorProperties: ["editor"],
  pdfCutOut: ["pdf", "image"],
};

/** The stock DARK palette's --bg-app, --accent and --text-1 — so switching to
 *  "Custom" starts from what the app already looks like rather than a jolt.
 *  Feeding these three back through `deriveCustomTheme` reproduces the built-in
 *  Dark theme; a test pins that. */
export const DEFAULT_CUSTOM_THEME: CustomTheme = {
  background: "#111113",
  accent: "#6c7cff",
  text: "#ececf1",
};

/** What the pre-release `base` enum meant, kept only so an already-written
 *  settings.json migrates to a sensible colour instead of a fallback. Values
 *  are the two shipped palettes' --bg-app / --text-1. */
export const LEGACY_BASE_COLORS = {
  dark: { background: "#111113", text: "#ececf1" },
  light: { background: "#f6f6f8", text: "#1b1b20" },
} as const;

export const DEFAULT_SETTINGS: Settings = {
  schema: 1,
  theme: "dark",
  customTheme: DEFAULT_CUSTOM_THEME,
  autosaveSeconds: 3,
  defaultExportDir: null,
  lastExportDir: null,
  hardwareAccel: true,
  cacheLimitMB: 2048,
  proxyMedia: true,
  snapCenterGuides: true,
  spellCheck: true,
  cutShape: "rect",
  openWith: "viewer",
  monitorVolume: 1,
  timelineHeight: 280,
  shortcuts: DEFAULT_SHORTCUTS,
  inkColors: [],
  pdfSignatures: [],
  pdfToolStyle: {},
};

/** Which family an openable extension belongs to (see media-extensions.json).
 *  "document" (PDF) is openable — viewer, Explorer, Home — but it is NOT media:
 *  it never goes on a video timeline or into an image project. */
export type MediaFamily = "video" | "gif" | "image" | "audio" | "document";
/** What the viewer steps through together: video+gif+image, audio alone, or
 *  documents alone. */
export type StepFamily = "visual" | "audio" | "document";

/** The ONE list of openable extensions, shared with the backend: the Rust side
 *  reads the same JSON with `include_str!` (src-tauri/src/media/extensions.rs),
 *  so the picker, drop, open-with and the viewer's folder stepping can never
 *  disagree about what counts as media. Lowercase, no dots, no extension in two
 *  families, and never `trt` — src/dev/media-extensions.test.ts pins all four. */
export const MEDIA_EXTENSIONS: Readonly<Record<MediaFamily, readonly string[]>> = MEDIA_EXT;
/** Every importable MEDIA extension (what a video or image project can take
 *  in) — documents excluded. Derived: never hand-edit a copy. */
export const MEDIA_FILE_EXTENSIONS: ReadonlySet<string> = new Set(
  (["video", "gif", "image", "audio"] as const).flatMap((f) => MEDIA_EXTENSIONS[f]),
);
/** PDF documents: open in the viewer or as a PDF project. */
export const DOCUMENT_FILE_EXTENSIONS: ReadonlySet<string> = new Set(MEDIA_EXTENSIONS.document);
/** Everything the app OPENS (Explorer, Home drop/Open, viewer stepping):
 *  media plus documents. */
export const OPENABLE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...MEDIA_FILE_EXTENSIONS,
  ...DOCUMENT_FILE_EXTENSIONS,
]);

/** `ext` lowercased, no dot (core/format.ts `fileExt` returns exactly that). */
export function mediaFamilyOf(ext: string): MediaFamily | null {
  for (const f of ["video", "gif", "image", "audio", "document"] as const) {
    if (MEDIA_EXTENSIONS[f].includes(ext)) return f;
  }
  return null;
}
export function stepFamilyOf(ext: string): StepFamily | null {
  const f = mediaFamilyOf(ext);
  return f === null ? null : f === "audio" ? "audio" : f === "document" ? "document" : "visual";
}

/** Crafted-.trt guard for image canvases (load-time only; never a user refusal). */
export const IMAGE_CANVAS_MAX_SIDE = 65535;
/** Chromium canvas limits (kMaxSkiaDim / kMaxCanvasArea): above these the app renders
 *  at the largest size that fits and says so — it never refuses the photo. */
export const RENDER_MAX_SIDE = 32767;
export const RENDER_MAX_AREA = 268_435_456;
/** libwebp bitstream limit per side */
export const WEBP_MAX_SIDE = 16383;
/** Strokes per drawing chunk. Appending a stroke copies only the chunk index and
 *  the last chunk, so unlimited undo stays linear in memory. */
export const STROKE_CHUNK = 256;

export const DEFAULT_EXPORT_PRESET: ExportPreset = {
  format: "mp4",
  vcodec: "h264",
  resolution: "original",
  fps: "original",
  videoBitrate: "auto",
  audioBitrate: "auto",
  useHardware: true,
};
