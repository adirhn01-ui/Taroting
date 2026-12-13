// The PDF feature's internal contract: the page view both the viewer and the
// PDF editor mount (src/pdf/view/), and the context the editor's parts share
// (src/pdf/editor/). Interfaces only — no code, no imports of pdf.js values —
// so any module may import it without pulling a chunk in.
//
// UNITS, once, because every bug here would be a unit mix-up:
//   - page space — PDF points of the page as its source stores it: UNROTATED,
//     origin at the crop box's top-left, y DOWN (core/types.ts PdfAnnot).
//   - client px  — CSS px, what pointer events and layout report.
//   - `zoom`     — CSS px per point (1 = 72 dpi at 100% display scaling;
//     the UI's "100%" is zoom 96/72 so a page shows at its printed size).
// A page's on-screen box is its page box turned by (source /Rotate + the
// project's PdfPage.rotate) and scaled by zoom; the conversions below are the
// ONLY way any tool goes between page space and the screen.

import type { PdfRotation } from "../core/types";
import type { Store } from "../core/store";
import type { ProjectSession } from "../core/session";

/** An opened source document. `doc` is pdf.js's PDFDocumentProxy, typed
 *  loosely here so this file never imports pdf.js. */
export interface PdfDoc {
  /** PdfSource.id in a project; the file path in the viewer */
  id: string;
  path: string;
  doc: unknown;
  numPages: number;
  /** per page (0-based): crop box size in points, unrotated, and its own /Rotate */
  pageInfo(index: number): Promise<{ w: number; h: number; rotate: PdfRotation }>;
  /** ends the worker-side document; the view stops using it first */
  destroy(): Promise<void>;
}

/** Why a document did not open. "password" → ask, then call open again with it. */
export type PdfOpenError =
  | { kind: "password"; retry: boolean }
  | { kind: "invalid" }
  | { kind: "missing" }
  | { kind: "other"; message: string };

/** One page slot in the strip, in display order. */
export interface PdfViewPage {
  /** stable key: PdfPage.id in the editor, "p<index>" in the viewer */
  key: string;
  /** null = blank page of w×h points */
  doc: PdfDoc | null;
  index: number;
  /** added to the page's own /Rotate */
  rotate: PdfRotation;
  w?: number;
  h?: number;
  /** editor only (0.9.5): a blank page's page picture, for the rail's
   *  thumbnail — its box as FRACTIONS (0..1) of the unrotated page, the
   *  file's identity (`file`: equal for the same file content), the URL of
   *  the original file and, when there is one, `thumb`: the app's small
   *  cached thumbnail of it (a URL), which the rail shows instead (the
   *  original only when the thumbnail fails). The strip shows the picture
   *  through the mark layer instead. */
  picture?: PdfViewPicture;
  /** editor only (0.9.5): a picture on this page (its page picture or an
   *  ordinary picture mark) has a missing file; the rail marks the page */
  missingPicture?: true;
}

