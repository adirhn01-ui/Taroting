// The PDF editor's right-hand panel — the video inspector's markup and sheet
// (.insp-section, .insp-slider, the twin number). It shows whatever the user
// touched LAST (`focus`): picking a tool shows that tool, selecting marks
// shows the marks, clicking a page thumbnail shows the pages:
//   - marks → their properties: colour, size, opacity (every kind but
//     whiteout), a shape's fill, dash and corners, the text style, a text
//     box's fill and border, a cut-out's Fill behind, Delete;
//   - pages (the rail) → "N pages selected", turn, delete;
//   - a tool → its style: the Brush's presets with their size, opacity,
//     colour, pressure and smoothing (src/image/ink/ink-panel.ts, the same
//     controls as the image editor's), the eraser's size and Whole / Part,
//     the shape with its look, the text font, size, opacity and a new text
//     box's fill and border; with Select, the "Document" section and its
//     Fill forms switch;
//   - Fill forms mode → the "Document" section, whatever the tool.
// While a text box is open for typing (ctx.textEdit) the panel shows THAT
// box whatever was touched last: a new box's look is its draft (no history:
// it lands with the box, in one step), an existing box is edited through the
// project as any mark; either way the Text tool's defaults follow, so the
// next box matches, and focus goes back to the text afterwards.
// The Fill forms switch is one field: its label over the .switch, both at the
// panel's left edge like every other field; the mode itself belongs to
// forms.ts.
//
// Live commit, as in the image inspector: a control's continuous changes go
// through session.replace() and ONE history step lands when the gesture ends
// (commitFrom(before)); a commit lands only if the project is still the one
// this gesture last wrote (another writer in between wins). Tool style edits
// write ctx.tools only — never the project, never history.
//
// REBUILD DISCIPLINE: the panel rebuilds only when its STRUCTURE changes
// (another panel kind, another mix of mark kinds); otherwise each control
// re-reads its value and writes the DOM only when it moved. Nothing at rest.

import "../../editor/inspector/inspector.css";
import "./marks/marks.css";
import type { ActionId, FontFamily, FontId, InkKind, PdfAnnot, ProjectFile, ShapeKind } from "../../core/types";
import { isFontId, isLegacyFont } from "../../core/font-id";
import { mountFontPicker, onFontsChanged } from "../../fonts";
import { registerBeforeClose } from "../../core/app-close";
import { normalizeHexColor, settingsStore, updateSettings } from "../../core/session";
import { describeError } from "../../core/ipc";
import { ROUND_FRACTION, fillable } from "../../core/shape-look";
import { inkPresets, mountColorButton, pushRecentColor } from "../../ui/color-button";
import { toast } from "../../ui/toast";
import { imgIcon } from "../../image/icons";
import { BRUSH_PRESETS, clampBrushOpacity, isInkKind, pressureFor } from "../../image/ink/brush";
import { mountBrushPanel, mountEraserPanel, mountMore, mountShapePanel, mountSizeControl, type InkControl } from "../../image/ink/ink-panel";
import { clampInkSize, inkSizeOf, inkWidthFor } from "../../image/ink/sizes";
import { clearRunFields, type PdfResolvedStyle, type PdfRunField, type PdfRunPatch } from "../../core/pdf-runs";
import {
  cutFillOf,
  deletePages,
  pageAnnots,
  removeAnnots,
  rotatePages,
  setCutFill,
  setMarkOpacity,
  setShapeLook,
  setTextBox,
  setTextFont,
  setTextRuns,
  updateAnnot,
  type PdfAnnotPatch,
  type TextBoxLook,
} from "../model";
import { hasOpacity, markOpacity } from "../opacity";
import type { PdfEditorCtx, PdfEditorPart, PdfTextEditing, PdfToolId, PdfToolState } from "../types";
import { CLEAR_FORM_LABEL, FILL_FORMS_LABEL, FORMS_TIP, NO_FIELDS_NOTE, clearForm, setFillForms } from "./forms";
import { sameEdit } from "./marks/env";
import { FONT_MIN, clampFont, clampWidthPt, frameOf, withFrameH } from "./marks/geom";
import { textBoxHeight, textFaces } from "./marks/render";
import { selectedMarks, selectionMemo } from "./marks/select";

/* ------------------------------------------------------------------ */
/* Pure rules                                                          */
/* ------------------------------------------------------------------ */

export const FONTS: readonly FontFamily[] = ["Segoe UI", "Arial", "Georgia", "Times New Roman", "Courier New", "Impact"];

/** The shared ink shelf and recents (one copy for every editor's colour rows). */
export { BASE_INK_COLORS, inkPresets, withRecent } from "../../ui/color-button";

type ColorKey = keyof PdfToolState["colors"];
type SizeKey = keyof PdfToolState["sizes"];

/** The tool colour a tool draws with (signature = the pen's), or null. */
export function toolColorKey(tool: PdfToolId): ColorKey | null {
  switch (tool) {
    case "highlight":
    case "pen":
    case "pencil":
    case "marker":
    case "shape":
    case "text":
      return tool;
    case "signature":
      return "pen";
    default:
      return null;
  }
}
export function toolSizeKey(tool: PdfToolId): SizeKey | null {
  return tool === "pen" || tool === "pencil" || tool === "marker" || tool === "eraser" || tool === "shape" || tool === "text" ? tool : null;
}

const SHAPE_CHOICES: readonly [ShapeKind, string][] = [
  ["line", "Line"],
  ["arrow", "Arrow"],
  ["rect", "Rectangle"],
  ["ellipse", "Ellipse"],
];

const TOOL_LABEL: Record<PdfToolId, string> = {
  select: "Select",
  highlight: "Highlight text",
  pen: "Pen",
  pencil: "Pencil",
  marker: "Marker",
  eraser: "Eraser",
  shape: "Shapes",
  text: "Text",
  whiteout: "Whiteout",
  image: "Image",
  signature: "Signature",
  cutout: "Cut out",
};

const KIND_LABEL: Record<PdfAnnot["t"], string> = {
  ink: "Ink",
  highlight: "Highlight",
  text: "Text",
  line: "Line",
  arrow: "Arrow",
  rect: "Rectangle",
  ellipse: "Ellipse",
  whiteout: "Whiteout",
  image: "Image",
  signature: "Signature",
  cutout: "Cut-out",
  cutfill: "Fill behind",
};

// a picture and a cut-out draw what they hold: no colour of their own
const hasColor = (a: PdfAnnot): boolean => a.t !== "image" && a.t !== "cutout";
const hasWidth = (a: PdfAnnot): boolean => a.t === "ink" || a.t === "line" || a.t === "arrow" || a.t === "rect" || a.t === "ellipse";
const isShape = (a: PdfAnnot): boolean => a.t === "line" || a.t === "arrow" || a.t === "rect" || a.t === "ellipse";

/** The Highlight text panel's note: what the tool does, and where freehand
 *  marking lives instead (the Brush's Marker draws the same yellow by hand). */
export const HIGHLIGHT_NOTE = "Select text on the page to highlight it, or hold Alt and drag to highlight an area. To draw freehand, use the Brush's Marker.";
/** The Eraser panel's note while Part is chosen. */
export const PART_ERASE_NOTE = "Part rubs out pen, pencil and marker lines. Other marks stay as they are.";

/** The Cut out tool's tip, under the chosen shape's how-to. */
export const CUT_TIP = "Then move the piece, resize or squish it, or copy it to another page.";
/** What an exported cut-out carries (the tool's panel and a piece's). */
export const CUT_NOTE =
  "An exported PDF still holds the whole page a cut-out came from, hidden, and what is under its fill. To share only what shows, export the pages as images.";

/** `p` with the fill colour of every selected cut-out set (`c`) or taken off
 *  (`null` = None: the original shows again); other marks are left alone. */
export function setCutFillSelected(p: ProjectFile, sel: readonly { key: string; id: string }[], c: string | null): ProjectFile {
  let next = p;
  for (const m of selectedMarks(p, sel)) if (m.a.t === "cutout") next = setCutFill(next, m.a.id, c);
  return next;
}

/** The shortcut of each Brush preset (they pick it). */
export const PRESET_ACTION: Readonly<Record<InkKind, ActionId>> = { pen: "imgPen", pencil: "imgPencil", marker: "imgMarker" };

/** The Brush preset in hand: the tool while one is, else the one the Brush
 *  button would pick. */
