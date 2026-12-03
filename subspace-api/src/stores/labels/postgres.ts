import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { requireScopedAdmin } from "../../initiative-policy";
import { labels, projects } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import type { LabelChanges, LabelInventory } from "./policy";
import { labelQueries } from "./query";

const queries = labelQueries({ labels, projects });

export function labelInventoryPostgres(
  db: Pick<EffectPgDatabase, "select" | "insert">,
): LabelInventory {
  return {
    list: (organisationId, includeArchived) =>
      db.select().from(labels).where(queries.list(organisationId, includeArchived)),
    create: (organisationId, fields) =>
      db
        .insert(labels)
        .values({ ...fields, organisationId })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.map(([row]) => row)),
  };
}

export function labelChangesPostgres(tx: EffectPgDatabase): LabelChanges {
  return {
    requireAdmin: (member) => requireScopedAdmin(tx, member),
    find: (organisationId, id) =>
      tx
        .select()
        .from(labels)
        .where(queries.scope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    hasFrontendPolicy: (organisationId) =>
      tx
        .select({ id: projects.id })
        .from(projects)
        .where(queries.requiresFrontendApproval(organisationId))
        .limit(1)
        .pipe(Effect.map((rows) => rows.length > 0)),
    nameTaken: (organisationId, id, name) =>
      tx
        .select({ id: labels.id })
        .from(labels)
        .where(queries.nameTaken(organisationId, id, name))
        .pipe(Effect.map((rows) => rows.length > 0)),
    save: (organisationId, id, input) =>
      tx
        .update(labels)
        .set(input)
        .where(queries.scope(organisationId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    audit: (member, fields) => recordAuditPostgres(tx, member, fields),
  };
}
