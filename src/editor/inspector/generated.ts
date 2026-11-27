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
import { measureTextWhenReady, styleAvailability, withFont } from "../media/generators";
import type { InspectorCtx } from "./inspector";

/** The newest font-awaiting commit per media id: an older one that finishes
 *  its font load later must not overwrite a newer edit. Module-level because a
 *  commit rebuilds the section, so the newer edit usually comes from another
 *  build of it. An entry lives only while its font loads (at most the
 *  runtime's load bound). */
const pendingCommit = new Map<string, number>();
let commitSeq = 0;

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
    opts.onCleanup(buildText(s, gen, mediaId, commitMedia, opts.closed, opts.holdRebuild));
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
    commit();
  };
  let release: (() => void) | null = null;
  const color: ColorButton = mountColorButton({
    label: "Text color",
    read: () => colorNow,
    defaultValue: "#ffffff", // the Add text dialog's default
    presets: () => inkPresets(settingsStore.get().inkColors),
    recent: true,
    onOpen: () => {
      release = holdRebuild?.(color) ?? null;
    },
    // the button's face shows the preview
    onPreview: () => {},
    // the picker's closing re-commit of the same colour must not land an
    // empty step (commitMedia always makes a new project)
    onCommit: (hex) => {
      if (hex !== colorNow) onColor(hex);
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
  // is off and disabled (the six keep exactly the old rule).
  const syncImpact = (): void => {
    const can = styleAvailability(font.legacy, font.fontId);
    if (!can.bold) boldSwitch.checked = false;
    if (!can.italic) italicSwitch.checked = false;
    boldSwitch.disabled = !can.bold;
    italicSwitch.disabled = !can.italic;
  };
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

  textarea.addEventListener("change", commit);
  sizeInput.addEventListener("change", commit);
  boldSwitch.addEventListener("change", commit);
  italicSwitch.addEventListener("change", commit);
  const picker = mountFontPicker(fontHost, {
    value: () => font,
    onPick: (v) => {
      font = v;
      syncImpact();
      commit();
    },
  });

  s.appendChild(field("Text", textarea));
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
