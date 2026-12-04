// Inspector section for generated (solid / text) media. Edits the shared
// MediaRef.generator via updateMedia — so changes apply to EVERY clip that
// uses the element — and for text re-measures the intrinsic width/height with
// the same offscreen-canvas helper the creation dialog uses, so both call sites
// compute identical boxes. That measurement is committed as-is: text is never
// clamped, shrunk to fit or refused for being large (see the note at the top of
// ../media/generators.ts).

import { updateMedia } from "../../core/project";
import { normalizeHexColor, settingsStore } from "../../core/session";
import type { Clip, FontFamily, FontId, Generator, MediaRef, ProjectFile } from "../../core/types";
import { mountFontPicker } from "../../fonts";
import { applySpellCheck } from "../../core/spell-check";
import { inkPresets, mountColorButton, type ColorButton } from "../../ui/color-button";
import { toast } from "../../ui/toast";
import { hasStrongRtl, type TextGen } from "../../core/gen-text-runs";
import type { PdfResolvedStyle, PdfRunPatch } from "../../core/pdf-runs";
import { measureTextWhenReady, styleAvailability, withFont } from "../media/generators";
import type { InspectorCtx } from "./inspector";
import {
  clearPartColors,
  excerptOf,
  heldFor,
  partNote,
  partSummary,
  RTL_RANGE_TITLE,
  sameTextGen,
  stylePart,
  styleWhole,
  textEdited,
  TOO_MANY_STYLES,
  WHOLE_TEXT,
  WHOLE_TEXT_TITLE,
  type HeldRange,
  type WholePatch,
} from "./text-parts";

/** The newest font-awaiting commit per media id: an older one that finishes
 *  its font load later must not overwrite a newer edit. Module-level because a
 *  commit rebuilds the section, so the newer edit usually comes from another
 *  build of it. An entry lives only while its font loads (at most the
 *  runtime's load bound). */
const pendingCommit = new Map<string, number>();
let commitSeq = 0;

/** The part of a video text the controls style, held while focus moves to a
 *  control (a commit rebuilds the section, and this outlives it). One for
 *  the whole editor: there is one text field on screen at a time. */
let held: HeldRange | null = null;
/** The media whose text field takes the keyboard back on its next build: a
 *  part styled with Ctrl+B / Ctrl+I rebuilds the section under the caret. */
let refocusFor: string | null = null;

/** Let go of the held part: the inspector calls this when it is built for
 *  another clip (or for none), so coming back to a text never brings back a
 *  part chosen before. Keyed on the clip, not the media: two clips can share
 *  one text. */
export function forgetHeldPart(): void {
  held = null;
  refocusFor = null;
}

const MIN_SIZE = 8;
const MAX_SIZE = 512;
const MIN_DIM = 16;
const MAX_DIM = 8192;

const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi);
const evenDim = (v: number): number => clamp(Math.round(v / 2) * 2, MIN_DIM, MAX_DIM);

/** A number field's value, or `fallback` when it holds none. An emptied field
 *  (or one left at "-") reads "", and Number("") is 0 — which used to commit
 *  the minimum size, an 8 px text or a 16 px solid, for a field the user had
 *  only cleared on the way to typing a new number. */
