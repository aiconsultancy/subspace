import { describe, expect, it } from "vitest";

import { createTestServices } from "@/test/services.ts";

import {
  claimUnresolvedAdd,
  settleUnresolvedAdd,
  unresolvedAdd,
} from "./evidence-add-attempts.ts";

const issue = "00000000-0000-4000-8000-000000000031";

const add = (idempotencyKey: string) => ({
  attempt: {
    title: `Check ${idempotencyKey}`,
    note: "Notes",
    pullRequestUrl: null,
    commitSha: null,
    idempotencyKey,
  },
  staged: [],
});

describe("unresolved evidence Adds", () => {
  it("never replaces an issue's unresolved Add with another", () => {
    const services = createTestServices();
    const first = add("a");

    expect([
      claimUnresolvedAdd(services, issue, first),
      claimUnresolvedAdd(services, issue, add("b")),
      claimUnresolvedAdd(services, issue, first),
    ]).toStrictEqual([true, false, true]);
    expect(unresolvedAdd(services, issue)).toBe(first);
  });

  it("takes another Add once the held one is settled", () => {
    const services = createTestServices();
    const next = add("b");

    claimUnresolvedAdd(services, issue, add("a"));

    expect([
      settleUnresolvedAdd(services, issue, "a"),
      claimUnresolvedAdd(services, issue, next),
    ]).toStrictEqual([true, true]);
    expect(unresolvedAdd(services, issue)).toBe(next);
  });
});
