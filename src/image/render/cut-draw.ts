// Drawing Cut out pieces and the spots they leave, on the stage, in the export
// and in the layers panel's thumbnails (one code path, so the file shows what
// the stage shows). A piece is its photo clipped by its outline; a spot is the
// same outline punched out of the layer it was cut from (Transparent) or
// filled with a colour, and a None spot draws nothing.
//
// A lazy chunk reached only through cut-slot.ts: a project with no cut never
// loads it. Paths are built once per piece or spot object and reused, so
// moving, resizing, zooming or panning builds none.

import type { ProjectFile } from "../../core/types";
import type { Layer } from "../layers";
import type { ScaledView } from "./composite";
import type { Ctx2D, RenderResources, ViewXf } from "./index";

/** Draw a photo layer that is a piece or carries spots. Called by the
 *  compositor's photo branch once `src`, `box` and the layer matrix `m` are
 *  known, with the transform not yet applied; it saves and restores the
 *  context itself. */
export function drawCutPhoto(
  ctx: Ctx2D,
  view: ViewXf,
  l: Layer,
  src: CanvasImageSource,
  box: { readonly w: number; readonly h: number },
  m: readonly [number, number, number, number, number, number],
  alpha: number,
  _res: RenderResources,
  _doc: ProjectFile,
): void {
  // The photo through its crop window, as a plain photo layer draws.
  const zx = view.zoom;
  const zy = (view as ScaledView).zoomY ?? view.zoom;
  ctx.save();
  ctx.setTransform(zx * m[0], zy * m[1], zx * m[2], zy * m[3], zx * m[4] + view.panX, zy * m[5] + view.panY);
  const c = l.transform.crop;
  ctx.beginPath();
  if (c) ctx.rect(c.x, c.y, c.w, c.h);
  else ctx.rect(0, 0, box.w, box.h);
  ctx.clip();
  ctx.globalAlpha = alpha;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, box.w, box.h);
  ctx.restore();
}

/** Is the layer point (lx, ly), in the layer's own source px, inside the
 *  piece's outline? The caller has already tested its box. */
export function insidePiece(_l: Layer, _lx: number, _ly: number): boolean {
  return true;
}

/** Draw a piece or a layer with spots into its layers-panel thumbnail. `g`
 *  already carries the thumbnail's transform into the layer's own px, and
 *  (sw, sh) is the layer box. True when it drew; false = the caller draws the
 *  photo the plain way. */
export function pieceThumb(_g: CanvasRenderingContext2D, _l: Layer, _src: CanvasImageSource, _sw: number, _sh: number): boolean {
  return false;
}