function numberOr(input: HTMLInputElement, fallback: number): number {
  if (input.value === "") return fallback;
  const v = Number(input.value);
  return Number.isFinite(v) ? v : fallback;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(label: string, control: HTMLElement): HTMLElement {
  const f = el("div", "field insp-field");
  f.appendChild(el("label", undefined, label));
  f.appendChild(control);
  return f;
}

/** `p` with the generator of `mediaId` (a solid or a text) in colour `hex`;
 *  `p` itself when nothing would change or `hex` is not a colour. The box is
 *  kept: a colour never changes a text's measurement. */
export function withGenColor(p: ProjectFile, mediaId: string, hex: string): ProjectFile {
  const c = normalizeHexColor(hex, "");
  if (c === "") return p;
  const g = p.media.find((m) => m.id === mediaId)?.generator;
  // compared as the button shows it: a hand-edited "#ABCDEF" is the same colour
  if (!g || (g.type !== "solid" && g.type !== "text") || normalizeHexColor(g.color, "") === c) return p;
  return updateMedia(p, mediaId, { generator: { ...g, color: c } });
}

type HoldRebuild = (picker: { close(): void; dropPreview(): void }) => () => void;

/** One live colour gesture of a solid: previews are no-history writes, each
 *  finished pick lands one step from the project the gesture began on. */
function colorGesture(ctx: Pick<InspectorCtx, "session" | "refresh">, mediaId: string) {
  let before: ProjectFile | null = null;
  let written: ProjectFile | null = null;
  const write = (hex: string): void => {
    const cur = ctx.session.project;
    // another writer since our last write: re-base, never push over it
    if (before === null || cur !== written) before = cur;
    // back on the colour this gesture began with: that very project, so a
    // drag that returns to its start (or a dropped preview) records no step
    const next = withGenColor(before, mediaId, hex) === before ? before : withGenColor(cur, mediaId, hex);
    if (next !== cur) {
      ctx.session.replace(next);
      ctx.refresh();
    }
    written = ctx.session.project;
  };
  const commit = (hex: string): void => {
    // write() re-bases on any other writer first, so what is now in the
    // session is this gesture's own result
    write(hex);
    const b = before;
    before = written = null;
    if (b && b !== ctx.session.project) ctx.session.commitFrom(b);
  };
  return { write, commit };
}

/** Build the generated-media editor for the selected clip, or null when the
 *  media has no generator (or is a drawing, which has nothing to edit here).
 *  Commits (history entry) + refreshes on every edit.
 *
 *  Only `session` and `refresh` are read, so that is all the ctx asks for: the
 *  image editor's inspector passes its own. `sharedNote: false` drops the
 *  "every clip using this element" note, which is untrue where every layer
 *  owns its media 1:1. */
export function buildGeneratedSection(
  ctx: Pick<InspectorCtx, "session" | "refresh">,
  target: { clip: Clip; media: MediaRef },
  opts: {
    sharedNote?: boolean;
    /** Registers a function the inspector runs when it replaces this section
     *  or is disposed: it disposes the font picker and the colour button. */
    onCleanup: (fn: () => void) => void;
    /** True once the editor itself has closed (the inspector's dispose). A
     *  commit still waiting for its font is then dropped; on a rebuild or a
     *  section replacement it still lands, since it names its media id and
     *  the session outlives the section. */
    closed: () => boolean;
    /** Holds the panel's rebuilds while this section's colour picker is
     *  open (it is anchored to a button in here, and every live colour
     *  changes the media the panel was built from). Gets the open button,
     *  so the panel can close it (a crop starting) or drop its preview (the
     *  window closing). Returns the release. */
    holdRebuild?: (picker: { close(): void; dropPreview(): void }) => () => void;
  },
): HTMLElement | null {
  const gen = target.media.generator;
  if (!gen || gen.type === "drawing") return null;
  const mediaId = target.media.id;

  const s = el("div", "insp-section");
  s.appendChild(el("div", "insp-section__title", gen.type === "solid" ? "Solid" : "Text"));

  const commitMedia = (patch: Partial<MediaRef>): void => {
    ctx.session.commit((p) => updateMedia(p, mediaId, patch));
    ctx.refresh();
  };

  if (gen.type === "solid") {
    opts.onCleanup(buildSolid(s, gen, target.media, commitMedia, ctx, opts.holdRebuild));
  } else {
    // the generator in the project NOW: a held part is styled on what is
    // stored, not on the build's copy
    const current = (): TextGen | null => {
      const g = ctx.session.project.media.find((m) => m.id === mediaId)?.generator;
      return g?.type === "text" ? g : null;
    };
    opts.onCleanup(buildText(s, gen, mediaId, commitMedia, opts.closed, opts.holdRebuild, current));
  }

  if (opts.sharedNote !== false) {
    s.appendChild(
      el(
        "div",
        "insp-note",
        "Edits apply to every clip using this element.",
      ),
    );
  }
  return s;
}

/* ---------------- SOLID ---------------- */

function buildSolid(
  s: HTMLElement,
  gen: Extract<Generator, { type: "solid" }>,
  media: MediaRef,
  commitMedia: (patch: Partial<MediaRef>) => void,
  ctx: Pick<InspectorCtx, "session" | "refresh">,
  holdRebuild: HoldRebuild | undefined,
): () => void {
  // Live: the stage recolours under the drag, one step per finished pick.
  const g = colorGesture(ctx, media.id);
  let release: (() => void) | null = null;
  /** The solid's colour in the project NOW (the build's `gen` is stale after
   *  a pick, until the rebuild one frame after the picker closes). */
  const colorNow = (): string => {
    const m = ctx.session.project.media.find((x) => x.id === media.id)?.generator;
    return m?.type === "solid" ? m.color : gen.color;
  };
  const color: ColorButton = mountColorButton({
    label: "Solid color",
    read: colorNow,
    defaultValue: "#000000",
    presets: () => inkPresets(settingsStore.get().inkColors),
    recent: true,
    onOpen: () => {
      release = holdRebuild?.(color) ?? null;
    },
    onPreview: (hex) => g.write(hex),
    onCommit: (hex) => g.commit(hex),
    onClose: () => {
      release?.();
      release = null;
    },
    op: "Inspector",
  });
  s.appendChild(field("Color", color.el));

  const wInput = el("input", "input insp-num");
  wInput.type = "number";
  wInput.min = String(MIN_DIM);
  wInput.max = String(MAX_DIM);
  wInput.step = "2";
  wInput.value = String(media.width ?? MIN_DIM);
  const hInput = el("input", "input insp-num");
  hInput.type = "number";
  hInput.min = String(MIN_DIM);
  hInput.max = String(MAX_DIM);
  hInput.step = "2";
  hInput.value = String(media.height ?? MIN_DIM);

  const applyDims = (): void => {
    const w = evenDim(numberOr(wInput, media.width ?? MIN_DIM));
    const h = evenDim(numberOr(hInput, media.height ?? MIN_DIM));
    wInput.value = String(w);
    hInput.value = String(h);
    commitMedia({ width: w, height: h });
  };
  wInput.addEventListener("change", applyDims);
  hInput.addEventListener("change", applyDims);

  const row = el("div", "insp-row");
  row.appendChild(field("Width", wInput));
  row.appendChild(field("Height", hInput));
  s.appendChild(row);
  // An open colour picker closes with the section (committing its pick).
  return () => color.dispose();
}

/* ---------------- TEXT ---------------- */

function buildText(
  s: HTMLElement,
  gen: Extract<Generator, { type: "text" }>,
  mediaKey: string,
  commitMedia: (patch: Partial<MediaRef>) => void,
  closed: () => boolean,
  holdRebuild: HoldRebuild | undefined,
  current: () => TextGen | null,
): () => void {
  // Commit the generator the user asked for, alongside its natural box. The
  // dims are always a true measurement of the generator stored beside them —
  // that identity is what keeps the preview and the export describing the same
  // frame — and no size is too big to commit.
  //
  // A non-legacy font that is not ready yet is loaded BEFORE measuring: canvas
  // would silently measure the fallback font and that wrong box would be
  // saved. The six (and a ready font) commit at once, as they always have.
  const commitGen = (g: Extract<Generator, { type: "text" }>): void => {
    const box = measureTextWhenReady(g);
    if (!(box instanceof Promise)) {
      // Anything still awaiting a font for this element is older: drop it.
      pendingCommit.delete(mediaKey);
      commitMedia({ generator: box.gen, width: box.width, height: box.height });
      return;
    }
    const seq = ++commitSeq;
    pendingCommit.set(mediaKey, seq);
    void box.then((b) => {
      // A newer edit of the same element went in meanwhile: it wins.
      if (pendingCommit.get(mediaKey) !== seq) return;
      pendingCommit.delete(mediaKey);
      // The editor closed meanwhile: its session may be gone, so the commit
      // lands nowhere. (A mere rebuild or replacement lets it land: what was
      // typed or picked while the font loaded is not thrown away.)
      if (closed()) return;
      commitMedia({ generator: b.gen, width: b.width, height: b.height });
    });
  };

  const textarea = el("textarea", "input gen-textarea");
  textarea.rows = 3;
  textarea.value = gen.text;
  applySpellCheck(textarea);

  // A held part (see `held`): the controls show and style it. A right-to-left
  // text cannot style a part yet (the image editor's rule): its controls are
  // disabled and say so.
  const cur = (): TextGen => current() ?? gen;
  const hasRuns = (g: TextGen): boolean => Array.isArray(g.runs) && g.runs.length > 0;
  const range = (): { s: number; e: number } | null => heldFor(held, mediaKey, textarea.value);
  /** The held part's style, or null (no part, or a right-to-left text). */
  const partStyle = (): PdfResolvedStyle | null => {
    const r = range();
    return r && !hasStrongRtl(textarea.value) ? partSummary(cur(), textarea.value, r) : null;
  };

  // Font: the shared picker, holding the fields a pick stores (a legacy font
  // has no fontId at all).
  let font: { legacy: FontFamily; fontId?: FontId } =
    gen.fontId === undefined ? { legacy: gen.fontFamily } : { legacy: gen.fontFamily, fontId: gen.fontId };
  const fontHost = el("div");

  const sizeInput = el("input", "input insp-num");
  sizeInput.type = "number";
  sizeInput.min = String(MIN_SIZE);
  sizeInput.max = String(MAX_SIZE);
  sizeInput.step = "1";
  sizeInput.value = String(gen.sizePx);
  // What the whole-text controls held when a part took them over, written
  // back when the part is let go (the plain commit reads every control).
  let baseSize = sizeInput.value;

  // The colour: no live preview into the project. A text re-measures on every
  // write, so it commits once per finished pick, through the same commit as
  // every other control of this section.
  // The colour the button shows (a project's colour is not checked on load):
  // a closing re-commit of it then lands nothing, and any other commit stores
  // that, as the native colour input used to.
  let colorNow = normalizeHexColor(gen.color, "#ffffff");
  /** The colour control's change: the whole text's commit. */
  const onColor = (hex: string): void => {
    colorNow = hex;
    styleBy(
      () => ({ color: hex }),
      () => ({ c: hex }),
    );
  };
  let release: (() => void) | null = null;
  /** The last colour this open of the picker gave a held part. */
  let partPick: string | null = null;
  /** The text as it stood when the picker opened, kept when a part is held
   *  or the text has styled parts: Escape puts exactly that back (a mixed
   *  part's colours, the parts' own colours a whole-text pick took away),
   *  where the picker's closing commit carries only ONE colour. Null: a plain
   *  text, whose Escape is the colour commit it always was. */
  let openedOn: TextGen | null = null;
  /** A pick was made during this open of the picker. */
  let pickedSinceOpen = false;
  const color: ColorButton = mountColorButton({
    label: "Text color",
    // a held part shows its own colour
    read: () => partStyle()?.c ?? colorNow,
    defaultValue: "#ffffff", // the Add text dialog's default
    presets: () => inkPresets(settingsStore.get().inkColors),
    recent: true,
    onOpen: () => {
      partPick = null;
      pickedSinceOpen = false;
      const g = cur();
      openedOn = range() || hasRuns(g) ? g : null;
      release = holdRebuild?.(color) ?? null;
    },
    // the button's face shows the preview
    onPreview: () => {},
    // the picker's closing re-commit of the same colour must not land an
    // empty step (commitMedia always makes a new project)
    onCommit: (hex, closing) => {
      if (closing === undefined) pickedSinceOpen = true;
      if (closing === "cancel" && openedOn) {
        const was = openedOn;
        openedOn = null;
        // Nothing picked, or the text itself changed meanwhile: nothing to
        // put back (the one colour Escape carries would paint over the mix).
        if (!pickedSinceOpen || textarea.value !== was.text || cur().text !== was.text) return;
        // a pick still waiting for its font must not land after this
        pendingCommit.delete(mediaKey);
        colorNow = normalizeHexColor(was.color, "#ffffff");
        // compared by value: a pick and a pick back is no step at all
        if (!sameTextGen(cur(), was)) commitGen(was);
        return;
      }
      if (range()) {
        // once per colour: the picker's closing re-commit of the same pick
        // (landed, still waiting for a font, or refused at the cap) adds
        // nothing and says nothing twice
        if (hex === partPick) return;
        // The button shows a mixed part's first colour, so a pick of exactly
        // that colour still colours the rest (on a part already all that
        // colour it lands nothing). Only the closing re-commit of the shown
        // colour, Done with no pick, must not.
        if (closing !== undefined && hex === partStyle()?.c) return;
        partPick = hex;
        styleBy(() => ({}), () => ({ c: hex }));
        return;
      }
      if (hex !== colorNow) {
        onColor(hex);
        return;
      }
      // A pick of the colour the whole text already has still makes the
      // whole text that colour: the parts' own colours go. The closing
      // re-commit of the same colour lands nothing.
      if (closing === undefined && hasRuns(cur())) {
        const g = cur();
        const next = clearPartColors(g, textarea.value);
        if (next !== g) commitGen(next);
      }
    },
    onClose: () => {
      release?.();
      release = null;
    },
    op: "Inspector",
  });

  const boldSwitch = el("input", "switch");
  boldSwitch.type = "checkbox";
  boldSwitch.checked = gen.bold;
  const italicSwitch = el("input", "switch");
  italicSwitch.type = "checkbox";
  italicSwitch.checked = gen.italic;

  // The Impact rule, generalized: a switch for a face the font does not have
  // is off and disabled (the six keep exactly the old rule). A held part
  // shows its own faces, checked only when all of it has one.
  const syncImpact = (): void => {
    const st = partStyle();
    if (st) {
      const can = styleAvailability(st.font, st.fontId);
      boldSwitch.checked = st.bold && can.bold;
      italicSwitch.checked = st.italic && can.italic;
      boldSwitch.disabled = !can.bold;
      italicSwitch.disabled = !can.italic;
      return;
    }
    const can = styleAvailability(font.legacy, font.fontId);
    if (!can.bold) boldSwitch.checked = false;
    if (!can.italic) italicSwitch.checked = false;
    // a part of a right-to-left text is held: nothing to style it with yet
    const off = range() !== null;
    boldSwitch.disabled = !can.bold || off;
    italicSwitch.disabled = !can.italic || off;
  };
  // the whole text's faces as the switches would show them with no part held
  const can0 = styleAvailability(font.legacy, font.fontId);
  let baseBold = gen.bold && can0.bold;
  let baseItalic = gen.italic && can0.italic;
  syncImpact();

  const readGen = (): Extract<Generator, { type: "text" }> =>
    withFont(
      {
        type: "text",
        text: textarea.value,
        fontFamily: font.legacy,
        sizePx: clamp(Math.round(numberOr(sizeInput, gen.sizePx)), MIN_SIZE, MAX_SIZE),
        color: colorNow,
        bold: boldSwitch.checked,
        italic: italicSwitch.checked,
      },
      font,
    );

  const commit = (): void => commitGen(readGen());

  /**
   * A control's change, through one table:
   * - a held part (not right-to-left): `part` styles it alone;
   * - no part, and the text has no styled parts: today's commit of every
   *   control (`readGen`), unchanged;
   * - no part, and the text has styled parts: `whole` on the base fields,
   *   and the changed field leaves every part (styleWhole).
   */
  const styleBy = (whole: () => WholePatch, part: (st: PdfResolvedStyle) => PdfRunPatch): void => {
    const g = cur();
    const value = textarea.value;
    const r = range();
    if (r) {
      if (hasStrongRtl(value)) return;
      const out = stylePart(g, value, r, part(partSummary(g, value, r)));
      if (out.refused) {
        toast.notice(TOO_MANY_STYLES);
        return;
      }
      if (out.gen !== g) commitGen(out.gen);
      return;
    }
    if (!hasRuns(g)) {
      commit();
      return;
    }
    const next = styleWhole(g, value, whole());
    if (next !== g) commitGen(next);
  };

  textarea.addEventListener("change", () => {
    const g = cur();
    if (!hasRuns(g)) {
      commit();
      return;
    }
    // the styled parts follow the edit
    const next = textEdited(g, textarea.value);
    if (next !== g) commitGen(next);
  });
  const sizeOf = (fallback: number): number => clamp(Math.round(numberOr(sizeInput, fallback)), MIN_SIZE, MAX_SIZE);
  sizeInput.addEventListener("change", () => {
    if (!range()) baseSize = sizeInput.value;
    styleBy(
      () => ({ sizePx: sizeOf(cur().sizePx) }),
      (st) => ({ size: sizeOf(st.size) }),
    );
  });
  boldSwitch.addEventListener("change", () => {
    if (!range()) baseBold = boldSwitch.checked;
    styleBy(
      () => ({ bold: boldSwitch.checked }),
      () => ({ bold: boldSwitch.checked }),
    );
  });
  italicSwitch.addEventListener("change", () => {
    if (!range()) baseItalic = italicSwitch.checked;
    styleBy(
      () => ({ italic: italicSwitch.checked }),
      () => ({ italic: italicSwitch.checked }),
    );
  });
  const picker = mountFontPicker(fontHost, {
    // a held part shows its own font
    value: () => {
      const st = partStyle();
      if (!st) return font;
      return st.fontId === undefined ? { legacy: st.font } : { legacy: st.font, fontId: st.fontId };
    },
    onPick: (v) => {
      if (range()) {
        // a part's font: the whole text's font stays as it is
        styleBy(
          () => ({}),
          () => (v.fontId === undefined ? { font: v.legacy } : { font: v.legacy, fontId: v.fontId }),
        );
        return;
      }
      font = v;
      syncImpact();
      styleBy(
        () => ({ font: v }),
        () => ({}),
      );
    },
  });

  // The note while a part is held, with the way back to the whole text.
  // Shown through style.display: `.insp-row` is display: flex, which a
  // `hidden` attribute does not beat.
  const partRow = el("div", "insp-row gen-part");
  partRow.style.display = "none";
  const partNoteEl = el("div", "insp-note gen-part__note");
  const wholeBtn = el("button", "btn btn--sm btn--ghost", WHOLE_TEXT);
  wholeBtn.type = "button";
  wholeBtn.title = WHOLE_TEXT_TITLE;
  partRow.appendChild(partNoteEl);
  partRow.appendChild(wholeBtn);

  /** Paint the note and every control for the held part (or the whole text). */
  const paintPart = (r: { s: number; e: number } | null, off: boolean): void => {
    partRow.style.display = r ? "" : "none";
    partNoteEl.textContent = r ? (off ? RTL_RANGE_TITLE : partNote(excerptOf(textarea.value, r.s, r.e))) : "";
    const why = off ? RTL_RANGE_TITLE : "";
    sizeInput.disabled = off;
    sizeInput.title = why;
    fontHost.title = why;
    boldSwitch.title = why;
    italicSwitch.title = why;
    // the picker's own button: a disabled one opens no list
    for (const c of Array.from(fontHost.children)) if (c.tagName === "BUTTON") (c as HTMLButtonElement).disabled = off;
    color.setDisabled(off, why);
    const st = partStyle();
    // the whole text's values go back BEFORE any later change reads them
    sizeInput.value = st ? String(st.size) : baseSize;
    if (!st) {
      boldSwitch.checked = baseBold;
      italicSwitch.checked = baseItalic;
    }
    syncImpact();
    picker.refresh();
    color.refresh();
  };
  /** The part the controls last showed: "" = none. */
  let shownKey = "";
  /** Repaint only when the held part changed (a keyup while typing, with no
   *  part, touches nothing). */
  const syncPart = (): void => {
    const r = range();
    const off = r !== null && hasStrongRtl(textarea.value);
    const key = r ? `${r.s},${r.e},${off ? 1 : 0}` : "";
    if (key === shownKey) return;
    shownKey = key;
    paintPart(r, off);
  };
  /** Take the field's selection as the held part (a collapsed caret in the
   *  focused field lets it go). */
  const capture = (): void => {
    const s0 = textarea.selectionStart;
    const e0 = textarea.selectionEnd;
    if (typeof s0 !== "number" || typeof e0 !== "number") return;
    if (e0 > s0) held = { mediaKey, text: textarea.value, s: s0, e: e0 };
    else if (document.activeElement === textarea) held = null;
    syncPart();
  };
  textarea.addEventListener("select", capture);
  textarea.addEventListener("keyup", capture);
  textarea.addEventListener("pointerup", capture);
  // typed text: the held offsets name the old value
  textarea.addEventListener("input", () => {
    held = null;
    syncPart();
  });
  wholeBtn.addEventListener("click", () => {
    // The same as clicking in the field without selecting: the caret
    // collapses (so a keyup back in the field cannot hold the part again)
    // and focus goes to the field before this button's row hides.
    const end = textarea.selectionEnd;
    if (typeof end === "number") textarea.setSelectionRange(end, end);
    if (document.activeElement === wholeBtn) textarea.focus({ preventScroll: true });
    held = null;
    syncPart();
  });
  // Ctrl+B / Ctrl+I style the held part; with none (or a right-to-left text,
  // or a font without that face) nothing happens, as before.
  textarea.addEventListener("keydown", (ev: KeyboardEvent) => {
    if (!ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey) return;
    const key = typeof ev.key === "string" ? ev.key.toLowerCase() : "";
    const face = ev.code === "KeyB" || key === "b" ? "bold" : ev.code === "KeyI" || key === "i" ? "italic" : null;
    if (!face) return;
    capture();
    const r = range();
    const value = textarea.value;
    if (!r || hasStrongRtl(value)) return;
    const g = cur();
    const st = partSummary(g, value, r);
    if (!styleAvailability(st.font, st.fontId)[face]) return;
    ev.preventDefault();
    const out = stylePart(g, value, r, face === "bold" ? { bold: !st.bold } : { italic: !st.italic });
    if (out.refused) {
      toast.notice(TOO_MANY_STYLES);
      return;
    }
    if (out.gen === g) return;
    refocusFor = mediaKey;
    commitGen(out.gen);
  });

  // A part held from the build before (a control was pressed): the field
  // shows it again and the controls describe it. A part of another text is
  // let go.
  if (held && held.mediaKey !== mediaKey) held = null;
  const kept = range();
  const takeKeys = refocusFor === mediaKey;
  refocusFor = null;
  if (kept) {
    textarea.setSelectionRange(kept.s, kept.e);
    syncPart();
    if (takeKeys) {
      // after the inspector has put the section on screen
      queueMicrotask(() => {
        if (!textarea.isConnected) return;
        textarea.focus({ preventScroll: true });
        textarea.setSelectionRange(kept.s, kept.e);
      });
    }
  }

  s.appendChild(field("Text", textarea));
  s.appendChild(partRow);
  s.appendChild(field("Font", fontHost));
  const row = el("div", "insp-row");
  row.appendChild(field("Size (px)", sizeInput));
  row.appendChild(field("Color", color.el));
  s.appendChild(row);
  const toggles = el("div", "insp-row");
  toggles.appendChild(field("Bold", boldSwitch));
  toggles.appendChild(field("Italic", italicSwitch));
  s.appendChild(toggles);

  // An open list held blockShortcuts: dispose releases it, and an open colour
  // picker closes (committing its pick). A commit still waiting for its font
  // is NOT dropped here (see commitGen's `closed`).
  return () => {
    picker.dispose();
    color.dispose();
  };
}
