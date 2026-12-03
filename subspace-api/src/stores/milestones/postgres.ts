import { and, eq, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { mentionPeople } from "../../mentions";
import { issues, milestones, states, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { MilestoneStore } from "./contract";
import { milestoneQueries } from "./query";

const queries = milestoneQueries({ milestones, issues, states });

export function milestonesPostgres(db: EffectPgDatabase): MilestoneStore {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    listRows: (organisationId, projectId, milestoneId) =>
      db
        .select()
        .from(milestones)
        .where(queries.listRows(organisationId, projectId, milestoneId)),
    orderedRows: (organisationId, projectId) =>
      db
        .select()
        .from(milestones)
        .where(queries.scope(organisationId, projectId))
        .orderBy(...queries.order),
    people: (organisationId) =>
      db.select().from(users).where(eq(users.organisationId, organisationId)),
    progress: (organisationId, projectId, ids) =>
      db
        .select({
          milestoneId: queries.progress.select.milestoneId,
          total: sql<number>`${queries.progress.select.total}::int`,
          done: sql<number>`${queries.progress.select.done}::int`,
        })
        .from(issues)
        .innerJoin(states, queries.progress.join)
        .where(queries.progress.where(organisationId, projectId, ids))
        .groupBy(queries.progress.groupBy)
        .pipe(
          Effect.map(
            (rows) =>
              new Map(rows.map(({ milestoneId, total, done }) => [milestoneId!, { total, done }])),
          ),
        ),
    mentionPeople: (member, ids) => mentionPeople(db, member, [...ids]),
    insert: (organisationId, projectId, fields) =>
      db
        .insert(milestones)
        .values({ ...fields, organisationId, projectId })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    renumber: (organisationId, projectId, id, sortOrder) =>
      db
        .update(milestones)
        .set({
          sortOrder,
          version: sql`${milestones.version} + 1`,
          updatedAt: sql`now()`,
        })
        .where(queries.milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    update: (organisationId, projectId, id, change) =>
      db
        .update(milestones)
        .set({ ...change, updatedAt: sql`now()` })
        .where(queries.milestone(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    swapSortOrder: (organisationId, projectId, id, sortOrder, version) =>
      db
        .update(milestones)
        .set({ sortOrder, version, updatedAt: sql`now()` })
        .where(queries.milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    clearIssues: (organisationId, projectId, milestoneId) =>
      db
        .update(issues)
        .set({
          milestoneId: null,
          version: sql`${issues.version} + 1`,
          updatedAt: sql`now()`,
          lastActivityAt: sql`now()`,
        })
        .where(
          and(
            eq(issues.organisationId, organisationId),
            eq(issues.projectId, projectId),
            eq(issues.milestoneId, milestoneId),
          ),
        )
        .returning({ id: issues.id }),
    remove: (organisationId, projectId, id) =>
      db
        .delete(milestones)
        .where(queries.milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditPostgres(db, member, fields),
  };
}
