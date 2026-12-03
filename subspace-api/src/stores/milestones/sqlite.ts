import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { MilestoneReads, MilestoneStore } from "./contract";
import { milestoneQueries } from "./query";
import {
  changeMilestoneWith,
  createMilestoneWith,
  listMilestonesWith,
  type MilestoneCreate,
  type MilestoneListQuery,
  type MilestoneWrite,
} from "./policy";

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const queries = milestoneQueries({
  milestones: sqlite.milestones,
  issues: sqlite.issues,
  states: sqlite.states,
});

const scope = (organisationId: string, projectId: string) =>
  queries.scope(canonical(organisationId), canonical(projectId));

const milestone = (organisationId: string, projectId: string, id: string) =>
  queries.milestone(canonical(organisationId), canonical(projectId), canonical(id));

/** The reads a milestone list and every write's preconditions make, inside the caller's transaction. */
export function milestoneReadsSqlite(tx: SqliteIssueTransaction): MilestoneReads {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisationId), reference, policy),
    listRows: (organisationId, projectId, milestoneId) =>
      tx
        .select()
        .from(sqlite.milestones)
        .where(
          queries.listRows(
            canonical(organisationId),
            canonical(projectId),
            milestoneId ? canonical(milestoneId) : undefined,
          ),
        ),
    orderedRows: (organisationId, projectId) =>
      tx
        .select()
        .from(sqlite.milestones)
        .where(scope(organisationId, projectId))
        .orderBy(...queries.order),
    people: (organisationId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.organisationId, canonical(organisationId))),
    progress: (organisationId, projectId, ids) =>
      tx
        .select(queries.progress.select)
        .from(sqlite.issues)
        .innerJoin(sqlite.states, queries.progress.join)
        .where(
          queries.progress.where(
            canonical(organisationId),
            canonical(projectId),
            ids.map(canonical),
          ),
        )
        .groupBy(queries.progress.groupBy)
        .pipe(
          Effect.map(
            (rows) =>
              new Map(rows.map(({ milestoneId, total, done }) => [milestoneId!, { total, done }])),
          ),
        ),
    mentionPeople: (member, ids) => mentionPeopleSqlite(tx, canonical(member.organisationId), ids),
  };
}

/**
 * The milestone writes and their activity, inside one SQLite write transaction. Activity goes
 * through `append`, which records the audit, inbox and live rows in that transaction and publishes
 * after it commits.
 */
export function milestonesSqlite(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
): MilestoneStore {
  return {
    ...milestoneReadsSqlite(tx),
    insert: (organisationId, projectId, fields) =>
      tx
        .insert(sqlite.milestones)
        .values({
          ...fields,
          organisationId: canonical(organisationId),
          projectId: canonical(projectId),
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    renumber: (organisationId, projectId, id, sortOrder) =>
      tx
        .update(sqlite.milestones)
        .set({
          sortOrder,
          version: sql`${sqlite.milestones.version} + 1`,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    update: (organisationId, projectId, id, change) =>
      tx
        .update(sqlite.milestones)
        .set({
          ...change,
          completedById:
            change.completedById == null ? change.completedById : canonical(change.completedById),
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(milestone(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    swapSortOrder: (organisationId, projectId, id, sortOrder, version) =>
      tx
        .update(sqlite.milestones)
        .set({ sortOrder, version, updatedAt: sqlite.epochMilliseconds })
        .where(milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    clearIssues: (organisationId, projectId, milestoneId) =>
      tx
        .update(sqlite.issues)
        .set({
          milestoneId: null,
          version: sql`${sqlite.issues.version} + 1`,
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(
          and(
            eq(sqlite.issues.organisationId, canonical(organisationId)),
            eq(sqlite.issues.projectId, canonical(projectId)),
            eq(sqlite.issues.milestoneId, canonical(milestoneId)),
          ),
        )
        .returning({ id: sqlite.issues.id }),
    remove: (organisationId, projectId, id) =>
      tx
        .delete(sqlite.milestones)
        .where(milestone(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditSqlite(tx, member, fields),
  };
}

export function listMilestonesSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: MilestoneListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => listMilestonesWith(milestoneReadsSqlite(tx), member, reference, query)),
  );
}

export function createMilestoneSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: MilestoneCreate,
) {
  return activity.withIssueActivity((tx, append) =>
    createMilestoneWith(milestonesSqlite(tx, append), member, reference, input),
  );
}

export function changeMilestoneSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  id: string,
  input: MilestoneWrite,
) {
  return activity.withIssueActivity((tx, append) =>
    changeMilestoneWith(milestonesSqlite(tx, append), member, reference, id, input),
  );
}
