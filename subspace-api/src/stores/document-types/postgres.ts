import { and, eq, ne, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockOrganisation } from "../../organisation-lock";
import { projectDocumentTypes as types } from "../../schema";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import type { DocumentTypeEdits, DocumentTypeLookup, DocumentTypeStore } from "./contract";

const scope = (organisationId: string, id: string) =>
  and(eq(types.organisationId, organisationId), eq(types.id, id));

export function lookupDocumentTypePostgres(db: EffectPgDatabase): DocumentTypeLookup {
  return (organisationId, id) =>
    db
      .select()
      .from(types)
      .where(scope(organisationId, id))
      .for("share")
      .pipe(Effect.map(([row]) => row));
}

function edits(tx: EffectPgDatabase): DocumentTypeEdits {
  return {
    find: (organisationId, id) =>
      tx
        .select()
        .from(types)
        .where(scope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    nameTaken: (organisationId, name, except) =>
      tx
        .select({ id: types.id })
        .from(types)
        .where(
          and(
            eq(types.organisationId, organisationId),
            sql`lower(${types.name}) = lower(${name})`,
            except ? ne(types.id, except) : undefined,
          ),
        )
        .pipe(Effect.map((rows) => rows.length > 0)),
    create: (organisationId, name) =>
      tx
        .insert(types)
        .values({ organisationId, name })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    update: (organisationId, id, values) =>
      tx
        .update(types)
        .set(values)
        .where(scope(organisationId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    requireScopedAdmin: (member) => postgresInitiativeAuthorisation(tx).requireAdmin(member),
  };
}

export function documentTypeStorePostgres(db: EffectPgDatabase): DocumentTypeStore {
  return {
    list: (organisationId, includeRetired) =>
      db
        .select()
        .from(types)
        .where(
          and(
            eq(types.organisationId, organisationId),
            includeRetired ? undefined : eq(types.isActive, true),
          ),
        ),
    scope: (member) => postgresInitiativeAuthorisation(db).scoped(member),
    transaction: (work, organisationId) =>
      db.transaction((tx) => Effect.andThen(lockOrganisation(tx, organisationId), work(edits(tx)))),
  };
}
