import { describe, expect, it } from "vitest";

import { inboxSummary } from "./filters.ts";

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
