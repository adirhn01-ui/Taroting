// The PNG behind the viewer's Copy row, with a stand-in reader, decoder and
// canvas (vitest runs in node: no createImageBitmap, no OffscreenCanvas).

import { describe, expect, it, vi } from "vitest";

vi.mock("../core/ipc", () => ({ mediaUrl: (p: string) => `asset://localhost/${encodeURIComponent(p)}` }));

const { copySize, picturePng } = await import("./copy-picture");
import type { PictureDeps } from "./copy-picture";
import { RENDER_MAX_AREA, RENDER_MAX_SIDE } from "../core/types";

function stand(w: number, h: number, opts: { noContext?: boolean } = {}) {
  const log: string[] = [];
  const file = new Blob(["file bytes"]);
  const png = new Blob(["png bytes"], { type: "image/png" });
  const pic = { width: w, height: h, close: vi.fn() };
  const deps: PictureDeps = {
    read: vi.fn(async (url: string) => {
      log.push(`read ${url}`);
      return file;
    }),
    decode: vi.fn(async (b: Blob) => {
      log.push(`decode ${b === file ? "the file" : "something else"}`);
      return pic;
    }),
    canvas: vi.fn((cw: number, ch: number) => {
      log.push(`canvas ${cw}x${ch}`);
      return {
        getContext: () =>
          opts.noContext
            ? null
            : {
                drawImage: (src: never, x: number, y: number, dw: number, dh: number) =>
                  void log.push(`draw ${src === (pic as never) ? "the picture" : "?"} at ${x},${y} ${dw}x${dh}`),
              },
        convertToBlob: async (o: { type: string }) => {
          log.push(`encode ${o.type}`);
          return png;
        },
      };
    }),
  };
  return { deps, log, png, pic };
}

describe("picturePng", () => {
  it("reads the file through the asset protocol and draws it at its own size", async () => {
    const s = stand(641, 361);
    const out = await picturePng("C:\\pics\\a b.png", s.deps);
    expect(out).toBe(s.png);
    expect(s.log).toEqual([
      `read asset://localhost/${encodeURIComponent("C:\\pics\\a b.png")}`,
      "decode the file",
      "canvas 641x361",
      "draw the picture at 0,0 641x361",
      "encode image/png",
    ]);
    expect(s.pic.close).toHaveBeenCalledTimes(1);
  });

  it("lets go of the decoded picture when drawing fails", async () => {
    const s = stand(97, 61, { noContext: true });
    await expect(picturePng("C:\\a.png", s.deps)).rejects.toThrow();
    expect(s.pic.close).toHaveBeenCalledTimes(1);
  });

  it("refuses a picture with no size", async () => {
    const s = stand(0, 61);
    await expect(picturePng("C:\\a.png", s.deps)).rejects.toThrow("no size");
  });
});

describe("copySize", () => {
  it("keeps a picture inside the canvas limits at its own size", () => {
    expect(copySize(6000, 4000)).toEqual({ w: 6000, h: 4000 });
  });
  it("brings one past them inside, at the same shape", () => {
    const r = copySize(40000, 20000);
    expect(r.w).toBeLessThanOrEqual(RENDER_MAX_SIDE);
    expect(r.w * r.h).toBeLessThanOrEqual(RENDER_MAX_AREA);
    expect(Math.abs(r.w / r.h - 2)).toBeLessThan(0.01);
  });
});
