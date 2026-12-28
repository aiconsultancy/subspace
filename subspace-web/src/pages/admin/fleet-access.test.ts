import { describe, expect, it } from "vitest";

import { sameGrant } from "./fleet-access.ts";

import type { GrantDraft } from "./fleet-access.ts";

const draft: GrantDraft = {
  version: 2,
  role: "admiral",
  officerCode: true,
  pairing: false,
  providers: false,
};

describe("sameGrant", () => {
  it("takes no account of the version", () => {
    expect(sameGrant(draft, { ...draft })).toBe(true);
    expect(sameGrant({ ...draft, version: 3 }, draft)).toBe(true);
  });

  it.each([
    { role: "observer" },
    { role: null },
    { officerCode: false },
    { pairing: true },
    { providers: true },
  ] as const)("tells a grant from one with %j", (change) => {
    expect(sameGrant({ ...draft, ...change }, draft)).toBe(false);
  });

  it("compares someone without a grant with an empty draft", () => {
    const empty = { ...draft, role: null, officerCode: false };

    expect(sameGrant(empty, undefined)).toBe(true);
    expect(sameGrant(draft, undefined)).toBe(false);
  });
});
