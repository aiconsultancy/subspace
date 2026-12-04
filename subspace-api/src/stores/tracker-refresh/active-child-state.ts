import { and, eq, isNull } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

/** Native columns retain each backend's ID encoding for the complete active direct-child policy. */
export function activeChildStateScope(
  {
    issues,
    states,
  }: {
    readonly issues: typeof postgres.issues | typeof sqlite.issues;
    readonly states: typeof postgres.states | typeof sqlite.states;
  },
  organisationId: string,
  parentId: string,
) {
  return {
    join: and(
      eq(states.organisationId, organisationId),
      eq(states.id, issues.stateId),
      eq(states.projectId, issues.projectId),
    ),
    where: and(
      eq(issues.organisationId, organisationId),
      eq(issues.parentId, parentId),
      isNull(issues.archivedAt),
    ),
  };
}
