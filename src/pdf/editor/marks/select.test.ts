// selectionMemo: the selected marks, resolved once per (project, selection)
// pair of objects, and again whenever either one is replaced.

import { describe, expect, it } from "vitest";
import type { PdfAnnot } from "../../../core/types";
import { removeAnnots, updateAnnot } from "../../model";
import { selectedMarks, selectionMemo, type SelRef } from "./select";
import { project } from "./testkit.test-util";

const a: PdfAnnot = { id: "a", t: "line", c: "#000000", w: 2, a: [10, 10], b: [90, 90] };
const b: PdfAnnot = { id: "b", t: "rect", c: "#e5484d", w: 4, a: [300, 300], b: [400, 380] };
const c: PdfAnnot = { id: "c", t: "line", c: "#0090ff", w: 3, a: [5, 5], b: [50, 60] };

describe("selectionMemo", () => {
  it("the same project and selection give the same array; a new project or selection is resolved afresh", () => {
    const p = project({ P1: [a, b], P2: [c] });
    const sel: SelRef[] = [
      { key: "P1", id: "b" },
      { key: "P2", id: "c" },
    ];
    const memo = selectionMemo();
    const first = memo(p, sel);
    expect(first).toEqual([b, c]);
    expect(memo(p, sel)).toBe(first);

    // a recoloured mark in a new project shows its new colour
    const p2 = updateAnnot(p, "P1", "b", { c: "#30a46c" });
    const second = memo(p2, sel);
    expect(second).not.toBe(first);
    expect(second.map((m) => ("c" in m ? m.c : null))).toEqual(["#30a46c", "#0090ff"]);

    // a deleted mark is gone
    const p3 = removeAnnots(p2, [{ pageId: "P2", id: "c" }]);
    expect(memo(p3, sel).map((m) => m.id)).toEqual(["b"]);

    // a new selection array with other refs, same project
    const sel2: SelRef[] = [{ key: "P1", id: "a" }];
    expect(memo(p3, sel2)).toEqual([a]);
    // and back to the first pair: resolved again, equal to a fresh scan
    expect(memo(p, sel)).toEqual(selectedMarks(p, sel).map((m) => m.a));
  });

  it("an unchanged project and selection resolve once however often they are read", () => {
    const p = project({ P1: [a, b] });
    const sel: SelRef[] = [{ key: "P1", id: "a" }];
    const memo = selectionMemo();
    const seen = new Set<readonly PdfAnnot[]>();
    for (let i = 0; i < 50; i++) seen.add(memo(p, sel));
    expect(seen.size).toBe(1);
  });
});
