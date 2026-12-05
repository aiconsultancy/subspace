/**
 * Milestones: Platform API has six (one without a date), Mobile app one,
 * the archived importer none. Issues name theirs by name.
 */
import { people, personOf } from "./people.ts";
import { projects } from "./projects.ts";

import type { Milestone } from "@/integrations/milestones/types.ts";

function projectId(key: string) {
  return projects.find((project) => project.key === key)?.id ?? "";
}

interface MilestoneSeed {
  readonly projectKey?: string;
  readonly sequence: number;
  readonly name: string;
  readonly targetDate: string | null;
  readonly status: Milestone["status"];
}

function milestone(seed: MilestoneSeed): Milestone {
  const done = seed.status === "done";

  return {
    id: `00000000-0000-4000-8000-0000000007${String(seed.sequence).padStart(2, "0")}`,
    name: seed.name,
    projectId: projectId(seed.projectKey ?? "PLAT"),
    description: null,
    targetDate: seed.targetDate,
    createdAt: "2026-10-01T09:00:00Z",
    updatedAt: "2026-11-30T09:00:00Z",
    version: 1,
    sortOrder: seed.sequence,
    status: seed.status,
    completionSource: done ? "manual" : null,
    issueProgress: null,
    completedAt: done ? `${seed.targetDate ?? "2026-10-20"}T17:00:00Z` : null,
    completedBy: done ? personOf(people.ada) : null,
    contentIncluded: false,
  };
}

export const milestonesByProject: Readonly<
  Record<string, readonly Milestone[]>
> = {
  PLAT: [
    milestone({
      sequence: 1,
      name: "M0 Decisions and access",
      targetDate: "2026-10-20",
      status: "done",
    }),
    milestone({
      sequence: 2,
      name: "M1 Walking skeleton",
      targetDate: "2026-11-10",
      status: "done",
    }),
    milestone({
      sequence: 3,
      name: "M2 Sessions end to end",
      targetDate: "2026-12-10",
      status: "next",
    }),
    milestone({
      sequence: 4,
      name: "M3 Billing exports",
      targetDate: "2027-01-15",
      status: "unstarted",
    }),
    milestone({
      sequence: 5,
      name: "M4 Go-live",
      targetDate: "2027-01-29",
      status: "unstarted",
    }),
    milestone({
      sequence: 6,
      name: "Hardening",
      targetDate: null,
      status: "unstarted",
    }),
  ],
  MOB: [
    milestone({
      projectKey: "MOB",
      sequence: 11,
      name: "Field trial",
      targetDate: "2027-01-15",
      status: "next",
    }),
  ],
};

/** A project's milestone by its name, for the issue fixtures. */
export function milestoneNamed(projectKey: string, name: string) {
  return milestonesByProject[projectKey]?.find((item) => item.name === name);
}
