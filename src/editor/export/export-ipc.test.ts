import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportSpec, TextRasterRef } from "./export-ipc";

// What the export's commands put on the wire. `inTauri` is read when the
// module loads, so the desktop marker goes on `window` before the import.

const h = vi.hoisted(() => {
  const calls: unknown[][] = [];
  (globalThis as unknown as { window: Record<string, unknown> }).window = { __TAURI_INTERNALS__: {} };
  return { calls };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => {
    h.calls.push(args);
    return Promise.resolve(args[0] === "export_text_raster" ? "00112233aabbccdd" : 7);
  },
}));

const { startExport, putTextRaster, discardTextRasters } = await import("./export-ipc");

afterAll(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});
beforeEach(() => {
  h.calls.length = 0;
});

const spec = { media: [], timeline: { fps: { num: 30, den: 1 }, width: 640, height: 360, tracks: [] }, outPath: "E:\\Out\\a.mp4" } as unknown as ExportSpec;
const refs: TextRasterRef[] = [{ mediaId: "t1", key: "0123456789abcdef" }];

describe("startExport", () => {
  it("sends exactly { spec } when there is no styled text", async () => {
    await startExport(spec);
    await startExport(spec, []);
    expect(h.calls).toHaveLength(2);
    for (const c of h.calls) {
      expect(c[0]).toBe("start_export");
      expect(c[1]).toEqual({ spec });
      expect(Object.keys(c[1] as object)).toEqual(["spec"]);
      expect(c).toHaveLength(2);
    }
  });

  it("adds the styled texts' pictures beside the spec, not inside it", async () => {
    await startExport(spec, refs);
    expect(h.calls).toEqual([["start_export", { spec, textRasters: refs }]]);
    expect("textRasters" in spec).toBe(false);
  });
});

describe("putTextRaster", () => {
  it("sends the bytes as the raw body and the size in its header", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    await expect(putTextRaster(4, 2, bytes)).resolves.toBe("00112233aabbccdd");
    expect(h.calls).toHaveLength(1);
    const [cmd, body, opts] = h.calls[0]!;
    expect(cmd).toBe("export_text_raster");
    expect(body).toBe(bytes);
    expect(opts).toEqual({ headers: { "x-taroting-raster": "4x2" } });
  });
});

describe("discardTextRasters", () => {
  it("asks nothing for no keys, and names the keys otherwise", async () => {
    await discardTextRasters([]);
    expect(h.calls).toEqual([]);
    await discardTextRasters(["0123456789abcdef"]);
    expect(h.calls).toEqual([["export_text_raster_discard", { keys: ["0123456789abcdef"] }]]);
  });
});
