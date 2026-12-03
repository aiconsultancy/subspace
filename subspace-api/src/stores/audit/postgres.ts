import { and, eq, gte, inArray, isNotNull, lte, notInArray } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { readableProjectIds, scopedInitiativePolicy } from "../../initiative-policy";
import { auditLogs } from "../../schema";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { postgresWorkReferenceStore } from "../work-references/postgres";
import {
  auditInput,
  type AuditActor,
  type AuditFields,
  type AuditFilter,
  type AuditStore,
} from "./contract";

/** Records one explicitly audited action in the caller's PostgreSQL transaction. */
export function recordAuditPostgres(db: EffectPgDatabase, actor: AuditActor, fields: AuditFields) {
  return db.insert(auditLogs).values(auditInput(actor, fields));
}

/** The PostgreSQL audit predicates, including agent visibility and project scoping. */
export function selectAuditPostgres(db: EffectPgDatabase, filter: AuditFilter) {
  return db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.organisationId, filter.organisationId),
        filter.agentVisibleOnly ? isNotNull(auditLogs.projectId) : undefined,
        filter.hiddenActions.length
          ? notInArray(auditLogs.action, [...filter.hiddenActions])
          : undefined,
        filter.projectId
          ? eq(auditLogs.projectId, filter.projectId)
          : filter.policy
            ? inArray(auditLogs.projectId, readableProjectIds(db, filter, filter.policy))
            : undefined,
        filter.entityType ? eq(auditLogs.entityType, filter.entityType) : undefined,
        filter.entityId ? eq(auditLogs.entityId, filter.entityId) : undefined,
        filter.action?.length ? inArray(auditLogs.action, [...filter.action]) : undefined,
        filter.actorId ? eq(auditLogs.actorId, filter.actorId) : undefined,
        filter.from ? gte(auditLogs.occurredAt, filter.from) : undefined,
        filter.to ? lte(auditLogs.occurredAt, filter.to) : undefined,
      ),
    );
}

/** The PostgreSQL storage behind the shared audit read policy. */
export function postgresAuditStore(db: EffectPgDatabase): AuditStore {
  return {
    scope: (member) => scopedInitiativePolicy(db, member),
    lookupProject: (organisationId, reference) =>
      lookupProjectPostgres(db, organisationId, reference).pipe(
        Effect.map((row) =>
          row ? { id: row.project.id, initiativeId: row.project.initiativeId } : null,
        ),
      ),
    select: (filter) => selectAuditPostgres(db, filter),
    workReferences: postgresWorkReferenceStore(db),
  };
}
