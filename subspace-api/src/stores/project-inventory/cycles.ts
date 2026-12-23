import { and, asc, desc, eq, gt, lt, or, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { PlanningAnchor } from "../planning-page";

export type CycleFilter = {
  projectId: string | undefined;
  state: typeof postgres.cycles.$inferSelect.state | undefined;
  number: number | undefined;
  after: PlanningAnchor | undefined;
  limit: number;
};

/** Unfiltered callers keep the original start-date order. State lists use numbered windows. */
export function cycleQuery(
  cycles: typeof postgres.cycles | typeof sqlite.cycles,
  org: string,
  visible: SQL | undefined,
  { projectId, state, number, after }: CycleFilter,
) {
  const column = state ? cycles.number : cycles.startDate;
  const descending = state === "current" || state === "closed";
  const beyond = descending ? lt : gt;
  return {
    where: and(
      eq(cycles.organisationId, org),
      visible,
      projectId ? eq(cycles.projectId, projectId) : undefined,
      state ? eq(cycles.state, state) : undefined,
      number !== undefined ? eq(cycles.number, number) : undefined,
      after && after.value !== null
        ? or(beyond(column, after.value), and(eq(column, after.value), gt(cycles.id, after.id)))
        : undefined,
    ),
    order: descending ? desc(column) : asc(column),
  };
}