export function presetOf(s: Pick<PdfToolState, "tool" | "brush">): InkKind {
  return isInkKind(s.tool) ? s.tool : isInkKind(s.brush) ? s.brush : "pen";
}
const presetLabel = (k: InkKind): string => BRUSH_PRESETS.find((p) => p.id === k)?.label ?? "Pen";

/** The stroke width a "Size" writes on mark `a`: a size is the widest line the
 *  mark paints, so a pencil (up to 1.5 × its width) stores less. Points. */
export function widthForSize(a: PdfAnnot, size: number): number {
  return clampWidthPt(a.t === "ink" ? inkWidthFor(a.kind, size) : size);
}
/** The size a mark's stored width reads as in the panel, or undefined. */
export function sizeOfMark(a: PdfAnnot): number | undefined {
  if (a.t === "ink") return inkSizeOf(a.kind, a.w);
  return isShape(a) && "w" in a ? a.w : undefined;
}

/** Which panel fields a mark kind takes: a field shared by name across kinds
 *  must not cross them (`w` is a stroke width on ink and shapes, but a BOX
 *  width on text, whiteout, pictures and signatures). `strokeSize` is the
 *  Size control's value, turned into each mark's own `w` (widthForSize). */
const FIELD_KINDS: Record<string, (a: PdfAnnot) => boolean> = {
  w: hasWidth,
  strokeSize: hasWidth,
  c: hasColor,
  o: hasOpacity,
  font: (a) => a.t === "text",
  fontId: (a) => a.t === "text",
  size: (a) => a.t === "text",
  bold: (a) => a.t === "text",
  italic: (a) => a.t === "text",
  align: (a) => a.t === "text",
};

/** `patch` cut to the fields mark `a`'s kind takes from the panel. */
export function patchForKind(a: PdfAnnot, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) {
    const ok = FIELD_KINDS[k];
    if (!ok || !ok(a)) continue;
    const v = patch[k];
    if (k === "strokeSize") {
      if (typeof v === "number" && Number.isFinite(v)) out.w = widthForSize(a, v);
    } else out[k] = v;
  }
  return out;
}

/** A font pick as a panel patch: the legacy field always, and `fontId` —
 *  `null` for a legacy pick, which takes any `fontId` off (see `withFontPick`). */
export function fontPatch(v: { legacy: FontFamily; fontId?: FontId }): { font: FontFamily; fontId: FontId | null } {
  return { font: v.legacy, fontId: isFontId(v.fontId) && !isLegacyFont(v.fontId) ? v.fontId : null };
}

/** `o` with a patch's `fontId` applied the seam's way: a string sets it,
 *  `null` deletes the key (a legacy pick stores no `fontId` at all); no
 *  `fontId` in the patch leaves `o` as it is. Returns a fresh object. */
export function withFontPick<T extends object>(o: T, patch: Record<string, unknown>): T {
  if (!("fontId" in patch)) return o;
  const next = { ...o } as Record<string, unknown>;
  const v = patch.fontId;
  if (typeof v === "string" && isFontId(v)) next.fontId = v;
  else delete next.fontId;
  return next as T;
}

// The face rule lives in marks/render.ts so the text editor's Ctrl+B / Ctrl+I
// share it without importing this panel.
export { textFaces };

type TextMark = Extract<PdfAnnot, { t: "text" }>;

const RUN_FIELDS: readonly PdfRunField[] = ["font", "size", "c", "bold", "italic"];

/** The per-run properties a panel patch writes ("font" = the font pair). */
export function runFieldsOf(patch: Record<string, unknown>): PdfRunField[] {
  return RUN_FIELDS.filter((k) => k in patch);
}

/** A panel patch as a patch for the selected part of a text box's text, or
 *  null when it carries nothing or anything a run cannot take (alignment, a
 *  box look). A font pick keeps its pair: a legacy pick (`fontId: null`) is
 *  `{ font }`, a library pick `{ font, fontId }`. */
export function runPatchOf(patch: Record<string, unknown>): PdfRunPatch | null {
  const out: PdfRunPatch = {};
  let any = false;
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (k === "font" && typeof v === "string") out.font = v as FontFamily;
    else if (k === "fontId" && (v === null || v === undefined)) continue;
    else if (k === "fontId" && typeof v === "string" && isFontId(v)) out.fontId = v;
    else if (k === "size" && typeof v === "number") out.size = v;
    else if (k === "c" && typeof v === "string") out.c = v;
    else if ((k === "bold" || k === "italic") && typeof v === "boolean") out[k] = v;
    else return null;
    any = true;
  }
  if (!any || (out.fontId !== undefined && out.font === undefined)) return null;
  return out;
}

/** `next` (a text mark with a whole-box write applied to its base) with the
 *  written per-run properties taken off its runs; a mark without runs, or a
 *  write of none of them, comes back as it is. */
function withRunsCleared(next: TextMark, fields: readonly PdfRunField[]): TextMark {
  if (!next.runs || fields.length === 0) return next;
  const runs = clearRunFields(next, next.runs, fields);
  const out = { ...next };
  if (runs) out.runs = runs;
  else delete out.runs;
  return out;
}

/** A patch for one mark: only the fields its kind takes; a text mark's box
 *  grows (along its upright frame's down direction) to keep every line. The
 *  height is measured with the runs as the whole-box write leaves them. */
export function patchFor(a: PdfAnnot, patch: Record<string, unknown>): PdfAnnotPatch {
  const own = patchForKind(a, patch);
  // a legacy pick's `fontId: null` means "take it off": never written as a value
  if (own.fontId === null) delete own.fontId;
  if (a.t !== "text") return own as PdfAnnotPatch;
  const next = withRunsCleared({ ...a, ...own } as TextMark, runFieldsOf(own));
  const H = Math.max(frameOf(next).H, textBoxHeight(next));
  if (H === frameOf(a).H) return own as PdfAnnotPatch;
  return { ...own, ...withFrameH(a, H) } as PdfAnnotPatch;
}

/** `p` with `patch` applied to every selected mark, each taking only the
 *  fields its kind has (see FIELD_KINDS). A font pick (`fontPatch`: `font`
 *  with a `fontId` key) on a text mark goes through `setTextFont`, which can
 *  add, replace or take off `fontId`; the rest of the patch (and the box
 *  growing for the new font) follows on the mark as it then stands.
 *  Opacity (`o`) goes through `setMarkOpacity`, which can add or take off
 *  the optional field (a shape or text box at 100 % carries no `o`). */
export function patchSelected(p: ProjectFile, sel: readonly { key: string; id: string }[], patch: Record<string, unknown>): ProjectFile {
  let next = p;
  const { o, ...rest } = patch;
  const pick = typeof rest.font === "string" && "fontId" in rest;
  for (const m of selectedMarks(p, sel)) {
    let a = m.a;
    if (pick && a.t === "text") {
      const fontId = typeof rest.fontId === "string" ? rest.fontId : undefined;
      next = setTextFont(next, m.key, a.id, fontId === undefined ? { legacy: rest.font as FontFamily } : { legacy: rest.font as FontFamily, fontId });
      a = pageAnnots(next, m.key).find((x) => x.id === m.a.id) ?? a;
    }
    const own = patchFor(a, rest);
    if (Object.keys(own).length) next = updateAnnot(next, m.key, a.id, own);
    // whole-box rule (0.9.4 runs): a per-run property written to the box's
    // base comes off every run, in the same project (so the same step)
    if (a.t === "text" && a.runs) {
      const fields = runFieldsOf(patchForKind(a, rest));
      const cur = pageAnnots(next, m.key).find((x) => x.id === a.id);
      if (fields.length && cur?.t === "text" && cur.runs) next = setTextRuns(next, m.key, a.id, clearRunFields(cur, cur.runs, fields));
    }
    if (typeof o === "number") next = setMarkOpacity(next, m.key, m.a.id, o);
  }
  return next;
}

/** `p` with a shape look (fill / dash / rounded corners) set on every selected
 *  shape that can take it: a fill only on rectangles and ellipses, rounded
 *  corners only on rectangles; other marks are left alone. */
export function shapeLookSelected(p: ProjectFile, sel: readonly { key: string; id: string }[], patch: { f?: string | null; d?: boolean; r?: number | null }): ProjectFile {
  let next = p;
  for (const m of selectedMarks(p, sel)) {
    if (!isShape(m.a)) continue;
    const own: { f?: string | null; d?: boolean; r?: number | null } = {};
    if (patch.f !== undefined && fillable(m.a.t)) own.f = patch.f;
    if (patch.d !== undefined) own.d = patch.d;
    if (patch.r !== undefined && m.a.t === "rect") own.r = patch.r;
    if (Object.keys(own).length) next = setShapeLook(next, m.key, m.a.id, own);
  }
  return next;
}

