import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  lte,
  notInArray,
  type SQL,
  type SQLWrapper,
} from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { AuditFilter, AuditStore } from "./contract";

type AuditColumns = Pick<
  typeof postgres.auditLogs | typeof sqlite.auditLogs,
  "organisationId" | "projectId" | "action" | "entityType" | "entityId" | "actorId" | "occurredAt"
>;

/** Share the query predicates; the native columns still encode parameters for their own engine. */
export function auditSelection(
  logs: AuditColumns,
  read: (where: SQL | undefined) => ReturnType<AuditStore["select"]>,
  readableProjects: (filter: AuditFilter, policy: InitiativePolicy) => SQLWrapper,
): AuditStore["select"] {
  return (filter) =>
    read(
      and(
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
      ),
    );
}
