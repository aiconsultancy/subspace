import { and, eq, inArray, isNull, or, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type CycleTables = Pick<
  typeof postgres | typeof sqlite,
  "cycles" | "cycleResults" | "issues" | "projects" | "states"
>;

/** Share the cycle query rules with each engine's native column codecs. */
export function cycleQueries(tables: CycleTables, organisationId: string) {
  const { cycles, cycleResults, issues, projects, states } = tables;
  const projectScope = (projectId: string) =>
    and(eq(cycles.organisationId, organisationId), eq(cycles.projectId, projectId));
  const issueScope = (cycleId: string) =>
    and(eq(issues.organisationId, organisationId), eq(issues.cycleId, cycleId));
  const resultScope = (cycleId: string) =>
    and(eq(cycleResults.organisationId, organisationId), eq(cycleResults.cycleId, cycleId));
  return {
    cycle: (id: string) => and(eq(cycles.organisationId, organisationId), eq(cycles.id, id)),
    projectCycles: projectScope,
    cycleInProject: (projectId: string, cycleId: string) =>
      and(projectScope(projectId), eq(cycles.id, cycleId)),
    project: (projectId: string) =>
      and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)),
    issue: (id: string) => and(eq(issues.organisationId, organisationId), eq(issues.id, id)),
    issueStateJoin: and(
      eq(states.organisationId, organisationId),
      eq(states.id, issues.stateId),
      eq(states.projectId, issues.projectId),
    ),
    issueCycleJoin: and(
      eq(cycles.organisationId, organisationId),
      eq(cycles.projectId, issues.projectId),
      eq(cycles.id, issues.cycleId),
    ),
    resultIssueJoin: and(
      eq(issues.organisationId, organisationId),
      eq(issues.id, cycleResults.issueId),
    ),
    /** The open issues a current cycle's progress counts. */
    cycleIssues: (cycleId: string) => and(issueScope(cycleId), isNull(issues.archivedAt)),
    /** Every issue assigned to a cycle, archived or not. */
    enrolledIssues: issueScope,
    /** A closed cycle's frozen rows, narrowed to the issue ids the member may read. */
    results: (cycleId: string, visible?: SQL) => and(resultScope(cycleId), visible),
    candidates: (ids: readonly string[], trackerIds: readonly string[]) =>
      and(
        eq(issues.organisationId, organisationId),
        or(
          inArray(issues.id, ids),
          trackerIds.length ? inArray(issues.parentId, trackerIds) : undefined,
        ),
      ),
  };
}
