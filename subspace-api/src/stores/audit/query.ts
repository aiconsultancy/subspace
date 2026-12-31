import {
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  notInArray,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { AuditFilter, AuditStore } from "./contract";

type AuditColumns = Pick<
  typeof postgres.auditLogs | typeof sqlite.auditLogs,
  | "id"
  | "organisationId"
  | "projectId"
  | "action"
  | "entityType"
  | "entityId"
  | "actorId"
  | "occurredAt"
>;

export type AuditReadPlan = {
  readonly where: SQL | undefined;
  readonly orderBy: readonly [SQL, SQL];
  readonly limit: number | undefined;
};

/** Share the query predicates; the native columns still encode parameters for their own engine. */
export function auditSelection(
  logs: AuditColumns,
  read: (plan: AuditReadPlan) => ReturnType<AuditStore["select"]>,
  readableProjects: (filter: AuditFilter, policy: InitiativePolicy) => SQLWrapper,
  milliseconds = sql`${logs.occurredAt}`,
): AuditStore["select"] {
  return (filter) => {
    const after = filter.after;
    const afterTime = after ? sql.param(after.createdAt, logs.occurredAt) : undefined;
    return read({
      where: and(
        eq(logs.organisationId, filter.organisationId),
        filter.agentVisibleOnly ? isNotNull(logs.projectId) : undefined,
        filter.hiddenActions.length
          ? notInArray(logs.action, [...filter.hiddenActions])
          : undefined,
        filter.projectId
          ? eq(logs.projectId, filter.projectId)
          : filter.policy
            ? inArray(logs.projectId, readableProjects(filter, filter.policy))
            : undefined,
        filter.entityType ? eq(logs.entityType, filter.entityType) : undefined,
        filter.entityId ? eq(logs.entityId, filter.entityId) : undefined,
        filter.action?.length ? inArray(logs.action, [...filter.action]) : undefined,
        filter.actorId ? eq(logs.actorId, filter.actorId) : undefined,
        filter.from ? gte(logs.occurredAt, filter.from) : undefined,
        filter.to ? lte(logs.occurredAt, filter.to) : undefined,
        after && afterTime
          ? or(
              lt(milliseconds, afterTime),
              and(eq(milliseconds, afterTime), (after.legacy ? gt : lt)(logs.id, after.id)),
            )
          : undefined,
      ),
      orderBy: [desc(milliseconds), desc(logs.id)],
      limit: filter.limit,
    });
  };
}
