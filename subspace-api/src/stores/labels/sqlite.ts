import { sqliteRawLiteralSearch } from "../../db/literal-search";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { labels, projects } from "../../db/sqlite-schema";
import { recordAuditSqlite } from "../audit/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { LabelChanges, LabelInventory } from "./policy";
import { labelQueries } from "./query";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const queries = labelQueries({ labels, projects });

export function labelInventorySqlite(
  db: Pick<SqliteDatabase, "select" | "insert">,
): LabelInventory {
  return {
    list: (organisationId, state, q) =>
      db
        .select()
        .from(labels)
        .where(
          queries.list(
            organisationId,
            state,
            q ? sqliteRawLiteralSearch(q)(labels.name) : undefined,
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
        .where(queries.scope(organisationId, canonical(id)))
        .pipe(Effect.map(([row]) => row)),
    hasFrontendPolicy: (organisationId) =>
      tx.all(queries.hasFrontendPolicy(organisationId)).pipe(Effect.map((rows) => rows.length > 0)),
    nameTaken: (organisationId, id, name) =>
      tx
        .all(queries.nameTaken(organisationId, canonical(id), name))
        .pipe(Effect.map((rows) => rows.length > 0)),
    save: (organisationId, id, input) =>
      tx
        .update(labels)
        .set(input)
        .where(queries.scope(organisationId, canonical(id)))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    audit: (member, fields) => recordAuditSqlite(tx, member, fields),
  };
}
