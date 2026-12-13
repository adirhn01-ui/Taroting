// The 0.9.7 E2E sets, one file per piece of work, each exporting runBlocks,
// run in the order the work is built (the tools first: Elements drives them).
// DEV-only: imported lazily by autotest.ts, never part of a release bundle.

import type { Wave1Ctx } from "./autotest-wave1";

type BlockSet = { runBlocks(ctx: Wave1Ctx): Promise<void> };

const SETS: readonly (() => Promise<BlockSet>)[] = [
  () => import("./autotest-v097-pdf-tool"),
  () => import("./autotest-v097-image-tool"),
  // Elements
  () => import("./autotest-v097-elements-pdf"),
  () => import("./autotest-v097-elements-image"),
  () => import("./autotest-v097-elements-guards"),
  // demo 3: the viewer's menu, Replace the original
  () => import("./autotest-v097-viewer-menu"),
  () => import("./autotest-v097-replace"),
];

export async function runV097Blocks(ctx: Wave1Ctx): Promise<void> {
  for (const load of SETS) await (await load()).runBlocks(ctx);
}
