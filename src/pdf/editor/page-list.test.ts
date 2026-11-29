// The typed page list of the PDF export dialog: "1, 3, 5-8" <-> page numbers.

import { describe, expect, it } from "vitest";
import { NO_PAGES, PAGES_EMPTY, formatPageList, pageOutside, pagesBadPart, parsePageList, rangeOutside } from "./page-list";

const ok = (pages: number[]) => ({ ok: true, pages });
const bad = (error: string) => ({ ok: false, error });

describe("parsePageList", () => {
  it("reads numbers and ranges into ascending, distinct pages", () => {
    expect(parsePageList("1, 3, 5-8", 8)).toEqual(ok([1, 3, 5, 6, 7, 8]));
    expect(parsePageList(" 2 ", 8)).toEqual(ok([2]));
    expect(parsePageList("3,1,3,2-3", 8)).toEqual(ok([1, 2, 3]));
  });

  it("takes a reversed range as the same pages", () => {
    expect(parsePageList("8-5", 8)).toEqual(ok([5, 6, 7, 8]));
  });

  it("separates parts by commas, semicolons or spaces", () => {
    expect(parsePageList("1 3", 8)).toEqual(ok([1, 3]));
    expect(parsePageList("1;3", 8)).toEqual(ok([1, 3]));
    expect(parsePageList("1 ,; 3", 8)).toEqual(ok([1, 3]));
  });

  it("reads spaces around a dash and any dash or minus sign as a hyphen", () => {
    expect(parsePageList("5 - 8", 8)).toEqual(ok([5, 6, 7, 8]));
    for (const dash of ["‐", "‑", "‒", "–", "—", "―", "−"]) {
      expect(parsePageList(`5${dash}8`, 8)).toEqual(ok([5, 6, 7, 8]));
    }
  });

  it("asks for pages when nothing is typed", () => {
    expect(parsePageList("", 8)).toEqual(bad(PAGES_EMPTY));
    expect(parsePageList(" , ", 8)).toEqual(bad(PAGES_EMPTY));
    expect(PAGES_EMPTY).toBe("Enter the pages to export, such as 1, 3, 5-8.");
  });

  it("names the first part that is not a page number or a range", () => {
    for (const part of ["x", "1.5", "-3", "3-", "1-2-3", "1e2", "1234567"]) {
      expect(parsePageList(part, 8)).toEqual(bad(pagesBadPart(part)));
    }
    expect(pagesBadPart("x")).toBe('"x" isn\'t a page number or a range like 5-8.');
  });

  it("cuts a long bad part to 16 characters", () => {
    const junk = "abcdefghijklmnopqrst";
    expect(parsePageList(`1, ${junk}`, 8)).toEqual(bad('"abcdefghijklmnop…" isn\'t a page number or a range like 5-8.'));
  });

  it("names a page outside the document", () => {
    expect(parsePageList("0", 8)).toEqual(bad("There's no page 0. Pages go from 1 to 8."));
    expect(parsePageList("2-9", 8)).toEqual(bad(pageOutside(9, 8)));
    expect(parsePageList("2", 1)).toEqual(bad("There's no page 2. This document has only 1 page."));
    expect(rangeOutside(3)).toBe("Pages go from 1 to 3.");
  });

  it("refuses a huge range by the document's size, before marking anything", () => {
    expect(parsePageList("1-999999", 3)).toEqual(bad(pageOutside(999999, 3)));
  });

  it("has no pages to offer in an empty document", () => {
    expect(parsePageList("1", 0)).toEqual(bad(NO_PAGES));
    expect(NO_PAGES).toBe("There are no pages to export.");
  });

  it("reads a list far longer than 500 characters to its last part", () => {
    const odd: number[] = [];
    for (let n = 1; n <= 999; n += 2) odd.push(n);
    const list = `${odd.join(", ")}, 764-765`;
    expect(list.length).toBeGreaterThan(500);
    expect(parsePageList(list, 1000)).toEqual(ok([...odd, 764].sort((a, b) => a - b)));
  });

  it("merges overlapping, reversed and nested ranges", () => {
    expect(parsePageList("5-8, 6-10, 3-1, 7", 12)).toEqual(ok([1, 2, 3, 5, 6, 7, 8, 9, 10]));
    expect(parsePageList("2-11, 4-6, 11", 12)).toEqual(ok([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]));
    expect(parsePageList("12, 12-12, 1-1", 12)).toEqual(ok([1, 12]));
  });

  it("stays quick on a huge pasted text of ranges or spaces", () => {
    // 50,000 ranges of 50,000 pages each: one write per page would be 2.5e9
    const ranges = "1-50000, ".repeat(50000);
    let t = performance.now();
    const many = parsePageList(ranges, 50000);
    expect(performance.now() - t).toBeLessThan(200);
    expect(many).toEqual(ok(Array.from({ length: 50000 }, (_, i) => i + 1)));
    const spaces = `${" ".repeat(100000)}2 -${" ".repeat(100000)}4`;
    t = performance.now();
    const spaced = parsePageList(spaces, 50000);
    expect(performance.now() - t).toBeLessThan(200);
    expect(spaced).toEqual(ok([2, 3, 4]));
  });

  it("reports the first failure in typed order", () => {
    expect(parsePageList("9, x", 8)).toEqual(bad(pageOutside(9, 8)));
    expect(parsePageList("x, 9", 8)).toEqual(bad(pagesBadPart("x")));
  });
});

describe("formatPageList", () => {
  it("writes runs as ranges", () => {
    expect(formatPageList([1, 3, 5, 6, 7, 8])).toBe("1, 3, 5-8");
    expect(formatPageList([2, 3])).toBe("2-3");
    expect(formatPageList([4])).toBe("4");
    expect(formatPageList([])).toBe("");
  });

  it("sorts and drops repeats first", () => {
    expect(formatPageList([3, 1, 2, 2])).toBe("1-3");
    expect(formatPageList([8, 7, 6, 5, 3, 3])).toBe("3, 5-8");
  });

  it("is undone by parsePageList on any sorted list", () => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let round = 0; round < 200; round++) {
      const count = 1 + Math.floor(rnd() * 40);
      const pages: number[] = [];
      for (let n = 1; n <= count; n++) if (rnd() < 0.5) pages.push(n);
      if (pages.length === 0) pages.push(1 + Math.floor(rnd() * count));
      expect(parsePageList(formatPageList(pages), count)).toEqual(ok(pages));
    }
  });
});
