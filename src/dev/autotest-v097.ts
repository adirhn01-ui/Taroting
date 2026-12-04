// The 0.9.7 E2E sets, one file per piece of work, each exporting runBlocks,
// run in the order the work is built (the tools last: they drive everything
// before them). DEV-only: imported lazily by autotest.ts, never part of a
// release bundle.

import type { Wave1Ctx } from "./autotest-wave1";

type BlockSet = { runBlocks(ctx: Wave1Ctx): Promise<void> };

const SETS: readonly (() => Promise<BlockSet>)[] = [
  () => import("./autotest-v097-outline-core"),
  () => import("./autotest-v097-pdf-load"),
  () => import("./autotest-v097-image-layers"),
  () => import("./autotest-v097-cut-gesture"),
  () => import("./autotest-v097-pdf-draw"),
  () => import("./autotest-v097-pdf-export"),
  () => import("./autotest-v097-image-draw"),
  () => import("./autotest-v097-image-select"),
  () => import("./autotest-v097-image-panels"),
  () => import("./autotest-v097-pdf-tool"),
  () => import("./autotest-v097-image-tool"),
  // Elements
  () => import("./autotest-v097-elements-core"),
  () => import("./autotest-v097-elements-sanitize"),
  () => import("./autotest-v097-elements-shelf"),
  () => import("./autotest-v097-elements-pdf"),
  () => import("./autotest-v097-elements-image"),
  () => import("./autotest-v097-elements-guards"),
];

export async function runV097Blocks(ctx: Wave1Ctx): Promise<void> {
  for (const load of SETS) await (await load()).runBlocks(ctx);
}
