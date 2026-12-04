/**
 * The initiative tree the initiative pages read: the shared initiatives as
 * top-level ones, plus a sub-initiative of Platform launch with no
 * projects yet.
 */
import { initiatives } from "./initiatives.ts";
import { initiativeIds, people } from "./people.ts";

export interface FixtureTreeInitiative {
  readonly id: string;
  readonly name: string;
  readonly channels: string;
  readonly parentId: string | null;
  readonly status: "planned" | "active" | "completed" | "canceled";
  readonly ownerId: string;
  readonly ownerName: string;
  readonly targetDate: string | null;
  readonly description: string | null;
}

export const subInitiativeIds = {
  portal: "00000000-0000-4000-8000-000000000103",
} as const;

export const initiativeTree: readonly FixtureTreeInitiative[] = [
  ...initiatives.map((initiative) => ({
    ...initiative,
    parentId: null,
    status: "active" as const,
    ownerId: people.ada.id,
    ownerName: people.ada.displayName,
    targetDate: "2027-03-31",
    description: null,
  })),
  {
    id: subInitiativeIds.portal,
    name: "Developer portal",
    channels: "#developer-portal",
    parentId: initiativeIds.platform,
    status: "planned",
    ownerId: people.ada.id,
    ownerName: people.ada.displayName,
    targetDate: null,
    description: null,
  },
];
