// Copy (the picture itself): the shown file as a PNG, for the clipboard.
// Imported only when the row is picked, so the viewer carries none of it
// until then.
//
// The pixels come the way the image editor gets them (src/image/render/
// photos.ts, fetchPhoto + decodeStill; not imported from there: that chunk is
// the image editor's own): the file is read through the asset protocol, which
// the CSP allows and which leaves the canvas untainted, and decoded with
// `imageOrientation: "from-image"`, so the copy is turned the way the viewer
// shows it. A GIF decodes to its first frame: an animated picture copies a
// still. Full resolution, unless the picture is past the engine's canvas
// limits; then the largest size inside them at the same shape.

import { mediaUrl } from "../core/ipc";
import { RENDER_MAX_AREA, RENDER_MAX_SIDE } from "../core/types";

/** What one decoded picture offers: its size, drawn once, then closed. */
export interface DecodedPicture {
  readonly width: number;
  readonly height: number;
  close(): void;
}

export interface PngCanvas {
  getContext(kind: "2d"): { drawImage(src: never, x: number, y: number, w: number, h: number): void } | null;
  convertToBlob(opts: { type: string }): Promise<Blob>;
}

export interface PictureDeps {
  read(url: string): Promise<Blob>;
  decode(blob: Blob): Promise<DecodedPicture>;
  canvas(w: number, h: number): PngCanvas;
}

const engine: PictureDeps = {
  async read(url) {
    const res = await fetch(url);
    // The asset handler answers a missing or refused file with an EMPTY 403 or
    // 404, which fetch resolves: `ok` is the only signal.
    if (!res.ok) throw new Error(`the file could not be read (${res.status})`);
    const blob = await res.blob();
    if (blob.size === 0) throw new Error("the file is empty");
    return blob;
  },
  decode: (blob) => createImageBitmap(blob, { imageOrientation: "from-image" }),
  canvas: (w, h) => new OffscreenCanvas(w, h) as unknown as PngCanvas,
};

/** The size the copy is drawn at: the picture's own, or the largest inside
 *  the canvas limits at its shape. */
export function copySize(w: number, h: number): { w: number; h: number } {
  const s = Math.min(1, RENDER_MAX_SIDE / w, RENDER_MAX_SIDE / h, Math.sqrt(RENDER_MAX_AREA / (w * h)));
  if (s >= 1) return { w, h };
  return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
}

/** The picture at `path` as a PNG blob, the way the viewer shows it. */
export async function picturePng(path: string, deps: PictureDeps = engine): Promise<Blob> {
  const pic = await deps.decode(await deps.read(mediaUrl(path)));
  try {
    if (!(pic.width > 0 && pic.height > 0)) throw new Error("the picture has no size");
    const { w, h } = copySize(pic.width, pic.height);
    const c = deps.canvas(w, h);
    const g = c.getContext("2d");
    if (g === null) throw new Error("no canvas to draw the picture on");
    g.drawImage(pic as never, 0, 0, w, h);
    return await c.convertToBlob({ type: "image/png" });
  } finally {
    pic.close();
  }
}