/** `p` with a text box look (fill / border) set on every selected text mark;
 *  other kinds are left alone. */
export function lookSelected(p: ProjectFile, sel: readonly { key: string; id: string }[], look: TextBoxLook): ProjectFile {
  let next = p;
  for (const m of selectedMarks(p, sel)) if (m.a.t === "text") next = setTextBox(next, m.key, m.a.id, look);
  return next;
}

/** What the panel shows: the last thing the user touched. */
export type InspectorFocus = "tool" | "marks" | "pages";

/** The focus after a change: a tool picked → "tool"; a selection that
 *  became something new → that; one that emptied → back to the tool. */
export function nextFocus(
  focus: InspectorFocus,
  change: { tool?: boolean; marks?: number; pages?: number },
): InspectorFocus {
  if (change.tool) return "tool";
  if (change.marks !== undefined) return change.marks > 0 ? "marks" : focus === "marks" ? "tool" : focus;
  if (change.pages !== undefined) return change.pages > 0 ? "pages" : focus === "pages" ? "tool" : focus;
  return focus;
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const sameRefs = (a: readonly { key: string; id: string }[], b: readonly { key: string; id: string }[]): boolean =>
  a.length === b.length && a.every((r, i) => r.key === b[i]!.key && r.id === b[i]!.id);

/** A label for the selected marks: "Pen" (an ink mark reads as the Brush
 *  preset that drew it), "Rectangle", "3 marks". */
export function selectionLabel(marks: readonly PdfAnnot[]): string {
  if (marks.length === 1) {
    const a = marks[0]!;
    return a.t === "ink" && isInkKind(a.kind) ? presetLabel(a.kind) : KIND_LABEL[a.t];
  }
  return `${marks.length} marks`;
}

/* ------------------------------------------------------------------ */
/* Gestures (live edit → one step), as image/inspector.ts createGestures */
/* ------------------------------------------------------------------ */

interface Gesture {
  /** a live write; `apply` gets the gesture's START snapshot, so a value
   *  dragged up and back down lands from where it began (a text box grown
   *  by a large font size shrinks back when the size comes back down) */
  write(apply: (base: ProjectFile) => void): void;
  hold(): void;
  commit(): void;
  /** end WITHOUT a step: when the project is still what this gesture last
   *  wrote, `restore` gets its start snapshot (a picker's Escape) */
  cancel(restore: (before: ProjectFile) => void): void;
}

export function createGestures(
  session: { readonly project: ProjectFile; commitFrom(before: ProjectFile): void },
  holdAutosave: () => () => void,
): { gesture(): Gesture; flush(): void; readonly pending: number } {
  const pending = new Set<Gesture>();
  const gesture = (): Gesture => {
    let before: ProjectFile | null = null;
    let written: ProjectFile | null = null;
    let release: (() => void) | null = null;
    const begin = (): void => {
      if (before) return;
      before = session.project;
      written = before;
      pending.add(g);
    };
    const g: Gesture = {
      hold() {
        begin();
        release ??= holdAutosave();
      },
      write(apply) {
        begin();
        if (!sameEdit(session.project, written!)) before = session.project;
        apply(before!);
        written = session.project;
      },
      commit() {
        const b = before;
        const mine = written !== null && sameEdit(session.project, written);
        before = null;
        written = null;
        pending.delete(g);
        if (b && mine && !sameEdit(session.project, b)) session.commitFrom(b);
        release?.();
        release = null;
      },
      cancel(restore) {
        const b = before;
        const mine = written !== null && sameEdit(session.project, written);
        before = null;
        written = null;
        pending.delete(g);
        if (b && mine && !sameEdit(session.project, b)) restore(b);
        release?.();
        release = null;
      },
    };
    return g;
  };
  return {
    gesture,
    flush() {
      for (const g of [...pending]) g.commit();
    },
    get pending() {
      return pending.size;
    },
  };
}

/* ------------------------------------------------------------------ */
/* The panel                                                           */
/* ------------------------------------------------------------------ */

const UNSET: unique symbol = Symbol("unset");

/** The Cut out shape chooser, loaded the first time the tool's panel is
 *  shown; from then on every build of that panel is synchronous. */
type ChooserModule = typeof import("../../image/ink/cut-shape-panel");
let chooser: ChooserModule | null = null;

export const inspectorPart: PdfEditorPart = (ctx: PdfEditorCtx, hosts) => {
  const host = hosts.inspector;
  const { session } = ctx;
  host.classList.add("inspector");
  const root = document.createElement("div");
  root.className = "insp-body pdfmk-insp";
  host.appendChild(root);

  let disposed = false;
  let cleanup: (() => void)[] = [];
  let syncs: (() => void)[] = [];
  let builtKey: string | null = null;
  const gestures = createGestures(session, () => ctx.holdAutosave());

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  function on(t: EventTarget, type: string, fn: (e: Event) => void): void {
    t.addEventListener(type, fn);
    cleanup.push(() => t.removeEventListener(type, fn));
  }
  function watch<T>(read: () => T, write: (v: T) => void): void {
    let last: T | typeof UNSET = UNSET;
    const run = (): void => {
      const v = read();
      if (Object.is(v, last)) return;
      last = v;
      write(v);
    };
    run();
    syncs.push(run);
  }
  /** a shared ink control (src/image/ink/ink-panel.ts) living with this build */
  function inkControl<C extends InkControl>(c: C): C {
    syncs.push(() => c.sync());
    cleanup.push(() => c.dispose());
    return c;
  }
  function section(title: string): HTMLElement {
    const s = el("div", "insp-section");
    s.appendChild(el("div", "insp-section__title", title));
    return s;
  }
  function field(label: string, control: HTMLElement): HTMLElement {
    const f = el("div", "field insp-field");
    f.appendChild(el("label", undefined, label));
    f.appendChild(control);
    return f;
  }
  function button(html: string, cls: string, onClick: () => void, title?: string): HTMLButtonElement {
    const b = el("button", cls);
    b.type = "button";
    b.innerHTML = html;
    if (title) {
      b.title = title;
      b.setAttribute("aria-label", title);
    }
    on(b, "click", (e) => {
      if ((e as MouseEvent).detail > 0) b.blur();
      onClick();
    });
    return b;
  }

  const sel = (): { key: string; id: string }[] => ctx.selection.get();
  /** the text box open for typing, if any */
  const editing = () => ctx.textEdit.get();
  const draftOf = (): Extract<PdfAnnot, { t: "text" }> | null => editing()?.draft ?? null;
  const resolveSel = selectionMemo();
  /** shared between reads (the project and the selection are replaced, never
   *  changed in place): read it, never change it */
  const marks = (): readonly PdfAnnot[] => {
    const d = draftOf();
    return d ? [d] : resolveSel(session.project, sel());
  };

  /* ---------- writing the marks (or the open box's draft) ---------- */

  type Look = TextBoxLook | undefined;
  /** `p` with `patch` (and a text box look) on the selected marks */
  const applyTo = (p: ProjectFile, s: readonly { key: string; id: string }[], patch: Record<string, unknown>, look: Look): ProjectFile => {
    const next = Object.keys(patch).length ? patchSelected(p, s, patch) : p;
    return look ? lookSelected(next, s, look) : next;
  };
  /** the open new box's draft with `patch` and `look` applied */
  const setDraft = (patch: Record<string, unknown>, look: Look): void => {
    const e = editing();
    const d = e?.draft;
    if (!e || !d) return;
    const own = patchForKind(d, patch);
    // whole-box rule: the written per-run properties come off the draft's runs
    const next = withRunsCleared(withFontPick({ ...d, ...patchFor(d, patch) } as TextMark, own), runFieldsOf(own)) as unknown as Record<string, unknown>;
    for (const k of ["bg", "border"] as const) {
      if (!look || !(k in look)) continue;
      const v = look[k];
      if (v === null) delete next[k];
      else if (typeof v === "string") next[k] = v;
    }
    // a box at 100 % carries no `o` (setMarkOpacity's rule)
    if (typeof next.o === "number" && next.o >= 1) delete next.o;
    ctx.textEdit.set({ ...e, draft: next as unknown as Extract<PdfAnnot, { t: "text" }> });
  };
  /** while a box is open, the Text tool's defaults follow its look */
  const mirrorTool = (patch: Record<string, unknown>, look: Look): void => {
    if (!editing()) return;
    ctx.tools.update((st) => {
      let n = st;
      const set = <K extends keyof PdfToolState>(k: K, v: PdfToolState[K]): void => {
        if (n[k] !== v) n = { ...n, [k]: v };
      };
      if (typeof patch.font === "string" && FONTS.includes(patch.font as FontFamily)) set("font", patch.font as FontFamily);
      if ("fontId" in patch && n.fontId !== (isFontId(patch.fontId) ? patch.fontId : undefined)) n = withFontPick(n, patch);
      if (typeof patch.size === "number" && n.sizes.text !== patch.size) n = { ...n, sizes: { ...n.sizes, text: patch.size } };
      if (typeof patch.c === "string" && n.colors.text !== patch.c) n = { ...n, colors: { ...n.colors, text: patch.c } };
      if (typeof patch.o === "number" && n.opacity.text !== patch.o) n = { ...n, opacity: { ...n.opacity, text: patch.o } };
      if (look && "bg" in look) set("textBg", look.bg ?? null);
      if (look && "border" in look) set("textBorder", look.border ?? null);
      return n;
    });
  };
  /** the open box while part of its text is selected: the per-run controls
   *  (font, size, colour, Bold, Italic) style that part */
  const ranged = (): PdfTextEditing | null => {
    const e = editing();
    return e && e.range ? e : null;
  };
  /** what the per-run controls show: the selected part's summary (first
   *  character's font, size, colour; Bold / Italic only if all of it), or
   *  null = the box's own style */
  const rangeStyle = (): PdfResolvedStyle | null => ranged()?.styleOf() ?? null;
  /** a per-run write while part of the text is selected goes to the editor
   *  (its own undo step; it lands with the text when the box closes), never
   *  to the project; true when it went there */
  const toRange = (patch: Record<string, unknown>, look: Look): boolean => {
    const e = ranged();
    if (!e || look) return false;
    const rp = runPatchOf(patch);
    if (!rp) return false;
    e.applyRange(rp);
    return true;
  };
  /** a live (mid-gesture) write */
  /** a whole-box write of per-run properties while the box being written is
   *  open for typing: the editor takes them off its live (uncommitted) runs
   *  too, as its own undo step, BEFORE the write lands (D1) */
  const clearOpen = (patch: Record<string, unknown>): void => {
    const e = editing();
    if (!e) return;
    if (!e.draft && !sel().some((m) => m.key === e.key && m.id === e.id)) return;
    const fields = runFieldsOf(patch);
    if (fields.length) e.clearFields(fields);
  };
  const liveWrite = (g: Gesture, patch: Record<string, unknown>, look?: TextBoxLook): void => {
    if (toRange(patch, look)) return;
    clearOpen(patch);
    if (draftOf()) setDraft(patch, look);
    else g.write((base) => session.replace(applyTo(base, sel(), patch, look)));
  };
  /** the end of a gesture: one step (none for a draft), the tool follows
   *  (not for a range: its style is not the box's), the caret goes back to
   *  the text */
  const endWrite = (g: Gesture | null, patch: Record<string, unknown> | null, look?: TextBoxLook): void => {
    g?.commit();
    if (patch && !(ranged() && !look && runPatchOf(patch))) mirrorTool(patch, look);
    // Not while a colour picker is still up: its hex field has the keyboard
    // (src/ui/color-picker.ts opens on it), and a second code typed there
    // would land in the box. Its close runs `end` again, and that refocuses.
    const pickerUp = typeof document.querySelector === "function" && document.querySelector(".cp") !== null;
    if (!pickerUp) editing()?.refocus();
  };
  /** one finished edit */
  const finishWrite = (patch: Record<string, unknown>, look?: TextBoxLook): void => {
    if (toRange(patch, look)) {
      editing()?.refocus();
      sync();
      return;
    }
    clearOpen(patch);
    if (draftOf()) setDraft(patch, look);
    else {
      const s = sel();
      session.commit((p) => applyTo(p, s, patch, look));
    }
    endWrite(null, patch, look);
  };

  /* ---------- controls ---------- */

  interface ColorTarget {
    read(): string;
    /** a finished pick (swatch, picker commit) */
    commit(hex: string): void;
    /** a picker drag frame */
    preview(hex: string): void;
    /** the picker closed: land a pending preview */
    end(): void;
    /** the row's name; may be a getter (the Brush's follows its preset) */
    readonly label: string;
    fallback: string;
    /** a "None" choice first in the row (a text box's fill / border) */
    none?: { read(): boolean; pick(): void };
    /** the picker is about to show / is gone (every close path) */
    open?(): void;
    closed?(): void;
    /** drop previews that were never committed, with no history step (a
     *  picker opened on None and cancelled) */
    revert?(): void;
    /** an open picker closes when this value changes (the Brush preset) */
    closeWhen?(): unknown;
  }

  function colorRow(t: ColorTarget): HTMLElement {
    const wrap = el("div", "pdfmk-swatches");
    wrap.setAttribute("role", "group");
    const swatches: { b: HTMLButtonElement; c: string }[] = [];
    const none = t.none;
    let noneBtn: HTMLButtonElement | null = null;
    if (none) {
      const b = el("button", "pdfmk-swatch pdfmk-swatch--none");
      b.type = "button";
      b.title = "None";
      b.setAttribute("aria-label", "None");
      on(b, "click", () => none.pick());
      wrap.appendChild(b);
      noneBtn = b;
    }
    for (const c of inkPresets(settingsStore.get().inkColors)) {
      const b = el("button", "pdfmk-swatch");
      b.type = "button";
      b.title = c;
      b.setAttribute("aria-label", c);
      b.style.background = c;
      on(b, "click", () => {
        t.commit(c);
        pushRecentColor(c);
      });
      swatches.push({ b, c });
      wrap.appendChild(b);
    }
    // The hex code, the eyedropper and every other colour sit behind one
    // button that shows the code itself (src/ui/color-button.ts).
    // Opened on "None", the picker shows the fallback colour. Escape is a
    // cancel, which the picker says itself (its closing commit carries the
    // fallback either way), so the row goes back to None: previews never
    // committed are dropped with no step; a colour a pick inside the picker
    // already landed is taken off again. Closed untouched it is no pick
    // either. Done on a colour shown last keeps it, the fallback included.
    let openedNone = false;
    let openHex = "";
    let previewed = false;
    let landed = false;
    let cancelled = false;
    // A preview lives in the project itself, and the window's close saves
    // the project without disposing this panel: while the picker is up, a
    // close first drops the preview back to the last finished pick (a row
    // opened on None with nothing landed goes back to None).
    let unregClose: (() => void) | null = null;
    const dropClose = (): void => {
      unregClose?.();
      unregClose = null;
    };
    const custom = mountColorButton({
      // read at every paint and open: a caller's label may follow its state
      get label() {
        return t.label;
      },
      read: () => (none?.read() ? null : t.read()),
      defaultValue: t.fallback,
      presets: () => inkPresets(settingsStore.get().inkColors),
      recent: true,
      onOpen: () => {
        openedNone = none?.read() === true;
        openHex = normalizeHexColor(t.fallback, "#000000");
        previewed = false;
        landed = false;
        cancelled = false;
        dropClose();
        unregClose = registerBeforeClose(() => {
          if (!landed) cancelled = true;
          custom.dropPreview();
        });
        t.open?.();
      },
      onPreview: (hex) => {
        previewed = true;
        t.preview(hex);
      },
      onCommit: (hex) => {
        // the picker takes its element away before its closing commit
        const closing = typeof document.querySelector === "function" && document.querySelector(".cp") === null;
        const c = normalizeHexColor(hex, openHex);
        if (none && openedNone && closing && (cancelled || (c === openHex && !(previewed || landed)))) {
          t.revert?.();
          t.end();
          if (!none.read() && (landed || previewed)) none.pick();
          return;
        }
        if (!closing) landed = true;
        t.preview(hex);
        t.end();
      },
      onCancel: () => {
        cancelled = true;
      },
      onClose: () => {
        dropClose();
        openedNone = false;
        t.end();
        t.closed?.();
      },
      registerOverlay: (close) => ctx.registerOverlay(close),
      op: "PDF editor",
    });
    // dispose closes an open picker, and its onClose drops the close task
    cleanup.push(() => custom.dispose());
    wrap.appendChild(custom.el);
    // The group and its button are named by a label that may follow state
    // (one compare per sync). The button repaints its name here too: two
    // presets of the same colour leave the value watch below silent.
    watch(
      () => t.label,
      (l) => {
        wrap.setAttribute("aria-label", l);
        custom.refresh();
      },
    );
    if (t.closeWhen) watch(t.closeWhen, () => custom.close());
    watch(
      () => (none?.read() ? "none" : normalizeHexColor(t.read(), t.fallback)),
      (cur) => {
        custom.refresh();
        noneBtn?.setAttribute("aria-pressed", String(cur === "none"));
        for (const s of swatches) s.b.setAttribute("aria-pressed", String(s.c === cur));
      },
    );
    return wrap;
  }

  interface SliderOpts {
    label: string;
    min: number;
    max: number;
    step: number;
    unit: string;
    read: () => number;
    /** live value; `done` once per finished gesture */
    write: (v: number) => void;
    done?: () => void;
    /** pointer-down on the range (the autosave hold, for marks) */
    hold?: () => void;
  }
  function slider(o: SliderOpts): HTMLElement {
    const wrap = el("div", "insp-slider");
    const range = el("input", "slider");
    range.type = "range";
    range.min = String(o.min);
    range.max = String(o.max);
    range.step = String(o.step);
    range.setAttribute("aria-label", o.label);
    const num = el("input", "input insp-num insp-num--twin");
    num.type = "number";
    num.min = String(o.min);
    num.max = String(o.max);
    num.step = String(o.step);
    num.setAttribute("aria-label", o.label);
    const unit = el("span", "pdfmk-insp-unit", o.unit);
    unit.setAttribute("aria-hidden", "true");
    wrap.append(range, num, unit);
    const fmt = (v: number): string => String(Math.round(v * 100) / 100);
    watch(o.read, (v) => {
      range.value = String(v);
      if (document.activeElement !== num) num.value = fmt(v);
    });
    const clamp = (v: number): number => Math.min(Math.max(v, o.min), o.max);
    on(range, "input", () => {
      const v = clamp(Number(range.value));
      num.value = fmt(v);
      o.write(v);
    });
    on(num, "input", () => {
      const raw = Number(num.value);
      if (num.value === "" || !Number.isFinite(raw)) return;
      const v = clamp(raw);
      range.value = String(v);
      o.write(v);
    });
    const done = (): void => {
      o.done?.();
      sync();
    };
    if (o.hold) on(range, "pointerdown", o.hold);
    on(range, "change", done);
    on(range, "pointerup", done);
    on(range, "focusout", done);
    on(num, "change", done);
    on(num, "focusout", done);
    return wrap;
  }

  /** A slider editing the selected marks: one history step per gesture. */
  function markSlider(label: string, min: number, max: number, step: number, unit: string, read: () => number, patch: (v: number) => Record<string, unknown>): HTMLElement {
    const g = gestures.gesture();
    let last: Record<string, unknown> | null = null;
    return slider({
      label,
      min,
      max,
      step,
      unit,
      read,
      write: (v) => {
        last = patch(v);
        liveWrite(g, last);
      },
      done: () => {
        endWrite(g, last);
        last = null;
      },
      hold: () => g.hold(),
    });
  }

  /** One finished edit of the selected marks: one history step. */
  const commitMarks = (patch: Record<string, unknown>): void => finishWrite(patch);

  function toggleBtn(label: string, html: string, read: () => boolean, onClick: () => void): HTMLButtonElement {
    const b = button(html, "btn btn--sm", onClick, label);
    watch(read, (v) => {
      b.classList.toggle("btn--on", v);
      b.setAttribute("aria-pressed", String(v));
    });
    return b;
  }

  /** The shared font picker (src/fonts): `read` is the style shown, `apply`
   *  gets a pick as a panel patch (`fontPatch`). */
  function fontPicker(read: () => { font: FontFamily; fontId?: FontId }, apply: (patch: ReturnType<typeof fontPatch>) => void): HTMLElement {
    const host = el("div", "pdfmk-font");
    const picker = mountFontPicker(host, {
      value: () => {
        const v = read();
        return isFontId(v.fontId) ? { legacy: v.font, fontId: v.fontId } : { legacy: v.font };
      },
      onPick: (v) => apply(fontPatch(v)),
    });
    cleanup.push(() => picker.dispose());
    watch(
      () => {
        const v = read();
        return `${v.font}|${v.fontId ?? ""}`;
      },
      () => picker.refresh(),
    );
    return host;
  }

  /* ---------- panels ---------- */

  function buildMarks(list: readonly PdfAnnot[]): void {
    const header = el("div", "insp-header");
    const name = el("div", "insp-header__name");
    watch(() => selectionLabel(marks()), (v) => (name.textContent = v));
    header.appendChild(name);
    root.appendChild(header);

    const first = <T,>(pick: (a: PdfAnnot) => T | undefined, fb: T): T => {
      for (const a of marks()) {
        const v = pick(a);
        if (v !== undefined) return v;
      }
      return fb;
    };

    const style = section("Style");
    let any = false;
    // Built first, placed after: a selected ink or shape mark shows its rows
    // in the order of the Brush and Shapes panels it was drawn with (Size,
    // Opacity, Color, Fill); every other mark keeps Color first, as the Text
    // tool does.
    let colorField: HTMLElement | null = null;
    let fillField: HTMLElement | null = null;
    let sizeField: HTMLElement | null = null;
    let opacityField: HTMLElement | null = null;
    if (list.some(hasColor)) {
      any = true;
      const g = gestures.gesture();
      let last: Record<string, unknown> | null = null;
      // The box and part a picker was opened on. Should that box close while
      // the picker is still up, its closing commit is dropped: the colour was
      // meant for the part, never for the whole mark.
      let heldPart: string | null = null;
      const partKey = (): string | null => {
        const e = ranged();
        return e ? `${e.key}|${e.id}` : null;
      };
      const partLost = (): boolean => heldPart !== null && partKey() !== heldPart;
      colorField = field(
        "Color",
        colorRow({
          label: "Mark color",
          fallback: "#000000",
          read: () => rangeStyle()?.c ?? first((a) => ("c" in a ? a.c : undefined), "#000000"),
          commit: (hex) => commitMarks({ c: normalizeHexColor(hex, "#000000") }),
          preview: (hex) => {
            if (partLost()) {
              last = null;
              return;
            }
            last = { c: normalizeHexColor(hex, "#000000") };
            liveWrite(g, last);
          },
          end: () => {
            endWrite(g, last);
            last = null;
          },
          open: () => {
            heldPart = partKey();
          },
          closed: () => {
            heldPart = null;
          },
        }),
      );
    }
    if (list.some(isShape)) {
      // a fill (rectangles and ellipses), dashes and rounded corners are the
      // shape's own look: setShapeLook adds and takes the optional fields off
      const fills = list.some((a) => fillable(a.t));
      if (fills) {
        any = true;
        const g = gestures.gesture();
        const fillOf = (): string | undefined => {
          const a = marks().find((m) => fillable(m.t)) as { f?: string } | undefined;
          return a?.f;
        };
        const land = (f: string | null): void => {
          const s = sel();
          session.commit((p) => shapeLookSelected(p, s, { f }));
        };
        fillField = field(
          "Fill",
          colorRow({
            label: "Fill color",
            fallback: "#ffffff",
            read: () => fillOf() ?? "#ffffff",
            commit: (hex) => {
              const c = normalizeHexColor(hex, "");
              if (c) land(c);
            },
            preview: (hex) => {
              const c = normalizeHexColor(hex, "");
              if (c) g.write((base) => session.replace(shapeLookSelected(base, sel(), { f: c })));
            },
            end: () => g.commit(),
            revert: () => g.cancel((b) => session.replace(b, { edit: false })),
            none: { read: () => fillOf() === undefined, pick: () => land(null) },
          }),
        );
      }
    }
    if (list.some(hasWidth)) {
      any = true;
      const g = gestures.gesture();
      let last: Record<string, unknown> | null = null;
      const size = mountSizeControl({
        unit: "pt",
        read: () => first(sizeOfMark, 1),
        write: (v) => {
          last = { strokeSize: v };
          liveWrite(g, last);
        },
        done: () => {
          endWrite(g, last);
          last = null;
          sync();
        },
        hold: () => g.hold(),
      });
      inkControl(size);
      sizeField = field("Size", size.el);
    }
    if (list.some(hasOpacity)) {
      any = true;
      opacityField = field(
        "Opacity",
        markSlider(
          "Opacity",
          // 1 %, as the Brush: a mark at 0 would draw nothing and read as lost
          1,
          100,
          1,
          "%",
          () => Math.round(first((a) => (hasOpacity(a) ? markOpacity(a) : undefined), 1) * 100),
          (v) => ({ o: clampBrushOpacity(v / 100) }),
        ),
      );
    }
    const order = sizeField ? [sizeField, opacityField, colorField, fillField] : [colorField, fillField, opacityField];
    for (const f of order) if (f) style.appendChild(f);
    if (list.some(isShape)) {
      any = true;
      const more = mountMore();
      cleanup.push(() => more.dispose());
      const shapes = (): PdfAnnot[] => marks().filter(isShape);
      const lookSwitch = (label: string, read: () => boolean, look: (on: boolean) => { d?: boolean; r?: number | null }): void => {
        const input = el("input", "switch");
        input.type = "checkbox";
        input.setAttribute("aria-label", label);
        on(input, "change", () => {
          // Space would flip a still-focused switch again
          input.blur();
          const s = sel();
          const patch = look(input.checked);
          session.commit((p) => shapeLookSelected(p, s, patch));
          sync();
        });
        watch(read, (v) => {
          input.checked = v;
        });
        more.body.appendChild(field(label, input));
      };
      lookSwitch(
        "Dashed line",
        () => shapes().some((a) => (a as { d?: true }).d === true),
        (v) => ({ d: v }),
      );
      // only a rectangle has corners to round
      if (list.some((a) => a.t === "rect")) {
        lookSwitch(
          "Rounded corners",
          () => shapes().some((a) => a.t === "rect" && typeof (a as { r?: number }).r === "number"),
          (v) => ({ r: v ? ROUND_FRACTION : null }),
        );
      }
      style.appendChild(more.el);
    }
    if (any) root.appendChild(style);

    if (list.some((a) => a.t === "text")) {
      const t = section("Text");
      const text = (): Extract<PdfAnnot, { t: "text" }> | undefined => marks().find((a): a is Extract<PdfAnnot, { t: "text" }> => a.t === "text");
      t.appendChild(
        field(
          "Font",
          fontPicker(
            () => rangeStyle() ?? text() ?? { font: "Segoe UI" },
            (patch) => commitMarks(patch),
          ),
        ),
      );
      t.appendChild(
        field(
          "Size",
          markSlider("Font size in points", FONT_MIN, 96, 0.5, "pt", () => rangeStyle()?.size ?? text()?.size ?? 12, (v) => ({ size: clampFont(v) })),
        ),
      );
      const styleRow = el("div", "insp-row");
      // a face the font does not have (Impact's bold and italic; a library
      // family's missing faces) exports plain: that toggle is off and disabled
      // (0.9.4 runs) with part of the text selected, the font, size, colour
      // and Bold / Italic show and write THAT part (`shown`); else the box's
      const shown = (): { font: FontFamily; fontId?: FontId; bold: boolean; italic: boolean } | undefined => rangeStyle() ?? text();
      const canBold = (): boolean => textFaces(shown()).bold;
      const canItalic = (): boolean => textFaces(shown()).italic;
      const bold = toggleBtn("Bold", "<b>B</b>", () => canBold() && (shown()?.bold ?? false), () => {
        if (canBold()) commitMarks({ bold: !(shown()?.bold ?? false) });
      });
      const italic = toggleBtn("Italic", "<i>I</i>", () => canItalic() && (shown()?.italic ?? false), () => {
        if (canItalic()) commitMarks({ italic: !(shown()?.italic ?? false) });
      });
      watch(canBold, (v) => {
        bold.disabled = !v;
      });
      watch(canItalic, (v) => {
        italic.disabled = !v;
      });
      styleRow.append(bold, italic);
      t.appendChild(styleRow);
      const alignRow = el("div", "insp-row");
      for (const [al, label] of [["left", "Left"], ["center", "Center"], ["right", "Right"]] as const) {
        alignRow.appendChild(toggleBtn(`Align ${label.toLowerCase()}`, label, () => (text()?.align ?? "left") === al, () => commitMarks({ align: al })));
      }
      t.appendChild(alignRow);
      const lookOf = (k: "bg" | "border"): string | null => text()?.[k] ?? null;
      for (const [k, label, aria] of [["bg", "Fill", "Text box fill"], ["border", "Border", "Text box border"]] as const) {
        const g = gestures.gesture();
        let last: TextBoxLook | undefined;
        t.appendChild(
          field(
            label,
            colorRow({
              label: aria,
              fallback: k === "bg" ? "#ffffff" : "#000000",
              read: () => lookOf(k) ?? (k === "bg" ? "#ffffff" : "#000000"),
              commit: (hex) => {
                const c = normalizeHexColor(hex, "");
                if (c) finishWrite({}, { [k]: c });
              },
              preview: (hex) => {
                const c = normalizeHexColor(hex, "");
                if (!c) return;
                last = { [k]: c };
                liveWrite(g, {}, last);
              },
              end: () => {
                endWrite(g, last ? {} : null, last);
                last = undefined;
              },
              revert: () => {
                g.cancel((b) => session.replace(b, { edit: false }));
                last = undefined;
              },
              none: {
                read: () => lookOf(k) === null,
                pick: () => finishWrite({}, { [k]: null }),
              },
            }),
          ),
        );
      }
      root.appendChild(t);
    }

    if (list.some((a) => a.t === "cutout")) {
      // Fill behind: the spot a cut-out left, on the page it was cut from. A
      // pasted or duplicated piece is a copy and has none: the row hides in
      // place (the panel is not rebuilt for a selection of the same kinds).
      const s = section("Cut-out");
      const g = gestures.gesture();
      const fillNow = (): ReturnType<typeof cutFillOf> => {
        const p = session.project;
        for (const a of marks()) {
          if (a.t !== "cutout") continue;
          const f = cutFillOf(p, a.id);
          if (f) return f;
        }
        return null;
      };
      const land = (c: string | null): void => {
        const ss = sel();
        session.commit((p) => setCutFillSelected(p, ss, c));
      };
      const row = field(
        "Fill behind",
        colorRow({
          label: "Fill behind",
          fallback: "#ffffff",
          read: () => fillNow()?.c ?? "#ffffff",
          commit: (hex) => {
            const c = normalizeHexColor(hex, "");
            if (c) land(c);
          },
          preview: (hex) => {
            const c = normalizeHexColor(hex, "");
            if (c) g.write((base) => session.replace(setCutFillSelected(base, sel(), c)));
          },
          end: () => g.commit(),
          revert: () => g.cancel((b) => session.replace(b, { edit: false })),
          none: { read: () => fillNow()?.c === undefined, pick: () => land(null) },
        }),
      );
      // `.field` is display: flex, which beats [hidden]
      watch(
        () => fillNow() !== null,
        (v) => {
          row.style.display = v ? "" : "none";
        },
      );
      s.appendChild(row);
      s.appendChild(el("div", "insp-note", CUT_NOTE));
      root.appendChild(s);
    }

    const actions = section("Mark");
    actions.appendChild(
      button("Delete", "btn btn--sm insp-block", () => {
        // the box being typed in closes writing nothing (a new one never lands)
        editing()?.discard();
        const s = sel();
        session.commit((p) => removeAnnots(p, s.map((r) => ({ pageId: r.key, id: r.id }))));
        ctx.selection.set([]);
      }),
    );
    root.appendChild(actions);
  }

  function buildPages(): void {
    const header = el("div", "insp-header");
    const name = el("div", "insp-header__name");
    watch(
      () => ctx.pageSelection.get().length,
      (n) => (name.textContent = n === 1 ? "1 page selected" : `${n} pages selected`),
    );
    header.appendChild(name);
    root.appendChild(header);
    const ids = (): string[] => {
      const pages = session.project.pdf?.pages ?? [];
      return ctx.pageSelection.get().map((i) => pages[i]?.id).filter((x): x is string => !!x);
    };
    const s = section("Pages");
    const rot = el("div", "insp-row");
    rot.appendChild(button(`${imgIcon("rotateLeft", 14)}Left`, "btn btn--sm", () => session.commit((p) => rotatePages(p, ids(), -90)), "Rotate left"));
    rot.appendChild(button(`${imgIcon("rotateRight", 14)}Right`, "btn btn--sm", () => session.commit((p) => rotatePages(p, ids(), 90)), "Rotate right"));
    s.appendChild(rot);
    s.appendChild(
      button("Delete pages", "btn btn--sm insp-block", () => {
        const before = session.project;
        session.commit((p) => deletePages(p, ids()));
        if (session.project === before) toast.refuse("A document keeps at least one page.");
        else ctx.pageSelection.set([]);
      }),
    );
    root.appendChild(s);
  }

  /** "Document": the Fill forms switch — one field, its label over the
   *  switch at the same left edge as every other field. Always shown with
   *  Select, so it is findable; disabled with a note when the PDF has no
   *  fillable fields. */
  function buildDocument(): void {
    const s = section("Document");
    const sw = el("input", "switch");
    sw.type = "checkbox";
    sw.id = "pdfed-fill-forms";
    sw.setAttribute("aria-label", FILL_FORMS_LABEL);
    on(sw, "change", () => setFillForms(ctx, sw.checked));
    // Space on a still-focused switch would flip it again
    on(sw, "click", (e) => {
      if ((e as MouseEvent).detail > 0) sw.blur();
    });
    const has = ctx.hasForms.get();
    const isOn = ctx.mode.get() === "forms";
    sw.checked = isOn;
    sw.disabled = !has;
    const chord = settingsStore.get().shortcuts?.pdfFillForms;
    const tip = has ? (chord ? `${FILL_FORMS_LABEL} (${chord})` : FILL_FORMS_LABEL) : NO_FIELDS_NOTE;
    sw.title = tip;
    const f = field(FILL_FORMS_LABEL, sw);
    f.title = tip;
    f.querySelector("label")?.setAttribute("for", sw.id);
    s.appendChild(f);
    if (!has) s.appendChild(el("div", "insp-note", NO_FIELDS_NOTE));
    if (isOn) {
      const clear = button(CLEAR_FORM_LABEL, "btn btn--sm insp-block", () => clearForm(ctx), "Clear every value typed into this PDF's fields");
      clear.id = "pdfed-clear-form";
      s.appendChild(clear);
      s.appendChild(el("div", "insp-note", FORMS_TIP));
    }
    root.appendChild(s);
  }

  function buildForms(): void {
    const header = el("div", "insp-header");
    header.appendChild(el("div", "insp-header__name", FILL_FORMS_LABEL));
    root.appendChild(header);
    buildDocument();
  }

  /** A row of Fill / Border for the Text tool's next box (tool state only). */
  function toolLookRow(k: "textBg" | "textBorder", label: string, aria: string, fallback: string): HTMLElement {
    const set = (v: string | null): void => ctx.tools.update((st) => (st[k] === v ? st : { ...st, [k]: v }));
    return field(
      label,
      colorRow({
        label: aria,
        fallback,
        read: () => ctx.tools.get()[k] ?? fallback,
        commit: (hex) => {
          const c = normalizeHexColor(hex, "");
          if (c) set(c);
        },
        preview: (hex) => {
          const c = normalizeHexColor(hex, "");
          if (c) set(c);
        },
        end: () => {},
        none: { read: () => ctx.tools.get()[k] === null, pick: () => set(null) },
      }),
    );
  }

  /** The Opacity of the next text box (tool state only). Shapes have theirs
   *  in the Shapes panel; a Brush preset in the Brush panel. */
  function toolOpacity(k: "text"): HTMLElement {
    return field(
      "Opacity",
      slider({
        label: "Opacity",
        min: 1,
        max: 100,
        step: 1,
        unit: "%",
        read: () => Math.round(ctx.tools.get().opacity[k] * 100),
        write: (v) => {
          const o = clampBrushOpacity(v / 100);
          ctx.tools.update((st) => (st.opacity[k] === o ? st : { ...st, opacity: { ...st.opacity, [k]: o } }));
        },
      }),
    );
  }

  /** A tool colour row (tool state only). `key` is read when a colour lands,
   *  so the Brush's row writes the preset in hand; a picker writes the preset
   *  it was opened on (`pinned`), even should the preset change under it. */
  function toolColorRow(label: () => string, key: () => keyof PdfToolState["colors"], closeWhen?: () => unknown): HTMLElement {
    let pinned: keyof PdfToolState["colors"] | null = null;
    const setColor = (hex: string): void => {
      const c = normalizeHexColor(hex, "");
      if (c === "") return;
      const k = pinned ?? key();
      ctx.tools.update((st) => (st.colors[k] === c ? st : { ...st, colors: { ...st.colors, [k]: c } }));
    };
    return colorRow({
      get label() {
        return label();
      },
      fallback: "#000000",
      read: () => ctx.tools.get().colors[key()],
      commit: setColor,
      preview: setColor,
      end: () => {},
      open: () => {
        pinned = key();
      },
      closed: () => {
        pinned = null;
      },
      ...(closeWhen ? { closeWhen } : {}),
    });
  }

  /** The Brush: its presets, Size, Opacity, Color, then More (Pressure and
   *  Smoothing). One panel for the three presets: a preset switch syncs it. */
  function buildBrush(s: HTMLElement): void {
    const tools = ctx.tools;
    const preset = (): InkKind => presetOf(tools.get());
    const color = field(
      "Color",
      toolColorRow(
        () => `${presetLabel(preset())} color`,
        preset,
        // an open picker would paint the old preset's colour: it closes
        preset,
      ),
    );
    const panel = inkControl(
      mountBrushPanel({
        unit: "pt",
        grain: false,
        pdf: true,
        slot: color,
        read: () => {
          const st = tools.get();
          return { preset: presetOf(st), colors: st.colors, sizes: st.sizes, opacity: st.opacity, pressure: st.pressure, smoothing: st.smoothing };
        },
        write: (p) => {
          tools.update((st) => {
            const k = presetOf(st);
            if ("preset" in p) return st.tool === p.preset && st.brush === p.preset ? st : { ...st, tool: p.preset, brush: p.preset };
            if ("size" in p) {
              const v = clampInkSize(p.size);
              return st.sizes[k] === v ? st : { ...st, sizes: { ...st.sizes, [k]: v } };
            }
            if ("opacity" in p) {
              const v = clampBrushOpacity(p.opacity);
              return st.opacity[k] === v ? st : { ...st, opacity: { ...st.opacity, [k]: v } };
            }
            if ("pressure" in p) {
              const v = pressureFor(k, p.pressure);
              return st.pressure[k] === v ? st : { ...st, pressure: { ...st.pressure, [k]: v } };
            }
            return st.smoothing === p.smoothing ? st : { ...st, smoothing: p.smoothing };
          });
        },
        chord: (k) => settingsStore.get().shortcuts[PRESET_ACTION[k]] || undefined,
      }),
    );
    s.appendChild(panel.el);
  }

  function buildEraser(s: HTMLElement): void {
    const tools = ctx.tools;
    const panel = inkControl(
      mountEraserPanel({
        unit: "pt",
        withMode: true,
        read: () => ({ size: tools.get().sizes.eraser, mode: tools.get().eraserMode }),
        write: (p) =>
          tools.update((st) => {
            if ("mode" in p) return st.eraserMode === p.mode ? st : { ...st, eraserMode: p.mode };
            const v = clampInkSize(p.size);
            return st.sizes.eraser === v ? st : { ...st, sizes: { ...st.sizes, eraser: v } };
          }),
        note: () => (tools.get().eraserMode === "pixel" ? PART_ERASE_NOTE : null),
      }),
    );
    s.appendChild(panel.el);
  }

  function buildShapes(s: HTMLElement): void {
    const tools = ctx.tools;
    // The shape choice lives here, beside its look, so the tool row keeps one
    // width whatever tool is active.
    const pick = el("select", "select select--sm");
    pick.setAttribute("aria-label", "Shape");
    for (const [v, label] of SHAPE_CHOICES) {
      const o = el("option", undefined, label);
      o.value = v;
      pick.appendChild(o);
    }
    watch(
      () => tools.get().shape,
      (v) => {
        pick.value = v;
      },
    );
    on(pick, "change", () => {
      const v = pick.value as ShapeKind;
      if (SHAPE_CHOICES.some(([k]) => k === v)) tools.update((st) => (st.shape === v ? st : { ...st, shape: v }));
    });
    s.appendChild(field("Shape", pick));

    // two rows in the panel's one slot; `contents` keeps the panel's own gap
    // between them
    const slot = el("div");
    slot.style.display = "contents";
    slot.appendChild(field("Color", toolColorRow(() => "Line color", () => "shape")));
    const setFill = (v: string | null): void => tools.update((st) => (st.shapeFill === v ? st : { ...st, shapeFill: v }));
    const fill = field(
      "Fill",
      colorRow({
        label: "Fill color",
        fallback: "#ffffff",
        read: () => tools.get().shapeFill ?? "#ffffff",
        commit: (hex) => {
          const c = normalizeHexColor(hex, "");
          if (c) setFill(c);
        },
        preview: (hex) => {
          const c = normalizeHexColor(hex, "");
          if (c) setFill(c);
        },
        end: () => {},
        none: { read: () => tools.get().shapeFill === null, pick: () => setFill(null) },
      }),
    );
    slot.appendChild(fill);
    // only a rectangle or an ellipse has an inside to fill; the fill chosen is
    // kept while a line or an arrow is picked. `.field` is a flex box, so the
    // row is hidden through its display, not `hidden`.
    watch(
      () => fillable(tools.get().shape),
      (v) => {
        fill.style.display = v ? "" : "none";
      },
    );
    const panel = inkControl(
      mountShapePanel({
        unit: "pt",
        slot,
        read: () => {
          const st = tools.get();
          return { kind: st.shape, size: st.sizes.shape, opacity: st.opacity.shape, dashed: st.shapeDashed, rounded: st.shapeRounded };
        },
        write: (p) =>
          tools.update((st) => {
            if ("size" in p) {
              const v = clampInkSize(p.size);
              return st.sizes.shape === v ? st : { ...st, sizes: { ...st.sizes, shape: v } };
            }
            if ("opacity" in p) {
              const v = clampBrushOpacity(p.opacity);
              return st.opacity.shape === v ? st : { ...st, opacity: { ...st.opacity, shape: v } };
            }
            if ("dashed" in p) return st.shapeDashed === p.dashed ? st : { ...st, shapeDashed: p.dashed };
            return st.shapeRounded === p.rounded ? st : { ...st, shapeRounded: p.rounded };
          }),
      }),
    );
    s.appendChild(panel.el);
  }

  /** Cut out's panel: the shape to cut with (the shared chooser, with its
   *  how-to), then what a piece can do and what an export carries. */
  function buildCutOut(): void {
    const s = section("Style");
    const slot = el("div");
    s.appendChild(slot);
    s.append(el("div", "insp-note", CUT_TIP), el("div", "insp-note", CUT_NOTE));
    root.appendChild(s);
    const mount = (m: ChooserModule): void => {
      const c = inkControl(
        m.mountCutShapeChooser({
          read: () => ctx.tools.get().cutShape,
          write: (k) => {
            ctx.tools.update((st) => (st.cutShape === k ? st : { ...st, cutShape: k }));
            // one shape for both editors, remembered across restarts
            void updateSettings({ cutShape: k }).catch((e: unknown) =>
              toast.error("Couldn't remember the tool settings.", { detail: describeError(e), op: "Settings", title: "Save" }),
            );
          },
        }),
      );
      s.insertBefore(c.el, slot);
      slot.remove();
    };
    if (chooser) {
      mount(chooser);
      return;
    }
    // the first time: the chooser arrives a moment later, into this build
    // only if it is still the one shown
    let live = true;
    cleanup.push(() => (live = false));
    void import("../../image/ink/cut-shape-panel").then(
      (m) => {
        chooser = m;
        if (live && !disposed) mount(m);
      },
      () => {
        // the notes still show; the next build tries again
      },
    );
  }

  function buildTool(tool: PdfToolId): void {
    const header = el("div", "insp-header");
    header.appendChild(el("div", "insp-header__name", isInkKind(tool) ? "Brush" : TOOL_LABEL[tool]));
    root.appendChild(header);
    const ck = toolColorKey(tool);
    const sk = toolSizeKey(tool);
    if (!ck && !sk && tool !== "cutout") {
      const s = section("Tip");
      const tip =
        tool === "select"
          ? "Click a mark to change it. Drag to move it, or drag on the page to select several."
          : tool === "whiteout"
            ? "Drag a box to cover part of the page. Put a text box on top to replace what was there."
            : "Use the tool row below the pages.";
      s.appendChild(el("div", "insp-note", tip));
      root.appendChild(s);
      if (tool === "select") buildDocument();
      return;
    }
    if (tool === "cutout") {
      buildCutOut();
      return;
    }
    const s = section("Style");
    if (isInkKind(tool)) buildBrush(s);
    else if (tool === "eraser") buildEraser(s);
    else if (tool === "shape") buildShapes(s);
    else {
      if (ck) {
        // a highlight's colour is the highlight's, whatever the tool is called
        const label = tool === "highlight" ? "Highlight color" : `${TOOL_LABEL[tool]} color`;
        s.appendChild(field("Color", toolColorRow(() => label, () => ck)));
      }
      if (tool === "highlight") s.appendChild(el("div", "insp-note", HIGHLIGHT_NOTE));
      if (sk === "text") {
        s.appendChild(
          field(
            "Font",
            fontPicker(
              () => ctx.tools.get(),
              (patch) =>
                ctx.tools.update((st) =>
                  st.font === patch.font && st.fontId === (patch.fontId ?? undefined) ? st : withFontPick({ ...st, font: patch.font }, patch),
                ),
            ),
          ),
        );
        s.appendChild(
          field(
            "Size",
            slider({
              label: "Font size in points",
              min: FONT_MIN,
              max: 96,
              step: 0.5,
              unit: "pt",
              read: () => ctx.tools.get().sizes.text,
              write: (v) => {
                const f = clampFont(v);
                ctx.tools.update((st) => (st.sizes.text === f ? st : { ...st, sizes: { ...st.sizes, text: f } }));
              },
            }),
          ),
        );
        s.appendChild(toolLookRow("textBg", "Fill", "Text box fill", "#ffffff"));
        s.appendChild(toolLookRow("textBorder", "Border", "Text box border", "#000000"));
        s.appendChild(toolOpacity("text"));
      }
    }
    root.appendChild(s);
  }

  /* ---------- build / sync ---------- */

  // What the user touched last (see nextFocus): the tool, the marks, the pages.
  let focus: InspectorFocus = ctx.selection.get().length ? "marks" : ctx.pageSelection.get().length ? "pages" : "tool";
  let lastTool = ctx.tools.get().tool;
  let lastSel = ctx.selection.get();
  let lastPages = ctx.pageSelection.get();

  function structureKey(): string {
    const docKey = `${ctx.hasForms.get()}`;
    if (ctx.mode.get() === "forms") return `forms:${docKey}`;
    const list = marks();
    const pages = ctx.pageSelection.get().length > 0;
    const markKey = (): string =>
      `marks:${[...new Set(list.map((a) => a.t))].sort().join(",")}`;
    // a box open for typing: its own panel, whatever was touched last
    if (editing() && list.length) return markKey();
    // the last thing touched wins; when it is gone, whatever is still there
    if (focus === "marks" && list.length) return markKey();
    if (focus === "pages" && pages) return "pages";
    // the three Brush presets share one panel: a preset switch only syncs it
    const toolKey = (): string => {
      const tool = ctx.tools.get().tool;
      return isInkKind(tool) ? "tool:brush" : `tool:${tool}${tool === "select" ? `:${docKey}` : ""}`;
    };
    if (focus === "tool") return toolKey();
    if (list.length) return markKey();
    if (pages) return "pages";
    return toolKey();
  }

  function teardown(): void {
    gestures.flush();
    for (const fn of cleanup) fn();
    cleanup = [];
    syncs = [];
    while (root.firstChild) root.removeChild(root.firstChild);
  }

  function sync(): void {
    if (disposed || gestures.pending > 0) return;
    const key = structureKey();
    if (key !== builtKey) {
      teardown();
      builtKey = key;
      if (key.startsWith("forms:")) buildForms();
      else if (key === "pages") buildPages();
      else if (key.startsWith("marks:")) buildMarks(marks());
      else buildTool(ctx.tools.get().tool);
      return;
    }
    for (const fn of syncs) fn();
  }

  const unsubs = [
    session.store.subscribe(sync),
    ctx.selection.subscribe((s) => {
      if (!sameRefs(s, lastSel)) focus = nextFocus(focus, { marks: s.length });
      lastSel = s;
      sync();
    }),
    ctx.pageSelection.subscribe((s) => {
      // a re-map after a page op keeps the same pages: not a new touch
      if (!sameList(s, lastPages)) focus = nextFocus(focus, { pages: s.length });
      lastPages = s;
      sync();
    }),
    ctx.tools.subscribe((s) => {
      if (s.tool !== lastTool) focus = nextFocus(focus, { tool: true });
      lastTool = s.tool;
      sync();
    }),
    ctx.mode.subscribe(sync),
    ctx.hasForms.subscribe(sync),
    ctx.textEdit.subscribe(sync),
    // a font's faces arriving (or a library change) can enable Bold / Italic
    onFontsChanged(sync),
  ];
  sync();

  return {
    dispose() {
      if (disposed) return;
      teardown();
      disposed = true;
      for (const u of unsubs) u();
      root.remove();
      host.classList.remove("inspector");
    },
  };
};

