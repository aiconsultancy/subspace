/** What the Example fleet's agents reported about their repositories, newest first. */
import { exampleFleet } from "./fleets.ts";

import type { paths } from "@/lib/api/generated/schema.d.ts";

type FleetActivity =
  paths["/api/v1/fleets/{fleetId}/activity"]["get"]["responses"][200]["content"]["application/json"]["items"][number];

const [admiral, moss, perseus, juno] = exampleFleet.agents;

function checkout(
  number: number,
  officer: (typeof exampleFleet.agents)[number] | undefined,
  occurredAt: string,
  outcome: FleetActivity["outcome"],
  subject: string,
  summary: string,
): FleetActivity {
  if (officer === undefined) throw new Error("The fleet has no such officer.");

  return {
    id: `00000000-0000-4000-8000-0000000410${String(number).padStart(2, "0")}`,
    kind: "repository.checkout",
    outcome,
    subject,
    summary,
    actorId: officer.userId,
    actorName: officer.name,
    occurredAt,
  };
}

export const fleetActivity: readonly FleetActivity[] = [
  checkout(
    6,
    perseus,
    "2026-12-03T08:02:11Z",
    "ready",
    "marsh/portal",
    "Beacon has the portal at the latest commit on main.",
  ),
  checkout(
    5,
    moss,
    "2026-12-03T07:58:40Z",
    "ready",
    "marsh/tracker",
    "Anvil has the tracker at the latest commit on main.",
  ),
  checkout(
    4,
    juno,
    "2026-12-02T16:21:05Z",
    "failed",
    "marsh/status-page",
    "GitHub denied read access.",
  ),
  checkout(
    3,
    juno,
    "2026-12-02T16:20:47Z",
    "waiting",
    "marsh/mobile",
    "Compass is waiting for another checkout to finish.",
  ),
  checkout(
    2,
    admiral,
    "2026-11-30T09:12:30Z",
    "info",
    "marsh/portal",
    "Rowan gave Beacon the portal for the release.",
  ),
  checkout(
    1,
    perseus,
    "2026-11-23T10:05:18Z",
    "ready",
    "marsh/portal",
    "Beacon has the portal at the latest commit on main.",
  ),
];
