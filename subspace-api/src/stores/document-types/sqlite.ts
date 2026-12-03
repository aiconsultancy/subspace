import { and, eq, ne } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { sqliteComparisonKey } from "../../db/sqlite-lowercase";
import { projectDocumentTypes as types } from "../../db/sqlite-schema";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type { DocumentTypeEdits, DocumentTypeLookup, DocumentTypeStore } from "./contract";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
const fields = {
  id: types.id,
  organisationId: types.organisationId,
  name: types.name,
  isActive: types.isActive,
  version: types.version,
};
const scope = (organisationId: string, id: string) =>
  and(eq(types.organisationId, organisationId), eq(types.id, id.toLowerCase()));

export function lookupDocumentTypeSqlite(db: Pick<SqliteDatabase, "select">): DocumentTypeLookup {
  return (organisationId, id) =>
    db
      .select(fields)
      .from(types)
      .where(scope(organisationId, id))
      .pipe(Effect.map(([row]) => row));
}

function edits(tx: SqliteTransaction): DocumentTypeEdits {
  return {
    find: lookupDocumentTypeSqlite(tx),
    nameTaken: (organisationId, name, except) =>
      tx
        .select({ id: types.id })
        .from(types)
        .where(
          and(
            eq(types.organisationId, organisationId),
            eq(types.nameKey, sqliteComparisonKey(name)),
            except ? ne(types.id, except.toLowerCase()) : undefined,
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    create: (organisationId, name) =>
      tx
        .insert(types)
        .values({ organisationId, name, nameKey: sqliteComparisonKey(name) })
        .returning(fields)
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, id, values) =>
      tx
        .update(types)
        .set({
          ...values,
          nameKey: values.name === undefined ? undefined : sqliteComparisonKey(values.name),
        })
        .where(scope(organisationId, id))
        .returning(fields)
        .pipe(Effect.map(([row]) => row)),
    requireScopedAdmin: (member) => sqliteInitiativeAuthorisation(tx).requireAdmin(member),
  };
}

export function documentTypeStoreSqlite(db: SqliteDatabase): DocumentTypeStore {
  return {
    list: (organisationId, includeRetired) =>
      db
        .select(fields)
        .from(types)
        .where(
          and(
            eq(types.organisationId, organisationId),
            includeRetired ? undefined : eq(types.isActive, true),
          ),
        ),
    scope: (member) => sqliteInitiativeAuthorisation(db).scoped(member),
    transaction: (work) => db.transaction((tx) => work(edits(tx))),
  };
}
