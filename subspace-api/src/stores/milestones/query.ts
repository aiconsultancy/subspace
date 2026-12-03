import { and, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";

type MilestoneTables = Pick<typeof postgres | typeof sqlite, "milestones" | "issues" | "states">;

/** Share the milestone predicates; the native store passes ids already in its canonical form. */
export function milestoneQueries<T extends MilestoneTables>(tables: T) {
  const { milestones, issues, states } = tables;
  const scope = (organisationId: string, projectId: string) =>
    and(eq(milestones.organisationId, organisationId), eq(milestones.projectId, projectId));
  const select: {
    readonly milestoneId: T["issues"]["milestoneId"];
    readonly total: SQL<number>;
    readonly done: SQL<number>;
  } = {
    milestoneId: issues.milestoneId,
    total: sql<number>`count(*) filter (where ${states.type} not in ('canceled', 'duplicate'))`,
    done: sql<number>`count(*) filter (where ${states.type} = 'completed')`,
  };
  const groupBy: T["issues"]["milestoneId"] = issues.milestoneId;
  const order: [T["milestones"]["sortOrder"], T["milestones"]["id"]] = [
    milestones.sortOrder,
    milestones.id,
  ];
  return {
    scope,
    milestone: (organisationId: string, projectId: string, id: string) =>
      and(scope(organisationId, projectId), eq(milestones.id, id)),
    listRows: (organisationId: string, projectId: string, milestoneId: string | undefined) =>
      and(
        scope(organisationId, projectId),
        milestoneId ? eq(milestones.id, milestoneId) : undefined,
      ),
    order,
    progress: {
      select,
      join: and(
        eq(issues.organisationId, states.organisationId),
        eq(issues.projectId, states.projectId),
        eq(issues.stateId, states.id),
      ),
      where: (organisationId: string, projectId: string, ids: readonly string[]) =>
        and(
          eq(issues.organisationId, organisationId),
          eq(issues.projectId, projectId),
          isNotNull(issues.milestoneId),
          inArray(issues.milestoneId, [...ids]),
          isNull(issues.archivedAt),
        ),
      groupBy,
    },
  };
}
