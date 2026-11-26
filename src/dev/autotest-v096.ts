// The 0.9.6 E2E sets, one file per feature area, run in the order the areas
// were built (a set that drives several areas' work comes after all of them).
// DEV-only: imported lazily by autotest.ts, never part of a release bundle.

import type { Wave1Ctx } from "./autotest-wave1";

type BlockSet = { runBlocks(ctx: Wave1Ctx): Promise<void> };

const SETS: readonly (() => Promise<BlockSet>)[] = [
  () => import("./autotest-v096-close-gaps"),
  () => import("./autotest-v096-video-text-stage"),
  () => import("./autotest-v096-panel-handles-pdf"),
  () => import("./autotest-v096-panel-handles-image"),
  () => import("./autotest-v096-spell-check-settings"),
  () => import("./autotest-v096-spell-check-boxes"),
  () => import("./autotest-v096-colour-button-pdf"),
  () => import("./autotest-v096-page-export-path"),
  () => import("./autotest-v096-page-export-dialog"),
  () => import("./autotest-v096-page-chooser"),
  () => import("./autotest-v096-pdf-format"),
  () => import("./autotest-v096-ink-image-core"),
  () => import("./autotest-v096-ink-panel"),
  () => import("./autotest-v096-pdf-export-marks"),
  () => import("./autotest-v096-cutout-screen"),
  () => import("./autotest-v096-video-panel-handles"),
  () => import("./autotest-v096-colour-video-inspector"),
  () => import("./autotest-v096-colour-image-inspector"),
  () => import("./autotest-v096-colour-dialogs"),
  () => import("./autotest-v096-page-insert"),
  () => import("./autotest-v096-cutout-export"),
  () => import("./autotest-v096-pdf-draw"),
  () => import("./autotest-v096-pdf-panels"),
  () => import("./autotest-v096-ink-image-editor"),
  () => import("./autotest-v096-cutout-tool"),
  () => import("./autotest-v096-video-text-inspector"),
  // these drive several areas: after everything they need
  () => import("./autotest-v096-ink-cursor"),
  () => import("./autotest-v096-video-text-export"),
];

export async function runV096Blocks(ctx: Wave1Ctx): Promise<void> {
  for (const load of SETS) await (await load()).runBlocks(ctx);
}
