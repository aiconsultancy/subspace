import { and, eq, ne } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { labels, projects } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { LabelChanges, LabelInventory } from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const scope = (organisationId: string, id: string) =>
  and(eq(labels.organisationId, organisationId), eq(labels.id, id.toLowerCase()));

export function labelInventorySqlite(
  db: Pick<SqliteDatabase, "select" | "insert">,
): LabelInventory {
  return {
    list: (organisationId, includeArchived) =>
      db
        .select()
        .from(labels)
        .where(
          and(
            eq(labels.organisationId, organisationId),
            includeArchived ? undefined : eq(labels.state, "active"),
          ),
        ),
    create: (organisationId, fields) =>
      db
        .insert(labels)
        .values({ ...fields, organisationId })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.map(([row]) => row)),
  };
}

export function labelChangesSqlite(tx: SqliteTransaction): LabelChanges {
  return {
    requireAdmin: (member) => sqliteInitiativeAuthorisation(tx).requireAdmin(member),
    find: (organisationId, id) =>
      tx
        .select()
        .from(labels)
        .where(scope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    hasFrontendPolicy: (organisationId) =>
      tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            eq(projects.organisationId, organisationId),
            eq(projects.requireFrontendDesignApproval, true),
          ),
        )
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    nameTaken: (organisationId, id, name) =>
      tx
        .select({ id: labels.id })
        .from(labels)
        .where(
          and(
            eq(labels.organisationId, organisationId),
            eq(labels.name, name),
            ne(labels.id, id.toLowerCase()),
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    save: (organisationId, id, input) =>
      tx
        .update(labels)
        .set(input)
        .where(scope(organisationId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    audit: (member, fields) => recordAuditSqlite(tx, member, fields),
  };
}
