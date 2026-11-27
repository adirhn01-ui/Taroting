// A PDF text box follows Settings' "Check spelling" (0.9.6): its in-place
// editor is typed content, so the WebView's checker underlines it when the
// setting is on and leaves it alone when it is off. The fake element starts
// with spellcheck = true, so the "off" case is the one a missing call fails,
// and the "on" case fails while the old hard-coded false stands.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../../../core/types";
import { FakeEvent, makeKit, project, type FakeElement, type Kit } from "./testkit.test-util";

vi.mock("../../../ui/toast", () => ({
  toast: { error: () => {}, refuse: () => {}, info: () => {} },
}));
vi.mock("../../../core/session", async (orig) => {
  const real = await orig<typeof import("../../../core/session")>();
  return {
    ...real,
    updateSettings: vi.fn(async (patch: object) => {
      real.settingsStore.set({ ...real.settingsStore.get(), ...patch });
    }),
  };
});

const { settingsStore } = await import("../../../core/session");
const { toolsPart } = await import("../tools");

let kit: Kit;
let part: { dispose(): void } | null = null;

async function mount(): Promise<void> {
  kit = makeKit(project());
  part = toolsPart(kit.ctx, kit.hosts);
  await kit.flush();
  kit.ctx.tools.update((s) => ({ ...s, tool: "text" }));
  await kit.flush();
}
const editorDiv = (): FakeElement | null => (kit.view.overlay("P1") as unknown as FakeElement).querySelector(".pdfmk-text-edit");

/** Opens a new box with the Text tool, reads its spellcheck, then closes it. */
function openAndRead(): boolean {
  kit.pointer("pointerdown", 100, 100);
  const ed = editorDiv();
  expect(ed).not.toBeNull();
  const v = (ed as unknown as { spellcheck: boolean }).spellcheck;
  ed!.dispatchEvent(new FakeEvent("keydown", { key: "Escape" }));
  expect(editorDiv()).toBeNull();
  return v;
}

beforeEach(() => {
  settingsStore.set({ ...DEFAULT_SETTINGS, pdfSignatures: [] });
});
afterEach(() => {
  part?.dispose();
  part = null;
  settingsStore.set({ ...DEFAULT_SETTINGS });
});

describe("Check spelling in a PDF text box", () => {
  it("is on at the defaults", async () => {
    await mount();
    expect(openAndRead()).toBe(true);
  });

  it("is off when the setting is off, and on again once it is back on", async () => {
    await mount();
    settingsStore.set({ ...settingsStore.get(), spellCheck: false });
    expect(openAndRead()).toBe(false);
    settingsStore.set({ ...settingsStore.get(), spellCheck: true });
    expect(openAndRead()).toBe(true);
  });
});
