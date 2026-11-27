import { describe, expect, it } from "vitest";
import { DEMO_LABEL, versionLabel } from "./build-info";

describe("the version label", () => {
  it("is the plain version in an ordinary build", () => {
    expect(versionLabel("0.9.6", "")).toBe("Taroting 0.9.6");
  });

  it("names the review build when there is one", () => {
    expect(versionLabel("0.9.6", "3")).toBe("Taroting 0.9.6 demo 3");
  });

  it("carries no label unless the build was given one", () => {
    // the test run is not a review build
    expect(DEMO_LABEL).toBe("");
    expect(versionLabel("1.2.3")).toBe("Taroting 1.2.3");
  });
});
