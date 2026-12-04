/**
 * Sample data the administration pages need beyond the shared fixtures:
 * who owns each initiative, a sub-initiative to show inherited access, an
 * initiative without members, and two more people. Fictional and neutral.
 */
import { fixtureEmailDomain } from "@/mocks/markers.ts";

import { initiatives } from "./initiatives.ts";
import { initiativeIds, people } from "./people.ts";

import type { FixturePerson } from "./people.ts";

export const adminInitiativeIds = {
  payments: "00000000-0000-4000-8000-000000000103",
  research: "00000000-0000-4000-8000-000000000104",
} as const;

/** People who appear only on the administration pages. */
export const adminPeople = {
  jonas: {
    id: "00000000-0000-4000-8000-000000000006",
    displayName: "Jonas Weber",
    username: "jonas.weber",
    email: `jonas.weber@${fixtureEmailDomain}`,
    kind: "human",
    isAdmin: false,
    roles: {},
    lastActiveAt: "2026-11-28T15:30:00Z",
  },
  ines: {
    id: "00000000-0000-4000-8000-000000000007",
    displayName: "Ines Duarte",
    username: null,
    email: `ines.duarte@${fixtureEmailDomain}`,
    kind: "human",
    isAdmin: false,
    roles: {},
    lastActiveAt: null,
  },
} as const satisfies Readonly<Record<string, FixturePerson>>;

function sharedName(id: string) {
  return initiatives.find((initiative) => initiative.id === id)?.name ?? id;
}

export interface AdminFixtureInitiative {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly ownerId: string;
  readonly version: number;
  /** Memberships beyond those in the shared people fixtures. */
  readonly members: Readonly<Record<string, "viewer" | "contributor">>;
}

/**
 * Every initiative with its owner. The shared initiatives' memberships come
 * from the people fixtures' roles; `members` adds the rest.
 */
export const adminInitiatives: readonly AdminFixtureInitiative[] = [
  {
    id: initiativeIds.platform,
    name: sharedName(initiativeIds.platform),
    parentId: null,
    ownerId: people.ada.id,
    version: 4,
    members: { [adminPeople.jonas.id]: "viewer" },
  },
  {
    id: adminInitiativeIds.payments,
    name: "Payments",
    parentId: initiativeIds.platform,
    ownerId: adminPeople.jonas.id,
    version: 2,
    members: { [people.noor.id]: "contributor" },
  },
  {
    id: initiativeIds.mobile,
    name: sharedName(initiativeIds.mobile),
    parentId: null,
    ownerId: adminPeople.jonas.id,
    version: 3,
    members: { [adminPeople.ines.id]: "viewer" },
  },
  {
    id: adminInitiativeIds.research,
    name: "Research",
    parentId: null,
    ownerId: people.ada.id,
    version: 1,
    members: {},
  },
];
