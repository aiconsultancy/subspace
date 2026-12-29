import { describe, expect, it } from "vitest";

import { briefingOf, statusOf } from "@/test/channels.ts";

import { attentionLabel, coverageOf } from "./coverage.ts";

const off = { enabled: false, current: null } as const;

describe("coverageOf", () => {
  it.each([
    ["current and confirmed", {}, "current"],
    ["not confirmed", { confirmed: false }, "unconfirmed"],
    ["generated", { current: briefingOf({ generated: true }) }, "unconfirmed"],
    [
      "without an author",
      { current: briefingOf({ author: " " }) },
      "unconfirmed",
    ],
    ["waiting for an update", { freshness: "pending" }, "pending"],
    ["late", { freshness: "stale" }, "stale"],
    ["never written", { ...off, freshness: "empty" }, "empty"],
    ["current with no text", { current: null }, "empty"],
    ["no longer checked", { ...off, freshness: "unverified" }, "unverified"],
    ["switched off", { enabled: false }, "unverified"],
    [
      "without its facts",
      { current: briefingOf({ phase: "unavailable" }) },
      "unverified",
    ],
  ] as const)("a status %s", (_name, fields, coverage) => {
    expect(coverageOf(statusOf(fields), true)).toBe(coverage);
  });

  it("cannot verify a status whose refresh failed", () => {
    expect(coverageOf(statusOf(), false)).toBe("unverified");
  });
});

describe("attentionLabel", () => {
  it("says nothing is needed only for a current status with no requests", () => {
    expect(attentionLabel("current", 0)).toBe("Nothing needed from you");
    expect(attentionLabel("current", 1)).toBeNull();
    expect(attentionLabel("unconfirmed", 0)).toBeNull();
    expect(attentionLabel("pending", 0)).toBeNull();
    expect(attentionLabel("empty", 1)).toBeNull();
  });

  it.each([
    ["stale", "Status overdue"],
    ["unverified", "Status unverified"],
  ] as const)("a %s status reads %s", (coverage, label) => {
    expect(attentionLabel(coverage, 2)).toBe(label);
  });
});
