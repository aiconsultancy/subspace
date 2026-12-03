import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { requireScopedAdmin } from "../../initiative-policy";
import { labels, projects } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import type { LabelChanges, LabelInventory } from "./policy";

const scope = (organisationId: string, id: string) =>
  and(eq(labels.organisationId, organisationId), eq(labels.id, id));

export function labelInventoryPostgres(
  db: Pick<EffectPgDatabase, "select" | "insert">,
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

export function labelChangesPostgres(tx: EffectPgDatabase): LabelChanges {
  return {
    requireAdmin: (member) => requireScopedAdmin(tx, member),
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
            sql`${labels.id} <> ${id}`,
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
    audit: (member, fields) => recordAuditPostgres(tx, member, fields),
  };
}
