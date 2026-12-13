// E2E blocks for 0.9.7: the viewer's menu rows. DEV-only: imported lazily by
// autotest-v097.ts.
//   viewer-menu-rows — a right-click on the stage over a picture, a video and
//     a PDF lists exactly that file's rows, read from the open menu's own
//     painted nodes.
//   viewer-menu-delete — Delete on a picture: the dialog is what the screen
//     shows at its primary button, confirming it shows the next picture (told
//     apart by its decoded size), the file is gone, and the arrows no longer
//     reach it.
//   viewer-menu-copy-png — the PNG Copy hands the clipboard: decoded, it is
//     the size the viewer shows (a turned JPEG, so a copy that ignored the
//     orientation is the wrong way round). The real clipboard is never
//     asserted (this window never has focus, so a write is refused) and
//     "Set as desktop background" is never picked.
// The pictures a block deletes are COPIES of two fixtures, written by the
// image save path into Documents\Taroting\Pasted images, which a test run
// keeps inside its own scratch root (%TEMP%\taroting-autotest); the backend
// removes a file there outright instead of sending it to the Recycle Bin. A
// copy outside that root stops the block before anything is deleted. Every
// block ends on Home with no menu or dialog left up.

import { ipc, mediaUrl } from "../core/ipc";
import { navigate } from "../core/nav";
import { closeMenu } from "../ui/menu";
import type { Wave1Ctx } from "./autotest-wave1";

/** What the viewer publishes on window while mounted (viewer.ts, DEV). */
interface ViewerDev {
  path(): string;
}
const viewerDev = (): ViewerDev | undefined => (window as unknown as { __tarotingViewerDev?: ViewerDev }).__tarotingViewerDev;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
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
const $ = <E extends Element = HTMLElement>(sel: string): E | null => document.querySelector<E>(sel);
const $$ = <E extends Element = HTMLElement>(sel: string): E[] => Array.from(document.querySelectorAll<E>(sel));
const ms = (t0: number): string => `${Math.round(performance.now() - t0)} ms`;
const baseName = (p: string): string => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);
/** Laid out AND painted: a box, no display:none ancestor, not visibility:hidden. */
function rendered(el: Element | null): el is HTMLElement {
  return el instanceof Element && el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
}
function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}
const onScreen = (): string => {
  const img = $<HTMLImageElement>("#vw-img");
  const d = viewerDev();
  return [
    $("#vw") ? "viewer" : $(".home") ? "home" : "?",
    d ? `showing ${baseName(d.path())}` : "no viewer hook",
    img ? `img ${img.naturalWidth}x${img.naturalHeight}${rendered(img) ? "" : " (not rendered)"}` : "no img",
    `dialog ${$(".modal-backdrop") ? "UP" : "none"}`,
  ].join(", ");
};

/** The painted rows of the open menu, in order. */
const menuRows = (): HTMLButtonElement[] => $$<HTMLButtonElement>(".ctx-menu .ctx-menu__item").filter((b) => rendered(b));
const menuLabels = (): string[] => menuRows().map((b) => b.querySelector(".ctx-menu__label")?.textContent?.trim() ?? b.textContent?.trim() ?? "");

