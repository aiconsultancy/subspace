import { and, eq, gte, inArray, isNotNull, lte, notInArray } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase } from "../../db/sqlite";
import { auditLogs } from "../../db/sqlite-schema";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";
import {
  auditInput,
  type AuditActor,
  type AuditFields,
  type AuditFilter,
  type AuditStore,
} from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

/** Records one explicitly audited action in the caller's SQLite transaction. */
export function recordAuditSqlite(tx: SqliteTransaction, actor: AuditActor, fields: AuditFields) {
  return tx.insert(auditLogs).values(auditInput(actor, fields));
}

/** The SQLite audit predicates, matching the PostgreSQL visibility and filter rules. */
export function selectAuditSqlite(db: SqliteDatabase, filter: AuditFilter) {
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
            ? inArray(auditLogs.projectId, readableProjectIdsSqlite(db, filter, filter.policy))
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

/** The SQLite storage behind the shared audit read policy. */
export function sqliteAuditStore(db: SqliteDatabase): AuditStore {
  return {
    scope: (member) => sqliteInitiativeAuthorisation(db).scoped(member),
    lookupProject: (organisationId, reference) =>
      lookupProjectSqlite(db, organisationId, reference).pipe(
        Effect.map((row) =>
          row ? { id: row.project.id, initiativeId: row.project.initiativeId } : null,
        ),
      ),
    select: (filter) => selectAuditSqlite(db, filter),
    workReferences: sqliteWorkReferenceStore(db),
  };
}
