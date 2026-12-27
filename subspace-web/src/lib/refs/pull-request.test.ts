import { describe, expect, it } from "vitest";

import { pullRequestUrl } from "./pull-request.ts";

describe("pullRequestUrl", () => {
  it("builds the address of a reference", () => {
    expect(pullRequestUrl("marsh/tracker.web#42")).toBe(
      "https://github.com/marsh/tracker.web/pull/42",
    );
  });

  it.each([
    "marsh#42",
    "marsh/tracker",
    "marsh/tracker#0",
    "marsh/tracker/more#42",
    "see marsh/tracker#42",
    "https://example.com/marsh/tracker/pull/42",
  ])("refuses %s", (text) => {
    expect(pullRequestUrl(text)).toBeNull();
  });
});
