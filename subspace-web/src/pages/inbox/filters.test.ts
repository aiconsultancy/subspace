import { describe, expect, it } from "vitest";

import { inboxSummary, readInboxSearch } from "./filters.ts";

describe("Shared Inbox links", () => {
  it.each([
    ["mentions", ["mentioned", "issueAssigned"]],
    ["states", ["issueStateChanged"]],
    ["comments", ["issueCommentAdded"]],
    ["decisions", ["decisionCommentAdded", "decisionAnswerChanged"]],
    ["documents", ["documentCommentAdded", "documentRevisionAdded"]],
  ] as const)(
    "expands %s without changing the view or source",
    (types, expected) => {
      const search = { types, view: "all", from: "agents", important: false };

      expect(readInboxSearch(search, "viewer")).toStrictEqual({
        ...search,
        types: expected,
      });
    },
  );

  it("trims and deduplicates mixed types in filter order", () => {
    const types = "states, mentioned, mentions ,unknown,issueStateChanged";

    expect(readInboxSearch({ types }, "viewer")).toStrictEqual({
      types: ["mentioned", "issueAssigned", "issueStateChanged"],
    });
  });
});

describe("Inbox summary", () => {
  it("describes only active Inbox filters and the number of loaded notifications", () => {
    expect(inboxSummary({}, 1)).toBe("Unread. 1 notification shown.");
    expect(
      inboxSummary(
        { from: "people", types: ["issueAssigned", "mentioned"] },
        2,
      ),
    ).toBe("Unread, People, Assignments, Mentions. 2 notifications shown.");
    expect(
      inboxSummary({ view: "all", important: true, from: "agents" }, 0),
    ).toBe("All, Agents, Important. 0 notifications shown.");
  });
});
