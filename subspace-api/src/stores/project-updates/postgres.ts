import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { mentionPeople } from "../../mentions";
import { projects, projectUpdates, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { ProjectUpdateStore } from "./contract";
import { projectUpdateEditValues, projectUpdateQueries } from "./query";

const query = projectUpdateQueries(
  projectUpdates,
  projects,
  users,
  sql`date_trunc('milliseconds', ${projectUpdates.createdAt})`,
);

export function projectUpdatesPostgres(db: EffectPgDatabase): ProjectUpdateStore {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectPostgres(db, organisation, reference, policy),
    updates: (organisationId, projectId, page) => {
      const base = db
        .select({ row: projectUpdates, author: users })
        .from(projectUpdates)
        .innerJoin(users, query.authorJoin(organisationId))
        .where(query.listWhere(organisationId, projectId, page))
        .orderBy(...query.order);
      return page?.limit === undefined ? base : base.limit(page.limit);
    },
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
        .set(projectUpdateEditValues(change, sql`now()`))
        .where(query.row(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, projectId, id) =>
      db.execute(query.remove(organisationId, projectId, id), "objects").pipe(Effect.asVoid),
    setProjectHealth: (organisationId, projectId, health) =>
      db
        .execute(query.setProjectHealth(organisationId, projectId, health), "objects")
        .pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditPostgres(db, member, fields),
  };
}
