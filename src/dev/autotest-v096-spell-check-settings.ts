// E2E blocks for 0.9.6: the "Check spelling" switch in Settings. DEV-only:
// imported lazily by autotest-v096.ts.
//
// One block: Settings shows the "Check spelling" switch in its own Typing
// card, painted and on top at its centre; a click there flips the setting the
// text boxes read (core/spell-check.ts), and the re-rendered switch shows it.
//
// settings.json is never written: the block swaps ipc.saveSettings for a spy
// for its whole run (every write it causes is recorded, none reaches the
// disk), waits for the write queue to drain, and only then puts the real one
// back. The in-memory settings are restored in `finally`, and the block ends
// on Home.

import { ipc } from "../core/ipc";
import { navigate } from "../core/nav";
import { settingsStore, settingsWritesSettled } from "../core/session";
import type { Settings } from "../core/types";
import type { Wave1Ctx } from "./autotest-wave1";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const pageRaf = window.requestAnimationFrame.bind(window);
const frames = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => pageRaf(() => r()));
};

/** Poll every 20 ms; `what` is evaluated only on timeout. */
async function until<T>(get: () => T | null | undefined | false, ms: number, what: () => string): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = get();
    if (v) return v;
    if (performance.now() - start > ms) throw new Error(`timed out after ${ms} ms waiting for ${what()}`);
    await sleep(20);
  }
}

const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document): E | null => root.querySelector<E>(sel);

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

function onScreen(): string {
  return $(".pdfed") ? "PDF editor" : $(".imged") ? "image editor" : $(".editor") ? "video editor" : $("#vw") ? "viewer" : $(".settings") ? "settings" : $(".home") ? "home" : "?";
}

/** Rendered: attached, laid out, with a non-empty box. */
function rendered(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement) || !el.isConnected || el.offsetParent === null) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** The element painted at an element's centre. */
function hitAtCentre(el: HTMLElement): Element | null {
  const r = el.getBoundingClientRect();
  return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
}

const switchEl = (): HTMLInputElement | null => $<HTMLInputElement>("#settings-spellcheck");

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  await test("spell-check-settings-switch", async () => {
    const t0 = performance.now();
    const before = settingsStore.get();
    const realSave = ipc.saveSettings;
    const saved: Settings[] = [];
    ipc.saveSettings = async (s: Settings): Promise<void> => {
      saved.push(s);
    };
    try {
      // Start from the default (on), whatever an earlier block left.
      settingsStore.set({ ...settingsStore.get(), spellCheck: true });
      navigate({ view: "settings" });
      const sw = await until(() => (rendered(switchEl()) ? switchEl() : null), 5_000, () => `a rendered #settings-spellcheck (on screen: ${onScreen()})`);
      assert(sw.type === "checkbox" && sw.checked, `the switch should be a checked checkbox at the default (type ${sw.type}, checked ${sw.checked})`);

      // Its own card, headed Typing, with the switch's name and hint.
      const card = sw.closest("section");
      const head = card?.querySelector(".settings__section-head")?.textContent?.trim() ?? "";
      assert(head === "Typing", `the switch's card is headed "${head}", expected "Typing"`);
      const label = sw.closest(".settings__row")?.querySelector(".settings__row-label");
      assert(rendered(label ?? null) && label!.textContent?.trim() === "Check spelling", `the switch's label reads "${label?.textContent?.trim() ?? "nothing"}"`);

      // On top at its centre: a click there reaches the switch itself.
      sw.scrollIntoView({ block: "center" });
      await frames(2);
      const hit = hitAtCentre(sw);
      assert(hit === sw, `the switch's centre paints ${describeEl(hit)}`);

      // Off: the click goes to what is painted there.
      (hit as HTMLElement).click();
      await until(() => settingsStore.get().spellCheck === false || null, 2_000, () => `the setting to turn off (store: ${String(settingsStore.get().spellCheck)})`);
      const offSw = await until(
        () => {
          const s = switchEl();
          return rendered(s) && s !== sw && !s.checked ? s : null;
        },
        2_000,
        () => `the re-rendered switch shown off (checked: ${String(switchEl()?.checked)})`,
      );

      // On again, through the fresh node's own centre.
      offSw.scrollIntoView({ block: "center" });
      await frames(2);
      const hit2 = hitAtCentre(offSw);
      assert(hit2 === offSw, `the re-rendered switch's centre paints ${describeEl(hit2)}`);
      (hit2 as HTMLElement).click();
      await until(() => settingsStore.get().spellCheck === true || null, 2_000, () => `the setting to turn back on (store: ${String(settingsStore.get().spellCheck)})`);
      await until(() => (rendered(switchEl()) && switchEl()!.checked ? true : null), 2_000, () => "the re-rendered switch shown on");

      await settingsWritesSettled();
      const values = saved.map((s) => s.spellCheck);
      assert(values.length >= 2 && values[0] === false && values[values.length - 1] === true, `the writes the switch asked for carried spellCheck ${JSON.stringify(values)}`);
      return `switch painted in the Typing card, hit at its centre; off then on through two clicks; ${saved.length} settings writes intercepted, none written — ${Math.round(performance.now() - t0)} ms`;
    } finally {
      // Drain the write queue onto the spy before the real save comes back,
      // so no write this block caused can land on disk afterwards.
      await settingsWritesSettled().catch(() => {});
      ipc.saveSettings = realSave;
      settingsStore.set(before);
      navigate({ view: "home" });
      await until(() => $(".home") && !$(".settings"), 5_000, () => `Home (${onScreen()})`).catch((e) => {
        console.error("spell-check settings autotest: cleanup did not reach Home", e);
      });
    }
  });
}
