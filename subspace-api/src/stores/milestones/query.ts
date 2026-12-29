import { and, eq, gt, gte, lte, or, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { MilestoneFilter, MilestoneProgress as Progress } from "./contract";

type MilestoneTables = Pick<typeof postgres | typeof sqlite, "milestones" | "issues" | "states">;

export type MilestoneProgress = Progress & { milestoneId: string };

export const milestoneProgress = (rows: readonly MilestoneProgress[]) =>
  new Map(rows.map(({ milestoneId, ...progress }) => [milestoneId, progress]));

/** The native store passes ids already in its canonical form. */
export function milestoneQueries<T extends MilestoneTables>(tables: T) {
  const { milestones, issues, states } = tables;
  const scope = (organisationId: string, projectId: string) =>
    and(eq(milestones.organisationId, organisationId), eq(milestones.projectId, projectId));
  const order: [T["milestones"]["sortOrder"], T["milestones"]["id"]] = [
    milestones.sortOrder,
    milestones.id,
  ];
  const status: Pick<T["milestones"], "id" | "targetDate" | "completedAt"> = {
    id: milestones.id,
    targetDate: milestones.targetDate,
    completedAt: milestones.completedAt,
  };
  return {
    scope,
    status,
    page: (organisationId: string, projectId: string, filter: MilestoneFilter) => {
      const { id, targetDate, sortOrder } = milestones;
      const { after, byDate, from, through, milestoneId } = filter;
      const column = byDate ? targetDate : sortOrder;
      const continuation =
        after &&
        (after.value === null
          ? and(isNull(targetDate), gt(id, after.id))
          : or(
              gt(column, after.value),
              and(eq(column, after.value), gt(id, after.id)),
              byDate ? isNull(targetDate) : undefined,
            ));
      return {
        where: and(
          scope(organisationId, projectId),
          milestoneId ? eq(id, milestoneId) : undefined,
          from ? gte(targetDate, from) : undefined,
          through ? lte(targetDate, through) : undefined,
          continuation,
        ),
        order: byDate ? sql`${targetDate} asc nulls last` : sql`${sortOrder} asc`,
      };
    },
    milestone: (organisationId: string, projectId: string, id: string) =>
      and(scope(organisationId, projectId), eq(milestones.id, id)),
    listRows: (organisationId: string, projectId: string, milestoneId: string | undefined) =>
      and(
        scope(organisationId, projectId),
        milestoneId ? eq(milestones.id, milestoneId) : undefined,
      ),
    order,
    progress: (organisationId: string, projectId: string, ids: readonly string[]) =>
      sql`select ${issues.milestoneId} as "milestoneId",
        cast(count(*) filter (where ${states.type} not in ('canceled', 'duplicate')) as integer) as total,
        cast(count(*) filter (where ${states.type} = 'completed') as integer) as done,
        cast(count(*) filter (where ${states.type} = 'canceled') as integer) as canceled,
        cast(count(*) filter (where ${states.type} = 'duplicate') as integer) as duplicate
        from ${issues} inner join ${states} on ${and(
          eq(issues.organisationId, states.organisationId),
          eq(issues.projectId, states.projectId),
          eq(issues.stateId, states.id),
        )} where ${and(
          eq(issues.organisationId, organisationId),
          eq(issues.projectId, projectId),
          isNotNull(issues.milestoneId),
          inArray(issues.milestoneId, [...ids]),
          isNull(issues.archivedAt),
        )} group by ${issues.milestoneId}`,
    clearIssues: (organisationId: string, projectId: string, milestoneId: string, clock: SQL) =>
      sql`update ${issues} set milestone_id = null, version = ${issues.version} + 1,
        updated_at = ${clock}, last_activity_at = ${clock}
        where ${and(
          eq(issues.organisationId, organisationId),
          eq(issues.projectId, projectId),
          eq(issues.milestoneId, milestoneId),
        )} returning id`,
  };
}
