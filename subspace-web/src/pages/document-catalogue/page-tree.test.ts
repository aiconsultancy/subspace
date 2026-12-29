import { describe, expect, it } from "vitest";

import {
  activePagesBelow,
  byParent,
  moveProblem,
  pagesBelow,
} from "./page-tree.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

const saved = "2026-12-01T09:00:00Z";

function page(
  id: string,
  parentId: string | null,
  archivedAt: string | null = null,
): DocumentListItem {
  return {
    id,
    title: id.toUpperCase(),
    parentId,
    archivedAt,
    childCount: 0,
    version: 1,
    revisionNumber: 1,
    documentType: null,
    home: { kind: "project", id: "home", name: "Home" },
    lastSavedAt: saved,
    lastSavedBy: null,
    usedIn: { items: [], nextCursor: null, totalCount: 0 },
  };
}

// A > b > c > d > e is five levels; f is on its own; g has an archived child.
const all = [
  page("a", null),
  page("b", "a"),
  page("c", "b"),
  page("d", "c"),
  page("e", "d"),
  page("f", null),
  page("g", null),
  page("h", "g", "2026-12-02T09:00:00Z"),
];

const pages = byParent(all);

const find = (id: string) => {
  const found = all.find((item) => item.id === id);

  if (!found) throw new Error(id);

  return found;
};

const place = (id: string) =>
  pagesBelow(pages, null).find((item) => item.page.id === id) ?? null;

const problem = (moving: string, target: string | null) =>
  moveProblem(pages, find(moving), target === null ? null : place(target));

describe("the pages of a home", () => {
  it("lists every page below another in tree order, with its level", () => {
    expect(
      pagesBelow(pages, "b").map((item) => [item.page.id, item.level]),
    ).toStrictEqual([
      ["c", 1],
      ["d", 2],
      ["e", 3],
    ]);
  });

  it("leaves out archived pages when only the active ones count", () => {
    expect(activePagesBelow(pages, "a")).toHaveLength(4);
    expect(activePagesBelow(pages, "g")).toHaveLength(0);
  });
});

describe("why a page can't move", () => {
  it("lets a page go where it and the pages below it fit", () => {
    expect(problem("f", "d")).toBeNull();
    expect(problem("e", null)).toBeNull();
    expect(problem("b", "f")).toBeNull();
  });

  it("refuses the place that the page is in already", () => {
    expect(problem("f", null)).toBe("“F” is already there.");
    expect(problem("c", "b")).toBe("“C” is already there.");
  });

  it("refuses the page itself and the pages below it", () => {
    expect(problem("b", "b")).toBe("“B” can’t go under itself.");
    expect(problem("b", "d")).toBe(
      "“D” is below “B”. Choose a page outside it.",
    );
  });

  it("names the page that would go too deep, and how deep", () => {
    expect(problem("f", "e")).toBe(
      "That would put “F” six levels down. Five is the most.",
    );
    expect(problem("a", "f")).toBe(
      "That would put “E” six levels down. Five is the most.",
    );
  });

  it("says that a page nobody sees in the tree is archived", () => {
    expect(problem("g", "d")).toBe(
      "That would put “H”, which is archived, six levels down. Five is the most.",
    );
  });
});
