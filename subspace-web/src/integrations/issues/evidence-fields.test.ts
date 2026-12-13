import { describe, expect, it } from "vitest";

import { issueEvidencePullRequestUrl } from "./evidence-fields.ts";

describe("evidence pull request URLs", () => {
  it.each([
    "https:example.com/pull/1",
    "https:/example.com/pull/1",
    "https://",
  ])("rejects a URL without the HTTPS prefix and hostname (%s)", (url) => {
    expect(issueEvidencePullRequestUrl(url)).toBeNull();
  });

  it("accepts an uppercase HTTPS prefix", () => {
    expect(
      issueEvidencePullRequestUrl("HTTPS://example.com/pull/1")?.hostname,
    ).toBe("example.com");
  });
});
