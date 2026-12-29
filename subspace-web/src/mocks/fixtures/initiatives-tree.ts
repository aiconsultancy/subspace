/**
 * Every initiative the mock knows: the shared top-level ones, Payments
 * under Platform launch (no projects yet), and Research (no members). Who
 * belongs to each comes from the people fixtures' roles; the owner is
 * here.
 */
import { initiatives } from "./initiatives.ts";
import { initiativeIds, people } from "./people.ts";

import type { Stakeholder } from "@/integrations/initiatives/types.ts";

export interface FixtureTreeInitiative {
  readonly id: string;
  readonly name: string;
  readonly channels: string;
  readonly fleetIds?: readonly string[];
  readonly parentId: string | null;
  readonly status: "planned" | "active" | "completed" | "canceled";
  readonly ownerId: string;
  readonly stakeholders: Stakeholder[];
  readonly targetDate: string | null;
  /** The roster's version as the fixtures start it. */
  readonly version: number;
}

function shared(id: string) {
  const found = initiatives.find((initiative) => initiative.id === id);

  return {
    name: found?.name ?? id,
    channels: found?.channels ?? "",
    fleetIds: found?.fleetIds ?? [],
  };
}

export const initiativeTree: readonly FixtureTreeInitiative[] = [
  {
    id: initiativeIds.platform,
    ...shared(initiativeIds.platform),
    parentId: null,
    status: "active",
    ownerId: people.ada.id,
    stakeholders: [
      {
        id: "00000000-0000-4000-8000-000000000a61",
        name: people.noor.displayName,
        role: "Release coordinator",
        slackHandle: "@noor",
        teamsHandle: null,
        userId: people.noor.id,
      },
      {
        id: "00000000-0000-4000-8000-000000000a62",
        name: "Jordan Lee",
        role: "Customer liaison",
        slackHandle: null,
        teamsHandle: "jordan@example.test",
        userId: null,
      },
      {
        id: "00000000-0000-4000-8000-000000000a63",
        name: people.jane.displayName,
        role: "Design lead",
        slackHandle: "@jane",
        teamsHandle: null,
        userId: people.jane.id,
      },
      {
        id: "00000000-0000-4000-8000-000000000a64",
        name: people.joe.displayName,
        role: "Product owner",
        slackHandle: "@joe",
        teamsHandle: null,
        userId: people.joe.id,
      },
    ],
    targetDate: "2027-03-31",
    version: 4,
  },
  {
    id: initiativeIds.payments,
    name: "Payments",
    channels: "#payments",
    parentId: initiativeIds.platform,
    status: "planned",
    ownerId: people.jonas.id,
    targetDate: null,
    version: 2,
    stakeholders: [],
  },
  {
    id: initiativeIds.mobile,
    ...shared(initiativeIds.mobile),
    parentId: null,
    status: "active",
    ownerId: people.jonas.id,
    targetDate: "2027-03-31",
    version: 3,
    stakeholders: [],
  },
  {
    id: initiativeIds.research,
    name: "Research",
    channels: "",
    parentId: null,
    status: "planned",
    ownerId: people.ada.id,
    targetDate: null,
    version: 1,
    stakeholders: [],
  },
];
