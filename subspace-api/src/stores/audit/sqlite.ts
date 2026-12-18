import { Effect } from "effect";
import { type SqliteDatabase } from "../../db/sqlite";
import { auditLogs } from "../../db/sqlite-schema";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import { sqliteWorkReferenceStore } from "../work-references/sqlite";
import { auditInput, type AuditActor, type AuditFields, type AuditStore } from "./contract";
import { auditSelection } from "./query";

/** Records one explicitly audited action in the caller's SQLite transaction. */
export function recordAuditSqlite(
  tx: Pick<SqliteDatabase, "insert">,
  actor: AuditActor,
  fields: AuditFields,
) {
  return tx.insert(auditLogs).values(auditInput(actor, fields));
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
    select: auditSelection(
      auditLogs,
      ({ where, orderBy, limit }) => {
        const base = db
          .select()
          .from(auditLogs)
          .where(where)
          .orderBy(...orderBy);
        return limit === undefined ? base : base.limit(limit);
      },
      readableProjectIdsSqlite,
    ),
    workReferences: sqliteWorkReferenceStore(db),
  };
}
