import { describe, expect, it } from "vitest";

import { possibleParents } from "./initiative-hierarchy.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { mockInitiativeDetail } from "@/mocks/handlers/admin.ts";

const parent = mockInitiativeDetail(initiativeIds.platform);
const child = mockInitiativeDetail(initiativeIds.payments);
const candidate = mockInitiativeDetail(initiativeIds.mobile);

if (!parent || !child || !candidate)
  throw new Error("Missing initiative fixtures.");

describe("initiative parent choices", () => {
  it("excludes archived or ended branches and keeps the entire subtree within five levels", () => {
    const available = { ...candidate, id: "available", level: 3 };
    expect(
      possibleParents(parent, [
        parent,
        { ...child, archived: true },
        available,
        { ...candidate, id: "depth", level: 4 },
        { ...candidate, id: "archived", archived: true },
        { ...candidate, id: "ancestor-archived", ancestorArchived: true },
        { ...candidate, id: "complete", status: "completed" },
        { ...candidate, id: "cancelled", status: "canceled" },
      ]),
    ).toStrictEqual([available]);
  });
});
