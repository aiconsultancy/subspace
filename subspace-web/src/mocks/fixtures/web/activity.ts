/** What happened to the Customer portal's issues. */
import { moved } from "@/mocks/fixtures/activity-seeds.ts";
import { decisionId } from "@/mocks/fixtures/decision-seeds.ts";

import type { ActivitySeed } from "@/mocks/fixtures/activity-seeds.ts";

function logged(
  issue: string,
  actor: ActivitySeed["actor"],
  at: string,
  sequence: number,
): ActivitySeed {
  return {
    issue,
    kind: "decision.logged",
    actor,
    at,
    data: { decisionId: decisionId(sequence) },
  };
}

function answered(
  issue: string,
  actor: ActivitySeed["actor"],
  at: string,
  sequence: number,
): ActivitySeed {
  return {
    ...logged(issue, actor, at, sequence),
    kind: "decision.status-changed",
  };
}

function wrote(
  issue: string,
  actor: ActivitySeed["actor"],
  at: string,
  reference: string,
  kind = "document.revised",
): ActivitySeed {
  return { issue, kind, actor, at, data: { reference } };
}

/** The issue got evidence. */
function showed(
  issue: string,
  actor: ActivitySeed["actor"],
  at: string,
): ActivitySeed {
  return { issue, kind: "evidence.added", actor, at };
}

export const webActivitySeeds: readonly ActivitySeed[] = [
  {
    issue: "WEB-3",
    kind: "issue.changed",
    actor: "joe",
    at: "2026-11-10T09:00:00Z",
    data: { fields: ["assigneeId", "milestoneId"] },
  },
  wrote(
    "WEB-3",
    "jane",
    "2026-11-10T10:00:00Z",
    "WEB-DOC-1",
    "document.created",
  ),
  wrote(
    "WEB-3",
    "rui",
    "2026-11-12T10:00:00Z",
    "WEB-DOC-2",
    "document.created",
  ),
  moved("WEB-3", "perseus", "2026-11-24T09:15:00Z", "started"),
  logged("WEB-3", "perseus", "2026-11-26T14:18:00Z", 319),
  answered("WEB-3", "joe", "2026-11-26T16:42:00Z", 319),
  wrote("WEB-3", "lynx", "2026-11-30T10:00:00Z", "WEB-DOC-1"),
  logged("WEB-3", "perseus", "2026-11-30T10:01:00Z", 320),
  answered("WEB-3", "jane", "2026-12-01T16:10:00Z", 320),
  wrote("WEB-3", "lynx", "2026-12-02T09:30:00Z", "WEB-DOC-1"),
  logged("WEB-3", "perseus", "2026-12-02T09:31:00Z", 321),
  wrote("WEB-3", "perseus", "2026-12-02T11:00:00Z", "WEB-DOC-2"),
  logged("WEB-3", "perseus", "2026-12-02T11:01:00Z", 322),
  answered("WEB-3", "rui", "2026-12-02T15:40:00Z", 322),
  logged("WEB-3", "perseus", "2026-12-03T09:02:00Z", 323),
  logged("WEB-3", "perseus", "2026-12-03T15:20:00Z", 324),
  logged("WEB-3", "perseus", "2026-12-03T16:12:00Z", 325),
  moved("WEB-2", "lynx", "2026-11-13T09:00:00Z", "started"),
  moved("WEB-2", "lynx", "2026-11-18T15:20:00Z", "review"),
  showed("WEB-2", "lynx", "2026-11-19T11:00:00Z"),
  showed("WEB-2", "jane", "2026-11-20T13:30:00Z"),
  moved("WEB-2", "joe", "2026-11-20T15:10:00Z", "done"),
  moved("WEB-4", "lynx", "2026-11-30T09:10:00Z", "started"),
  showed("WEB-4", "lynx", "2026-12-03T12:35:00Z"),
  moved("WEB-4", "lynx", "2026-12-03T12:38:00Z", "review"),
  moved("WEB-5", "rui", "2026-11-23T09:30:00Z", "started"),
  showed("WEB-5", "rui", "2026-11-26T14:10:00Z"),
  moved("WEB-5", "ada", "2026-11-26T14:45:00Z", "done"),
  moved("WEB-7", "lynx", "2026-11-30T13:30:00Z", "started"),
  moved("WEB-9", "rui", "2026-11-10T10:00:00Z", "started"),
  showed("WEB-9", "rui", "2026-11-17T16:20:00Z"),
  moved("WEB-9", "rui", "2026-11-17T16:25:00Z", "done"),
  moved("WEB-11", "perseus", "2026-11-27T09:20:00Z", "started"),
  showed("WEB-11", "perseus", "2026-12-03T10:45:00Z"),
  moved("WEB-11", "perseus", "2026-12-03T10:50:00Z", "review"),
  moved("WEB-13", "ada", "2026-11-09T09:45:00Z", "started"),
  moved("WEB-13", "ada", "2026-11-13T17:00:00Z", "done"),
  moved("WEB-18", "joe", "2026-11-30T11:15:00Z", "started"),
  moved("WEB-22", "rui", "2026-11-13T10:30:00Z", "started"),
  showed("WEB-22", "rui", "2026-11-19T11:20:00Z"),
  moved("WEB-22", "joe", "2026-11-19T11:30:00Z", "done"),
  moved("WEB-24", "rui", "2026-10-19T09:30:00Z", "started"),
  moved("WEB-24", "rui", "2026-10-23T16:00:00Z", "done"),
  {
    issue: "WEB-26",
    kind: "issue.changed",
    actor: "rui",
    at: "2026-12-03T09:18:00Z",
    data: { fields: ["assigneeId", "priority"] },
  },
  moved("WEB-26", "rui", "2026-12-03T09:20:00Z", "todo"),
  wrote(
    "WEB-1",
    "joe",
    "2026-11-16T12:00:00Z",
    "WEB-DOC-3",
    "document.created",
  ),
  wrote(
    "WEB-1",
    "joe",
    "2026-11-17T15:00:00Z",
    "WEB-DOC-4",
    "document.created",
  ),
  logged("WEB-1", "perseus", "2026-11-18T09:30:00Z", 318),
  answered("WEB-1", "ada", "2026-11-18T13:25:00Z", 318),
  logged("WEB-1", "perseus", "2026-12-03T09:02:00Z", 323),
  moved("WEB-28", "moss", "2026-11-23T09:10:00Z", "started"),
  moved("WEB-29", "moss", "2026-11-23T09:10:00Z", "started"),
  showed("WEB-29", "moss", "2026-11-24T15:05:00Z"),
  moved("WEB-29", "moss", "2026-11-24T15:15:00Z", "done"),
  moved("WEB-30", "moss", "2026-11-30T09:20:00Z", "started"),
  showed("WEB-30", "moss", "2026-12-01T11:30:00Z"),
  moved("WEB-30", "moss", "2026-12-01T11:42:00Z", "done"),
  moved("WEB-31", "moss", "2026-12-01T13:00:00Z", "started"),
  showed("WEB-31", "moss", "2026-12-03T16:40:00Z"),
  moved("WEB-31", "moss", "2026-12-03T16:50:00Z", "done"),
  moved("WEB-28", "moss", "2026-12-03T16:52:00Z", "done"),
];