export interface PdfViewPicture {
  file: string;
  url: string;
  thumb?: () => Promise<string>;
  /** (0.9.5) the file is missing: the rail shows a placeholder, asks nothing */
  missing?: true;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type PdfFit = "width" | "page";

export interface PdfViewState {
  /** CSS px per point */
  zoom: number;
  /** the fit mode zoom follows on resize, or null once the user zooms by hand */
  fit: PdfFit | null;
  /** 0-based slot index of the page that owns the viewport centre line */
  current: number;
  count: number;
}

/** Result of a hit test or conversion: a point on a page, in page space. */
export interface PagePoint {
  key: string;
  x: number;
  y: number;
}

/** A rectangle in PAGE SPACE: [x, y, w, h] (points, origin top-left, y down).
 *  Search hits, selectionRects(), reveal() and PdfAnnot highlight rects all use it. */
export type PageRect = [number, number, number, number];

/** A search hit: page slot + rects in page space (for highlighting/scrolling). */
export interface PdfSearchHit {
  key: string;
  rects: PageRect[];
}

export interface PdfViewEvents {
  /** a page slot came within the render margin (its overlay now exists) */
  pagevisible: { key: string; overlay: HTMLElement };
  /** a page slot left the render margin (its overlay is about to be removed) */
  pagehidden: { key: string };
  /** a page's canvas finished painting at the current zoom */
  pagerendered: { key: string };
  /** zoom or layout changed: overlays must re-place their content */
  layout: void;
}

/**
 * The continuous page strip. Vertical scroll, pages centred, a gap between
 * them. Only pages within ~1 viewport of the visible area are rendered; their
 * canvases are recycled and the total of rendered backing pixels is capped.
 * Text layers exist only on rendered pages. Nothing runs at rest: no timer, no
 * frame loop; work happens on scroll, resize, zoom or setPages.
 */
export interface PdfView {
  /** the scroll container; the host places it */
  readonly el: HTMLElement;
  readonly state: Store<PdfViewState>;
  /** replace the strip (editor: after any page op). Keeps the page that was
   *  current in view when it still exists. Unchanged slots keep their canvas. */
  setPages(pages: PdfViewPage[]): void;
  scrollToPage(slot: number, opts?: { smooth?: boolean }): void;
  /** scroll so this page-space rect is visible (search hits) */
  reveal(key: string, rect: PageRect): void;
  /** draw search hits as an overlay layer; `active` (index into hits) is
   *  emphasised. [] clears. */
  setSearchHits(hits: PdfSearchHit[], active: number): void;
  setZoom(zoom: number, anchor?: { clientX: number; clientY: number }): void;
  fit(mode: PdfFit): void;
  /** the overlay container of a page while it is rendered, else null. Absolutely
   *  positioned over the page box, same size, pointer-events none by default
   *  (tools set it on the surfaces they add). Cleared by the view on pagehidden. */
  overlay(key: string): HTMLElement | null;
  /** page space → client px (accounts for rotation, zoom and scroll) */
  pageToClient(key: string, x: number, y: number): { x: number; y: number } | null;
  /** Whether a client point is where the pages show: inside the strip's
   *  client box. False on its scrollbars, on the room kept for one, on its
   *  border and beyond it. */
  inView(clientX: number, clientY: number): boolean;
  /** client px → page space of the page under the point, or null (a gap, or
   *  a point that is not `inView`: the page that continues behind a scrollbar
   *  or a panel is not under the pointer) */
  clientToPage(clientX: number, clientY: number): PagePoint | null;
  /** client px → page space of a GIVEN page (may fall outside it: drags) */
  clientToPageOf(key: string, clientX: number, clientY: number): { x: number; y: number } | null;
  /** the page-space rects of the current text selection, grouped by page
   *  (the Highlight tool's input); [] when nothing is selected */
  selectionRects(): PdfSearchHit[];
  /** text layer on/off (the editor turns it off while an ink tool owns the pointer) */
  setTextLayer(on: boolean): void;
  /** forms layer (pdf.js AnnotationLayer, renderForms) on/off — Fill forms mode */
  setFormsLayer(on: boolean): void;
  on<K extends keyof PdfViewEvents>(type: K, fn: (e: PdfViewEvents[K]) => void): () => void;
  /** re-render one page's canvas (e.g. a source changed); cheap no-op if hidden */
  invalidate(key: string): void;
  dispose(): void;
}

export interface PdfViewOptions {
  /** text selection layer (viewer: on; editor: on unless an ink tool is active) */
  textLayer: boolean;
  /** forms values: read on render, written on user input (Fill forms mode).
   *  Absent → forms layer unavailable. Keyed by (doc id, pdf.js annotation id). */
  forms?: {
    get(docId: string, annotId: string): import("../core/types").PdfFormValue | undefined;
    set(docId: string, annotId: string, value: import("../core/types").PdfFormValue): void;
  };
  /** page gap in CSS px (default 16) */
  gap?: number;
}

export interface PdfSearch {
  /** runs over every page's text (cached after the first pass; off the UI
   *  thread's critical path: yields between pages) */
  find(query: string, opts?: { caseSensitive?: boolean }): Promise<PdfSearchHit[]>;
  /** a pending find() then resolves to [] */
  cancel(): void;
}

/** The thumbnail rail. Lazily renders small images on idle, only for rail
 *  items near its own viewport. */
export interface PdfThumbRail {
  readonly el: HTMLElement;
  setPages(pages: PdfViewPage[]): void;
  /** follows the view's current page */
  setCurrent(slot: number): void;
  dispose(): void;
}

export interface PdfThumbRailOptions {
  onPick(slot: number): void;
  /** editor only: drag to reorder; called once on drop with the new order of keys */
  onReorder?(keys: string[]): void;
  /** editor only: right-click / menu key on a thumbnail */
  onContextMenu?(slots: number[], at: { clientX: number; clientY: number }): void;
  /** editor only: multi-select (Ctrl/Shift click) — the selected slots */
  selection?: Store<number[]>;
  /** (0.9.6) a chooser: a plain click, Enter or Space adds or removes the
   *  page, Shift+click / Shift+arrow add every page in between; needs
   *  `selection`. Never set by the editor's rail or the viewer. */
  toggle?: boolean;
}

/* ------------------------------ editor ------------------------------ */

export type PdfToolId =
  | "select"
  | "highlight"
  | "pen"
  | "pencil"
  | "marker"
  | "eraser"
  | "shape"
  | "text"
  | "whiteout"
  | "image"
  | "signature"
  | "cutout";

export interface PdfToolState {
  tool: PdfToolId;
  colors: { highlight: string; pen: string; pencil: string; marker: string; shape: string; text: string };
  /** points for every tool (0.9.6; ink/eraser/shape were CSS px before) */
  sizes: { pen: number; pencil: number; marker: number; eraser: number; shape: number; text: number };
  shape: import("../core/types").ShapeKind;
  font: import("../core/types").FontFamily;
  fontId?: import("../core/types").FontId;
  /** a new text box's fill / 1 pt border, #rrggbb; null = none */
  textBg: string | null;
  textBorder: string | null;
  /** the Brush preset the Brush button picks (never remembered) */
  brush: import("../core/types").InkKind;
  /** the next mark's opacity 0..1, per Brush preset and for Shapes / Text */
  opacity: { pen: number; pencil: number; marker: number; shape: number; text: number };
  pressure: {
    pen: import("../core/types").PressureMode;
    pencil: import("../core/types").PressureMode;
    marker: import("../core/types").PressureMode;
  };
  smoothing: import("../core/types").SmoothingLevel;
  eraserMode: import("../core/types").InkEraseMode;
  /** the next shape's fill #rrggbb; null = none */
  shapeFill: string | null;
  shapeDashed: boolean;
  shapeRounded: boolean;
  /** null = hidden; page space of the page it lies on */
  ruler: { key: string; cx: number; cy: number; angle: number } | null;
  /** (0.9.7) the shape the next cut is made with (Settings → cutShape, one
   *  key shared with the image editor; never part of pdfToolStyle) */
  cutShape: import("../core/types").CutShapeKind;
}

/** A text box open for typing (marks/text.ts). While one is open the
 *  inspector shows THAT box and edits it live. */
export interface PdfTextEditing {
  key: string;
  /** the mark's id (a new box gets its id when it lands) */
  id: string;
  /** a NEW box's look while it is not a mark yet (the inspector edits this;
   *  the box lands with it, in its one history step); null = an existing
   *  mark (edited through the project, one step per control gesture) */
  draft: Extract<import("../core/types").PdfAnnot, { t: "text" }> | null;
  /** land the box and leave it selected (Escape) */
  commit(): void;
  /** close the editor writing nothing (Delete in the panel) */
  discard(): void;
  /** focus back in the text, the caret where it was */
  refocus(): void;
  /** (0.9.4 runs) the selected part of the text, [s, e) UTF-16 offsets into
   *  the box's text, s < e; null = no selection (a collapsed caret): style
   *  controls then act on the whole box. Updated in place by the editor on
   *  selection change (publish through `ctx.textEdit` so listeners hear it). */
  range: { s: number; e: number } | null;
  /** (0.9.4 runs) style `range` with `patch` (core/pdf-runs `applyRunStyle`;
   *  `font` sets the font pair). Does nothing while `range` is null. Lands
   *  with the text as one history step when the editor closes. */
  applyRange(patch: import("../core/pdf-runs").PdfRunPatch): void;
  /** (0.9.4 runs) what the inspector shows: `styleSummary` of the box's
   *  current text and runs over `range` (null = the whole box). */
  styleOf(): import("../core/pdf-runs").PdfResolvedStyle;
  /** (0.9.4 runs) the panel is writing these per-run fields to the WHOLE box
   *  (no range): the editor takes them off its live runs (`clearRunFields`)
   *  as one undo step of its own, keeps its other uncommitted styles, and
   *  knows the project write that follows as its own. Called by the
   *  inspector BEFORE that write. */
  clearFields(fields: readonly import("../core/pdf-runs").PdfRunField[]): void;
}

/** What every part of the PDF editor is handed. Built once per mount by the
 *  shell (src/pdf/editor/shell.ts); parts read it and never replace it. */
export interface PdfEditorCtx {
  session: ProjectSession;
  view: PdfView;
  /** open source documents by PdfSource.id */
  docs: ReadonlyMap<string, PdfDoc>;
  tools: Store<PdfToolState>;
  /** selected annotation ids (with their page keys) — the select tool's state */
  selection: Store<{ key: string; id: string }[]>;
  /** selected page slots in the rail. The shell keeps it on the same PAGES
   *  across reorders and undo/redo (it remembers the ids behind the slots and
   *  re-maps them after every page change). */
  pageSelection: Store<number[]>;
  /** the text box open for typing, or null (marks/text.ts sets it) */
  textEdit: Store<PdfTextEditing | null>;
  /** "annotate" = tools own the pointer; "forms" = Fill forms mode (form
   *  widgets own it, tools are disabled). Transient, default "annotate". */
  mode: Store<"annotate" | "forms">;
  /** true when any open source has fillable fields (enables the Fill forms switch) */
  hasForms: Store<boolean>;
  /** (0.9.5) the picture files known to be missing on disk, by identity
   *  (model.ts `mediaFileKey`): their marks draw a placeholder. Absent or
   *  empty = none (the usual case: nothing is looked up). */
  missingPictures?: Store<ReadonlySet<string>>;
  /** ProjectSession.holdAutosave passthrough (pointer-down → hold, up → release) */
  holdAutosave(): () => void;
  /** register a body-parked surface's closer; dispose closes all */
  registerOverlay(close: () => void): () => void;
  /** The editor's ONE ShortcutManager("pdf") belongs to the shell; parts add
   *  handlers through this (an action bound twice: the later handler wins until
   *  it is removed). Returns the unbind. */
  bindKey(action: import("../core/types").ActionId, fn: (e: KeyboardEvent) => void): () => void;
  /** pdf.js widget/annotation layers and inputs inside the strip are typing
   *  targets; parts call this to know whether a key belongs to a text field */
  isTyping(target: EventTarget | null): boolean;
  /** Leave this editor for `to` through the shell's exits — the temporary
   *  project's Keep/Discard prompt and the unsaved-edits save run first, and an
   *  editor destination inherits this editor's `returnTo`. A part must never
   *  call `navigate` itself: main.ts go() does not read `leaveGuard`.
   *  Always set by the shell; optional only so test contexts may omit it. */
  leave?(to: import("../core/nav").Route): void;
  /** (0.9.6) Open a source PDF the project gains after mount (a cut-out
   *  pasted from another project) and register it in `docs` under
   *  `src.id`; null when it can't be used as recorded (missing, changed,
   *  protected, unreadable, fewer than `need` pages, or the editor closed).
   *  Always set by the shell; optional only so test contexts may omit it. */
  openSource?(src: import("../core/types").PdfSource, need?: number): Promise<PdfDoc | null>;
}

/** Where the shell lets each part put its UI (all inside the editor root). */
export interface PdfEditorHosts {
  /** left of the transport row under the page strip: the tool buttons */
  toolbar: HTMLElement;
  /** the right-hand panel (tool/mark/page properties) */
  inspector: HTMLElement;
  /** in the top bar, before Settings/Export (empty since 0.9.3's review:
   *  the Fill forms switch lives in the inspector) */
  topbar: HTMLElement;
}

/** A part of the editor (tools, panels): mounted with the ctx and its hosts,
 *  disposed with the editor (disposal must remove everything it added). */
export type PdfEditorPart = (ctx: PdfEditorCtx, hosts: PdfEditorHosts) => { dispose(): void };
