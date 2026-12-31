import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { isUuid } from "../../validation";
import { issueActivityInput } from "../issue-activity/activity";
import type { Member } from "../../identity";
import type { CycleDates, CycleFinish, IssueRow } from "./contract";

type CycleTables = Pick<
  typeof postgres | typeof sqlite,
  "cycles" | "cycleResults" | "issues" | "projects" | "states"
>;

/** Share the cycle query rules with each engine's native column codecs. */
export function cycleQueries(tables: CycleTables, organisationId: string) {
  const { cycles, cycleResults, issues, projects, states } = tables;
  const projectScope = (projectId: string) =>
    and(eq(cycles.organisationId, organisationId), eq(cycles.projectId, projectId));
  const cycleInProject = (projectId: string, cycleId: string) =>
    and(projectScope(projectId), eq(cycles.id, cycleId));
  const project = (id: string) =>
    and(eq(projects.organisationId, organisationId), eq(projects.id, id));
  const issueScope = (cycleId: string) =>
    and(eq(issues.organisationId, organisationId), eq(issues.cycleId, cycleId));
  const resultScope = (cycleId: string) =>
    and(eq(cycleResults.organisationId, organisationId), eq(cycleResults.cycleId, cycleId));
  return {
    cycle: (id: string) => and(eq(cycles.organisationId, organisationId), eq(cycles.id, id)),
    projectCycles: projectScope,
    project,
    issues: (ids: readonly string[], identifiers: readonly string[]) =>
      and(
        eq(issues.organisationId, organisationId),
        or(inArray(issues.id, ids), inArray(issues.identifier, identifiers)),
      ),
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
    redateCycle: (projectId: string, cycleId: string, dates: CycleDates) => sql`
      update ${cycles} set ${sql.identifier(cycles.startDate.name)} = ${sql.param(dates.startDate, cycles.startDate)},
        ${sql.identifier(cycles.endDate.name)} = ${sql.param(dates.endDate, cycles.endDate)}
      where ${cycleInProject(projectId, cycleId)}
    `,
    startCycle: (projectId: string, cycleId: string) => sql`
      update ${cycles} set ${sql.identifier(cycles.state.name)} = 'current'
      where ${cycleInProject(projectId, cycleId)}
    `,
    finishCycle: (projectId: string, cycleId: string, finish: CycleFinish) => sql`
      update ${cycles} set ${sql.identifier(cycles.state.name)} = 'closed',
        ${sql.identifier(cycles.finishedAt.name)} = ${sql.param(finish.finishedAt, cycles.finishedAt)},
        ${sql.identifier(cycles.finishedEarly.name)} = ${sql.param(finish.early, cycles.finishedEarly)},
        ${sql.identifier(cycles.carriedToNumber.name)} = ${sql.param(finish.carriedToNumber, cycles.carriedToNumber)}
      where ${cycleInProject(projectId, cycleId)}
    `,
    deleteCycle: (projectId: string, cycleId: string) =>
      sql`delete from ${cycles} where ${cycleInProject(projectId, cycleId)}`,
    setLastCycleNumber: (projectId: string, number: number) => sql`
      update ${projects} set ${sql.identifier(projects.lastCycleNumber.name)} = ${sql.param(number, projects.lastCycleNumber)}
      where ${project(projectId)}
    `,
  };
}

export function resolveCycleIssues<E, F>(
  references: readonly string[],
  readAliases: (
    identifiers: string[],
  ) => Effect.Effect<readonly { identifier: string; issueId: string }[], E>,
  readIssues: (ids: string[], identifiers: string[]) => Effect.Effect<readonly IssueRow[], F>,
) {
  return Effect.gen(function* () {
    const ids = new Set<string>();
    const identifiers = new Set<string>();
    for (const reference of references) {
      if (isUuid(reference)) ids.add(reference.toLowerCase());
      else identifiers.add(reference.toUpperCase());
    }
    const aliases = new Map(
      (identifiers.size ? yield* readAliases([...identifiers]) : []).map(
        ({ identifier, issueId }) => [identifier, issueId],
      ),
    );
    for (const [identifier, issueId] of aliases) {
      identifiers.delete(identifier);
      ids.add(issueId);
    }
    const rows = yield* readIssues([...ids], [...identifiers]);
    const byId = new Map(rows.map((issue) => [issue.id, issue]));
    const byIdentifier = new Map(rows.map((issue) => [issue.identifier, issue]));
    return references.map((reference) => {
      if (isUuid(reference)) return byId.get(reference.toLowerCase());
      const identifier = reference.toUpperCase();
      const alias = aliases.get(identifier);
      return alias ? byId.get(alias) : byIdentifier.get(identifier);
    });
  });
}

export const cycleAssignmentActivity = (member: Member, issue: IssueRow, cycleId: string | null) =>
  issueActivityInput(member, issue.id, "issue.changed", {
    fields: ["cycleId"],
    previousCycleId: issue.cycleId,
    cycleId,
  });