const PICTURE_ROWS = ["Copy", "Copy file path", "Open as project", "Show in folder", "Set as desktop background", "Delete"];
const FILE_ROWS = ["Copy file path", "Open as project", "Show in folder", "Delete"];

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert, fixturesDir } = ctx;
  const fx = (name: string): string => `${fixturesDir}\\${name}`;

  /** Leave whatever a block left up and park on Home. Never throws. */
  const backHome = async (): Promise<void> => {
    try {
      closeMenu();
      for (const b of $$(".modal-backdrop")) {
        const out = b.querySelector<HTMLElement>('[data-act="cancel"]');
        if (out) out.click();
        else b.remove();
      }
      navigate({ view: "home" });
      await until(() => $(".home") && !$("#vw"), 5_000, () => `Home (${onScreen()})`);
    } catch {
      // the next block's own waits will say what is wrong
    }
  };

  /** Open `path` in the viewer and wait until it is the file shown. */
  const openViewer = async (path: string): Promise<HTMLElement> => {
    navigate({ view: "viewer", path });
    return until(
      () => {
        const s = $("#vw-stage");
        return rendered(s) && viewerDev()?.path() === path ? s : null;
      },
      5_000,
      () => `the viewer on ${baseName(path)} (${onScreen()})`,
    );
  };

  /** The shown picture, decoded at `w`x`h` and painted. */
  const pictureShown = (w: number, h: number): HTMLImageElement | null => {
    const img = $<HTMLImageElement>("#vw-img");
    return rendered(img) && img.complete && img.naturalWidth === w && img.naturalHeight === h ? img : null;
  };

  /** Right-click inside the stage, at a point the stage itself (or something
   *  in it) paints, and return the open menu's painted rows. */
  const rightClick = async (stage: HTMLElement, what: string): Promise<string[]> => {
    closeMenu();
    const r = stage.getBoundingClientRect();
    const x = Math.round(r.left + r.width * 0.4);
    const y = Math.round(r.top + r.height * 0.55);
    const target = document.elementFromPoint(x, y);
    if (target === null || !stage.contains(target)) throw new Error(`(${x}, ${y}) hits ${describeEl(target)}, outside the stage (${what})`);
    target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
    return until(() => (menuRows().length > 0 ? menuLabels() : null), 2_000, () => `a menu after the right-click on ${what}`);
  };

  /** A copy of the fixture `name` in the run's scratch root (the pasted
   *  pictures' folder), through the image save path. Refuses a path outside
   *  the scratch root: a block deletes these. */
  const scratchCopy = async (name: string): Promise<string> => {
    const res = await fetch(mediaUrl(fx(name)));
    assert(res.ok, `the fixture ${name} could not be read (${res.status}) — run npm run fixtures`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    // Sorts after every other pasted picture of the run, so the two copies
    // are neighbours in the folder.
    const { token, path } = await ipc.imageSaveBegin({ kind: "pasted", projectName: "zz viewer menu" }, "png", bytes.length);
    try {
      assert(/[\\/]taroting-autotest[\\/]/i.test(path), `the copy would land at ${path}, outside the run's scratch root — refusing`);
      await ipc.imageSaveChunk(token, bytes);
      const done = await ipc.imageSaveCommit(token);
      return done.path;
    } catch (e) {
      await ipc.imageSaveAbort(token).catch(() => {});
      throw e;
    }
  };
  /** Remove a scratch copy that is still there (outright: it is in the root). */
  const dropCopy = async (path: string): Promise<void> => {
    if (!/[\\/]taroting-autotest[\\/]/i.test(path)) return;
    if (await ipc.pathExists(path).catch(() => false)) await ipc.recycleFile(path).catch(() => {});
  };

  await test("viewer-menu-rows", async () => {
    const t0 = performance.now();
    let copy = "";
    try {
      copy = await scratchCopy("image_grid_641x361.png");
      const seen: string[] = [];
      for (const [path, want, what] of [
        [copy, PICTURE_ROWS, "a PNG picture"],
        [fx("counter_h264.mp4"), FILE_ROWS, "a video"],
        [`${fixturesDir}\\pdf\\plain_3p.pdf`, FILE_ROWS, "a PDF"],
      ] as const) {
        const stage = await openViewer(path);
        const rows = await rightClick(stage, what);
        assert(rows.join(" | ") === want.join(" | "), `${what}: the menu lists [${rows.join(" | ")}], expected [${want.join(" | ")}]`);
        // The rows are what the screen shows there, not nodes under something.
        for (const b of menuRows()) {
          const br = b.getBoundingClientRect();
          const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
          assert(hit === b || (hit !== null && b.contains(hit)), `${what}: the row "${b.textContent?.trim()}" paints ${describeEl(hit)} at its centre`);
        }
        closeMenu();
        seen.push(`${what} ${rows.length} rows`);
      }
      return `${seen.join("; ")} — ${ms(t0)}`;
    } finally {
      await backHome();
      if (copy) await dropCopy(copy);
    }
  });

  await test("viewer-menu-delete", async () => {
    const t0 = performance.now();
    let first = "";
    let second = "";
    try {
      // Two sizes, so the picture shown after the delete says which it is.
      first = await scratchCopy("image_grid_641x361.png");
      second = await scratchCopy("image_alpha_97x61.png");
      const around = await ipc.listSiblings(first, 16, false);
      assert(around.after[0] === second, `the copy after ${baseName(first)} in its folder is ${around.after[0] ? baseName(around.after[0]) : "nothing"}, not ${baseName(second)}`);

      const stage = await openViewer(first);
      await until(() => pictureShown(641, 361), 4_000, () => `${baseName(first)} at 641x361 (${onScreen()})`);
      await rightClick(stage, "the first copy");
      const del = menuRows().find((b) => b.textContent?.trim() === "Delete");
      assert(del !== undefined && !del.disabled, `no enabled Delete row: [${menuLabels().join(" | ")}]`);
      del!.click();

      // The dialog is the thing painted at its primary button's centre.
      const primary = await until(
        () => {
          const b = $<HTMLButtonElement>('.modal-backdrop [data-act="recycle"]');
          if (!rendered(b)) return null;
          const r = b.getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return hit === b || (hit !== null && b.contains(hit)) ? b : null;
        },
        2_000,
        () => `the Move to Recycle Bin dialog on top (${onScreen()})`,
      );
      const said = $(".modal-backdrop .modal__text")?.textContent ?? "";
      assert(said === `"${baseName(first)}" will be moved to the Recycle Bin.`, `the dialog says "${said}"`);
      assert(primary.textContent?.trim() === "Move to Recycle Bin", `the primary button reads "${primary.textContent?.trim()}"`);
      primary.click();

      await until(
        () => viewerDev()?.path() === second && pictureShown(97, 61),
        4_000,
        () => `${baseName(second)} at 97x61 after the delete (${onScreen()})`,
      );
      assert(!$(".modal-backdrop"), "the dialog is still up after the delete");
      assert(!(await ipc.pathExists(first)), `${baseName(first)} still exists after the delete`);

      // The folder as the viewer now lists it, and one step back: never the
      // deleted file.
      const now = await ipc.listSiblings(second, 16, false);
      assert(![...now.before, ...now.after].includes(first), `${baseName(first)} is still listed beside ${baseName(second)}`);
      const prev = $<HTMLButtonElement>("#vw-prev");
      let stepped = "no previous file";
      if (rendered(prev) && !prev.disabled) {
        prev.click();
        const to = await until(
          () => {
            const p = viewerDev()?.path();
            return p && p !== second ? p : null;
          },
          2_000,
          () => `a step back from ${baseName(second)} (${onScreen()})`,
        );
        assert(to !== first, `the left arrow reached the deleted ${baseName(first)}`);
        stepped = `← reached ${baseName(to)}`;
      }
      return `dialog on top, "${said}", confirmed → ${baseName(second)} at 97x61, the file is gone, ${stepped} — ${ms(t0)}`;
    } finally {
      await backHome();
      if (first) await dropCopy(first);
      if (second) await dropCopy(second);
    }
  });

  await test("viewer-menu-copy-png", async () => {
    const t0 = performance.now();
    try {
      // Coded 64x36, tagged to be turned: the viewer shows it 36x64.
      const path = fx("photo_o6.jpg");
      await openViewer(path);
      const img = await until(
        () => {
          const i = $<HTMLImageElement>("#vw-img");
          return rendered(i) && i.complete && i.naturalWidth > 0 ? i : null;
        },
        4_000,
        () => `photo_o6.jpg shown (${onScreen()})`,
      );
      const [w, h] = [img.naturalWidth, img.naturalHeight];
      assert(w === 36 && h === 64, `the viewer shows photo_o6.jpg at ${w}x${h}, not 36x64 — the fixture or the engine changed`);
      const { picturePng } = await import("../viewer/copy-picture");
      const png = await picturePng(path);
      assert(png.type === "image/png", `the copy is "${png.type}", not image/png`);
      const head = new Uint8Array(await png.slice(0, 8).arrayBuffer());
      assert([137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => head[i] === b), `the copy does not start with the PNG signature: ${Array.from(head).join(",")}`);
      // Decoded as it is, with nothing turned: the PNG itself must be upright.
      const back = await createImageBitmap(png, { imageOrientation: "none" });
      const got = `${back.width}x${back.height}`;
      back.close();
      assert(got === `${w}x${h}`, `the copied PNG decodes at ${got}, the viewer shows ${w}x${h}`);
      return `PNG ${png.size} B, decodes at ${got} = the shown picture — ${ms(t0)}`;
    } finally {
      await backHome();
    }
  });
}
