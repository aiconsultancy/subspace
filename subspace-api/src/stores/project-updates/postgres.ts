import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { mentionPeople } from "../../mentions";
import { projects, projectUpdates, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { ProjectUpdateStore } from "./contract";

const scope = (organisationId: string, projectId: string, id?: string) =>
  and(
    eq(projectUpdates.organisationId, organisationId),
    eq(projectUpdates.projectId, projectId),
    id ? eq(projectUpdates.id, id) : undefined,
  );

export function projectUpdatesPostgres(db: EffectPgDatabase): ProjectUpdateStore {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectPostgres(db, organisation, reference, policy),
    updates: (organisationId, projectId) =>
      db
        .select({ row: projectUpdates, author: users })
        .from(projectUpdates)
        .innerJoin(
          users,
          and(eq(users.organisationId, organisationId), eq(users.id, projectUpdates.authorId)),
        )
        .where(scope(organisationId, projectId)),
    mentionPeople: (member, ids) => mentionPeople(db, member, ids),
    insert: (organisationId, projectId, authorId, fields) =>
      db
        .insert(projectUpdates)
        .values({ organisationId, projectId, authorId, body: fields.body, health: fields.health })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    save: (organisationId, projectId, id, change) =>
      db
        .update(projectUpdates)
        .set({
          body: change.body,
          health: change.health,
          version: change.version,
          updatedAt: sql`now()`,
          editedAt: sql`now()`,
        })
        .where(scope(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, projectId, id) =>
      db
        .delete(projectUpdates)
        .where(scope(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    setProjectHealth: (organisationId, projectId, health) =>
      db
        .update(projects)
        .set({ health })
        .where(and(eq(projects.organisationId, organisationId), eq(projects.id, projectId)))
        .pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditPostgres(db, member, fields),
  };
}
