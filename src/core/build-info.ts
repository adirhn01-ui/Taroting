// What a build says about itself beyond its version number. A review build
// ("demo") is made with TAROTING_DEMO=<number> in the environment, which
// vite.config.ts bakes in; an ordinary build has no label and shows nothing
// extra. Several review builds carry the same version number, so the label is
// the only way to tell which one is running.

declare const __TAROTING_DEMO__: string | undefined;

/** "3" for demo 3, "" for an ordinary build. Anything but a short number is
 *  read as no label. */
export const DEMO_LABEL: string =
  typeof __TAROTING_DEMO__ === "string" && /^\d{1,3}$/.test(__TAROTING_DEMO__) ? __TAROTING_DEMO__ : "";

/** "Taroting 0.9.6", or "Taroting 0.9.6 demo 3" in a review build. */
export function versionLabel(version: string, demo: string = DEMO_LABEL): string {
  return demo ? `Taroting ${version} demo ${demo}` : `Taroting ${version}`;
}
