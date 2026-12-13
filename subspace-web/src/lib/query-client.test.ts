import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import { shouldRetry } from "./query-client.ts";

describe("query retries", () => {
  it.each([
    [404, "issue-not-found"],
    [404, "evidence-not-found"],
    [404, "evidence-image-not-found"],
    [410, "evidence-removed"],
  ])("stops retrying HTTP %i with problem type %s", (status, type) => {
    const error = apiErrorFor(status, {
      type: `urn:subspace:problem:${type}`,
      title: "Resource unavailable",
    });

    expect(shouldRetry(0, error)).toBe(false);
  });
});
