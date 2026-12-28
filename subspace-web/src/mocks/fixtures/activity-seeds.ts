/** What a sample activity entry holds, and the helper for a new state. */
import { workflows } from "./issues.ts";

import type { PersonKey } from "./issues.ts";

export interface ActivitySeed {
  readonly issue: string;
  readonly kind: string;
  readonly actor: PersonKey;
  readonly at: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

const stateNames = {
  todo: "Todo",
  started: "In progress",
  review: "In review",
  done: "Done",
} as const;

/** Someone moved an issue to another state. */
export function moved(
  issue: string,
  actor: PersonKey,
  at: string,
  to: keyof typeof stateNames,
): ActivitySeed {
  const [projectKey = ""] = issue.split("-");

  const state = workflows[projectKey]?.find(
    ({ name }) => name === stateNames[to],
  );

  return {
    issue,
    kind: "issue.changed",
    actor,
    at,
    data: { fields: ["stateId"], stateId: state?.id },
  };
}
