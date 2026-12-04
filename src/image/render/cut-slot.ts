// The one door to the Cut out drawing code (cut-draw.ts), which is a lazy
// chunk of its own: a project with no cut and an editor where Cut out is never
// picked never load it. This file is tiny and static in the image chunk; it
// runs nothing at rest.
//
// The stage's compositor never starts the load (it has no way to repaint when
// it lands): the shell loads it before mounting a project that holds cuts, the
// export before its first layer, and the Cut out tool before its first press,
// so `cutDrawer()` is there whenever something needs it. Until then a cut
// layer draws on the stage the plain way.

export type CutDraw = typeof import("./cut-draw");

let drawer: CutDraw | null = null;
let loading: Promise<CutDraw> | null = null;

/** The loaded drawing code, or null when it has not loaded (yet). */
export function cutDrawer(): CutDraw | null {
  return drawer;
}

/** Put a drawer in the slot (null empties it). `loadCutDraw` fills it this
 *  way; tests install a stand-in through it. A drawer put here while a load
 *  is in flight stays: the load then resolves to it. Emptying the slot while
 *  a load is in flight does not stop that load from filling it, so a caller
 *  that awaited `loadCutDraw()` always finds a drawer in the slot. */
export function setCutDrawer(d: CutDraw | null): void {
  drawer = d;
}

/** Load the drawing code once and keep it. A failed load is forgotten, so
 *  the next call tries again (and settles with a drawer someone put in the
 *  slot meanwhile, if there is one). */
export function loadCutDraw(): Promise<CutDraw> {
  if (drawer !== null) return Promise.resolve(drawer);
  if (loading === null) {
    const p: Promise<CutDraw> = import("./cut-draw").then(
      (m) => {
        if (loading === p) loading = null;
        if (drawer === null) setCutDrawer(m);
        return drawer ?? m;
      },
      (err: unknown) => {
        if (loading === p) loading = null;
        if (drawer !== null) return drawer;
        throw err;
      },
    );
    loading = p;
  }
  return loading;
}
