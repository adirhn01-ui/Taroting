// Video text follows Settings' "Check spelling" (0.9.6) in both places it is
// typed: the Add text dialog and the inspector's Text field. The fake element
// has no spellcheck of its own, so a box built without the call reads
// undefined and fails both the "on" and the "off" case.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addGeneratedMedia, createProject } from "../../core/project";
import { DEFAULT_SETTINGS, type Generator } from "../../core/types";
import { fakeDocument, fontsState, type FakeEl } from "./fonts-fake.test-util";

vi.mock("../../fonts", async () => (await import("./fonts-fake.test-util")).fakeFonts);
vi.mock("../../ui/toast", () => ({ toast: { info: () => {}, error: () => {}, notice: () => {} } }));

const { settingsStore } = await import("../../core/session");
const { openGeneratorDialog } = await import("./generators");
const { buildGeneratedSection } = await import("../inspector/generated");

type TextGen = Extract<Generator, { type: "text" }>;

function textareasIn(root: FakeEl): FakeEl[] {
  const out: FakeEl[] = [];
  const walk = (e: FakeEl): void => {
    if (e.tag === "textarea") out.push(e);
    for (const c of e.children) walk(c);
  };
  walk(root);
  return out;
}

/** The Add text dialog's text field. */
function dialogTextarea(): FakeEl {
  const { doc, backdrop } = fakeDocument();
  vi.stubGlobal("document", doc);
  openGeneratorDialog("text", { session: { project: createProject("t") } as never, onCreate: () => {} });
  // the fake's querySelector hands back one element per selector: the body
  const list = textareasIn(backdrop().querySelector(".gen-body"));
  expect(list).toHaveLength(1);
  return list[0]!;
}

/** The inspector's Text field for a text clip. */
function inspectorTextarea(): FakeEl {
  const { doc } = fakeDocument();
  vi.stubGlobal("document", doc);
  const g: TextGen = { type: "text", text: "Teh qiuck", fontFamily: "Arial", sizePx: 30, color: "#123456", bold: false, italic: false };
  const made = addGeneratedMedia(createProject("t"), g, 2, 2, "Text");
  const project = made.project;
  const session = { project, commit: () => {} };
  const s = buildGeneratedSection(
    { session: session as never, refresh: () => {} },
    { clip: {} as never, media: made.media },
    { onCleanup: () => {}, closed: () => false },
  ) as unknown as FakeEl;
  const list = textareasIn(s);
  expect(list).toHaveLength(1);
  return list[0]!;
}

const spell = (e: FakeEl): unknown => (e as unknown as { spellcheck?: boolean }).spellcheck;

const saved = settingsStore.get();
beforeEach(() => {
  fontsState.reset();
  settingsStore.set({ ...DEFAULT_SETTINGS });
});
afterEach(() => {
  settingsStore.set(saved);
  vi.unstubAllGlobals();
});

describe("Check spelling in video text", () => {
  it("the Add text dialog's field follows the setting", () => {
    expect(spell(dialogTextarea())).toBe(true);
    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: false });
    expect(spell(dialogTextarea())).toBe(false);
  });

  it("the inspector's Text field follows the setting", () => {
    expect(spell(inspectorTextarea())).toBe(true);
    settingsStore.set({ ...DEFAULT_SETTINGS, spellCheck: false });
    expect(spell(inspectorTextarea())).toBe(false);
  });
});
