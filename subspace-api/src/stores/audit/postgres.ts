import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { readableProjectIds, scopedInitiativePolicy } from "../../initiative-policy";
import { auditLogs } from "../../schema";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import { postgresWorkReferenceStore } from "../work-references/postgres";
import { auditInput, type AuditActor, type AuditFields, type AuditStore } from "./contract";
import { auditSelection } from "./query";

/** Records one explicitly audited action in the caller's PostgreSQL transaction. */
export function recordAuditPostgres(db: EffectPgDatabase, actor: AuditActor, fields: AuditFields) {
  return db.insert(auditLogs).values(auditInput(actor, fields));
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
      readableProjectIds,
      sql`date_trunc('milliseconds', ${auditLogs.occurredAt})`,
    ),
    workReferences: postgresWorkReferenceStore(db),
  };
}
