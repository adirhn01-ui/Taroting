// E2E blocks for 0.9.6: ink-panel. DEV-only: imported lazily by
// autotest-v096.ts.
//
// One block, `ink-preset-samples`: the shared Brush panel (image/ink/ink-panel)
// built on Home inside a plain host box, so it checks the panel itself, the
// same DOM both editors show. It reads REAL pixels back from the three sample
// canvases the real painters drew (pen colour, pencil grain, the marker at
// 40 % over its paper), checks that a colour change repaints only that
// preset's sample, that each row is painted on top at its centre and a click
// there picks it, and that "More" (and a Rounded corners row of the Shapes
// panel while the shape is a line) is really not rendered until it should be.
// Nothing is saved; no project is made. The panels are disposed and the box
// removed in `finally`, and the block ends on Home.

import { navigate } from "../core/nav";
import type { InkKind, PressureMode, ShapeKind, SmoothingLevel } from "../core/types";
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

function describeEl(el: Element | null): string {
  if (!el) return "nothing";
  if (el.id) return `#${el.id}`;
  const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/).join(".")}` : "";
  return `${el.tagName.toLowerCase()}${cls}`;
}

function pixels(c: HTMLCanvasElement): Uint8ClampedArray {
  const g = c.getContext("2d");
  if (!g || c.width === 0 || c.height === 0) return new Uint8ClampedArray(0);
  return g.getImageData(0, 0, c.width, c.height).data;
}

function hash(d: Uint8ClampedArray): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < d.length; i++) h = Math.imul(h ^ d[i]!, 0x01000193);
  return h >>> 0;
}

const rgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
const luma = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** The paper brush-sample.ts lays under a non-light ink. */
const PAPER = rgb("#f4f4f4");

export async function runBlocks(ctx: Wave1Ctx): Promise<void> {
  const { test, assert } = ctx;

  await test("ink-preset-samples", async () => {
    const t0 = performance.now();
    if (!$(".home")) {
      navigate({ view: "home" });
      await until(() => $(".home"), 5_000, () => `Home (${onScreen()})`);
    }
    // The inspector's field and slider classes the panel reuses (both editors
    // load this sheet; on Home it may not be in yet).
    await import("../editor/inspector/inspector.css");
    const { mountBrushPanel, mountShapePanel } = await import("../image/ink/ink-panel");

    const box = document.createElement("div");
    box.style.position = "fixed";
    box.style.left = "40px";
    box.style.top = "40px";
    box.style.width = "264px";
    box.style.padding = "12px";
    box.style.background = "var(--bg-panel)";
    box.style.zIndex = "var(--z-modal)";
    const st = {
      preset: "pen" as InkKind,
      colors: { pen: "#d01010", pencil: "#1060d0", marker: "#10a020" } as Record<InkKind, string>,
      sizes: { pen: 8, pencil: 6, marker: 18 } as Record<InkKind, number>,
      opacity: { pen: 1, pencil: 1, marker: 0.4 } as Record<InkKind, number>,
      pressure: { pen: "size", pencil: "both", marker: "off" } as Record<InkKind, PressureMode>,
      smoothing: "medium" as SmoothingLevel,
    };
    const shape = { kind: "line" as ShapeKind, size: 4, opacity: 1, dashed: false, rounded: false };
    const brush = mountBrushPanel({
      unit: "px",
      grain: true,
      pdf: false,
      read: () => st,
      write: (p) => {
        const k = st.preset;
        if ("preset" in p) st.preset = p.preset;
        else if ("size" in p) st.sizes = { ...st.sizes, [k]: p.size };
        else if ("opacity" in p) st.opacity = { ...st.opacity, [k]: p.opacity };
        else if ("pressure" in p) st.pressure = { ...st.pressure, [k]: p.pressure };
        else st.smoothing = p.smoothing;
      },
      chord: (k) => ({ pen: "P", pencil: "B", marker: "H" })[k],
    });
    const shapes = mountShapePanel({
      unit: "px",
      read: () => shape,
      write: (p) => Object.assign(shape, p),
    });
    try {
      box.append(brush.el, shapes.el);
      document.body.appendChild(box);
      await frames(2);

      const rows = [...brush.el.querySelectorAll<HTMLElement>(".ink-preset")];
      assert(rows.length === 3, `three preset rows (found ${rows.length})`);
      for (const r of rows) {
        assert(rendered(r), `the ${r.dataset.preset} row is rendered`);
        const hit = hitAtCentre(r);
        assert(hit?.closest(".ink-preset") === r, `the ${r.dataset.preset} row's centre paints ${describeEl(hit)}`);
      }
      const canvas = (k: InkKind): HTMLCanvasElement => brush.el.querySelector<HTMLCanvasElement>(`[data-preset="${k}"] canvas`)!;
      const dpr = window.devicePixelRatio || 1;
      for (const k of ["pen", "pencil", "marker"] as const) {
        const c = canvas(k);
        assert(c.width === Math.round(96 * dpr) && c.height === Math.round(24 * dpr), `the ${k} sample is ${c.width}x${c.height} at dpr ${dpr}`);
        const r = c.getBoundingClientRect();
        assert(Math.abs(r.width - 96) <= 1 && Math.abs(r.height - 24) <= 1, `the ${k} sample lays out ${r.width}x${r.height} CSS px`);
      }

      // Pen: solid pixels of its own colour.
      const pen = pixels(canvas("pen"));
      const [pr, pg, pb] = rgb(st.colors.pen);
      let penSolid = 0;
      for (let i = 0; i < pen.length; i += 4) {
        if (Math.abs(pen[i]! - pr) <= 24 && Math.abs(pen[i + 1]! - pg) <= 24 && Math.abs(pen[i + 2]! - pb) <= 24) penSolid++;
      }
      assert(penSolid >= 20, `the Pen sample has ${penSolid} pixels of its colour ${st.colors.pen}`);

      // Pencil: blue ink, lighter than the colour and still blue. (A pixel
      // count cannot tell grain from a flat tint: brush-sample.test.ts pins
      // the grain cut itself.)
      const pencil = pixels(canvas("pencil"));
      let pencilInk = 0;
      for (let i = 0; i < pencil.length; i += 4) if (pencil[i + 2]! - pencil[i]! > 40) pencilInk++;
      assert(pencilInk >= 20, `the Pencil sample has ${pencilInk} blue pixels`);

      // Marker: the paper shows through at 40 %. Read the centre line at the
      // sample's 7th point (x = 6 + 84·6/23, y = 12 − 6·sin(2π·6/23)).
      const marker = pixels(canvas("marker"));
      const mx = Math.round((6 + (84 * 6) / 23) * dpr);
      const my = Math.round((12 - 6 * Math.sin((2 * Math.PI * 6) / 23)) * dpr);
      const mi = (my * canvas("marker").width + mx) * 4;
      const got: [number, number, number] = [marker[mi]!, marker[mi + 1]!, marker[mi + 2]!];
      const mc = rgb(st.colors.marker);
      const want = [0, 1, 2].map((j) => 0.4 * mc[j]! + 0.6 * PAPER[j]!) as [number, number, number];
      const lGot = luma(...got);
      const lWant = luma(...want);
      assert(Math.abs(lGot - lWant) / lWant <= 0.08, `the Marker's centre line reads rgb(${got.join(",")}), luminance ${lGot.toFixed(1)} vs ${lWant.toFixed(1)} expected at 40 %`);
      assert(got[1]! > got[0]! + 20 && Math.abs(got[0]! - PAPER[0]!) > 20, `the Marker's centre line is green over the paper (rgb(${got.join(",")}))`);

      // A pen colour change repaints only the Pen sample.
      const before = (["pen", "pencil", "marker"] as const).map((k) => hash(pixels(canvas(k))));
      st.colors = { ...st.colors, pen: "#ff8800" };
      brush.sync();
      const after = (["pen", "pencil", "marker"] as const).map((k) => hash(pixels(canvas(k))));
      assert(before[0] !== after[0], "the Pen sample repainted after its colour changed");
      assert(before[1] === after[1] && before[2] === after[2], `only the Pen sample repainted (pencil ${before[1]}→${after[1]}, marker ${before[2]}→${after[2]})`);

      // More: really not rendered until clicked.
      const moreBtn = brush.el.querySelector<HTMLElement>(".ink-more")!;
      const body = brush.el.querySelector<HTMLElement>(".ink-more__body")!;
      const pressure = body.querySelector<HTMLElement>('select[aria-label="Pressure"]')!;
      assert(!rendered(body) && !rendered(pressure), "the More body is not rendered on build");
      const moreHit = hitAtCentre(moreBtn);
      assert(moreHit?.closest(".ink-more") === moreBtn, `More's centre paints ${describeEl(moreHit)}`);
      (moreHit as HTMLElement).click();
      await frames(1);
      assert(rendered(pressure), "Pressure is rendered after More is clicked");

      // A click at the Pencil row's centre picks it.
      const pencilRow = rows[1]!;
      const pHit = hitAtCentre(pencilRow) as HTMLElement | null;
      pHit?.click();
      await frames(1);
      assert(st.preset === "pencil" && pencilRow.getAttribute("aria-checked") === "true", `the Pencil row is picked (preset ${st.preset}, aria-checked ${pencilRow.getAttribute("aria-checked")})`);
      const sizeBox = brush.el.querySelector<HTMLInputElement>('input.insp-num[aria-label="Size in pixels"]')!;
      assert(sizeBox.value === "6", `Size shows the Pencil's 6 (shows ${sizeBox.value})`);

      // Shapes: Rounded corners only for a rectangle, really hidden otherwise.
      shapes.el.querySelector<HTMLElement>(".ink-more")!.click();
      await frames(1);
      const switches = [...shapes.el.querySelectorAll<HTMLInputElement>("input.switch")];
      const dashed = switches.find((s) => s.getAttribute("aria-label") === "Dashed line")!;
      const rounded = switches.find((s) => s.getAttribute("aria-label") === "Rounded corners")!;
      assert(rendered(dashed) && !rendered(rounded), `for a line: Dashed line shown (${rendered(dashed)}), Rounded corners hidden (${!rendered(rounded)})`);
      shape.kind = "rect";
      shapes.sync();
      await frames(1);
      assert(rendered(rounded), "for a rectangle: Rounded corners shown");

      return `3 samples painted (pen ${penSolid} solid px, pencil ${pencilInk} blue px, marker luminance ${lGot.toFixed(1)}/${lWant.toFixed(1)}); colour change repainted only the Pen; rows and More hit at their centres; More and Rounded corners hidden until due — ${Math.round(performance.now() - t0)} ms`;
    } finally {
      brush.dispose();
      shapes.dispose();
      box.remove();
      if (!$(".home")) {
        navigate({ view: "home" });
        await until(() => $(".home"), 5_000, () => `Home (${onScreen()})`).catch((e) => {
          console.error("ink-panel autotest: cleanup did not reach Home", e);
        });
      }
    }
  });
}
