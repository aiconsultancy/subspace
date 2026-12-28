import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import { grantProblem, sameGrant, withRole } from "./fleet-access.ts";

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

describe("withRole", () => {
  const saved = { ...draft, role: "fleetAdmin", pairing: true } as const;

  it("is the saved grant again with the saved role", () => {
    expect(
      withRole({ ...draft, officerCode: false }, saved, "fleetAdmin"),
    ).toBe(saved);
  });

  it("keeps the permissions chosen, but not on a role without them", () => {
    expect(withRole(saved, draft, "admiral")).toStrictEqual(draft);
    expect(
      withRole({ ...saved, role: "admiral" }, draft, "fleetAdmin"),
    ).toStrictEqual(saved);
    expect(withRole(saved, { ...draft, role: null }, "observer")).toStrictEqual(
      {
        version: 2,
        role: "observer",
        officerCode: false,
        pairing: false,
        providers: false,
      },
    );
  });
});

describe("grantProblem", () => {
  const fleetGone =
    "This fleet isn’t available. It doesn’t exist, or you don’t have access to it.";

  it.each([
    ["Fleet not found.", fleetGone],
    [undefined, fleetGone],
    [
      "An active person in this organisation was not found.",
      "Rui Barros is no longer active in the organisation.",
    ],
    ["No such person.", "No such person."],
  ])("explains a 404 that says %j", (detail, said) => {
    expect(grantProblem(apiErrorFor(404, { detail }), "Rui Barros")).toBe(said);
  });
});
