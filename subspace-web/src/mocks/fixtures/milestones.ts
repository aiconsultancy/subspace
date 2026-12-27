/**
 * Milestones: Platform API has six (one without a date), Mobile app three,
 * Customer portal five, the archived importer none. Issues name theirs by
 * name.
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
  readonly description?: string;
  readonly targetDate: string | null;
  readonly status: Milestone["status"];
}

function milestone(seed: MilestoneSeed): Milestone {
  const done = seed.status === "done";

  return {
    id: `00000000-0000-4000-8000-0000000007${String(seed.sequence).padStart(2, "0")}`,
    name: seed.name,
    projectId: projectId(seed.projectKey ?? "PLAT"),
    description: seed.description ?? null,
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

const webMilestones: readonly MilestoneSeed[] = [
  {
    sequence: 21,
    name: "M0 See invoices",
    description: "Customers find, read and download every invoice.",
    targetDate: "2026-11-20",
    status: "done",
  },
  {
    sequence: 22,
    name: "M1 Follow usage",
    description: "The chart is fast, and nobody is surprised by a limit.",
    targetDate: "2026-12-04",
    status: "next",
  },
  {
    sequence: 23,
    name: "M2 Change plan",
    description: "Up at once, down at renewal, and a receipt by email.",
    targetDate: "2026-12-11",
    status: "unstarted",
  },
  {
    sequence: 24,
    name: "M3 Open to every customer",
    description: "From 200 invited customers to all 3,400.",
    targetDate: "2026-12-18",
    status: "unstarted",
  },
  {
    sequence: 25,
    name: "More languages",
    targetDate: null,
    status: "unstarted",
  },
];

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
      sequence: 10,
      name: "Read offline",
      description:
        "The app keeps the last lists and shows them without a signal.",
      targetDate: "2026-11-20",
      status: "done",
    }),
    milestone({
      projectKey: "MOB",
      sequence: 11,
      name: "Field trial",
      description:
        "Twelve people use the app on trains and building sites for two weeks.",
      targetDate: "2027-01-15",
      status: "next",
    }),
    milestone({
      projectKey: "MOB",
      sequence: 12,
      name: "In both app stores",
      targetDate: "2027-02-12",
      status: "unstarted",
    }),
  ],
  WEB: webMilestones.map((seed) => milestone({ ...seed, projectKey: "WEB" })),
};

/** A project's milestone by its name, for the issue fixtures. */
export function milestoneNamed(projectKey: string, name: string) {
  return milestonesByProject[projectKey]?.find((item) => item.name === name);
}
