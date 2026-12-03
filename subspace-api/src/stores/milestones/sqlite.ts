import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
} from "../issue-activity/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { MilestoneReads, MilestoneStore } from "./contract";
import {
  changeMilestoneWith,
  createMilestoneWith,
  listMilestonesWith,
  type MilestoneCreate,
  type MilestoneListQuery,
  type MilestoneWrite,
} from "./policy";

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const scope = (organisationId: string, projectId: string) =>
  and(
    eq(sqlite.milestones.organisationId, canonical(organisationId)),
    eq(sqlite.milestones.projectId, canonical(projectId)),
  );

const milestone = (organisationId: string, projectId: string, id: string) =>
  and(scope(organisationId, projectId), eq(sqlite.milestones.id, canonical(id)));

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
          and(
            scope(organisationId, projectId),
            milestoneId ? eq(sqlite.milestones.id, canonical(milestoneId)) : undefined,
          ),
        ),
    orderedRows: (organisationId, projectId) =>
      tx
        .select()
        .from(sqlite.milestones)
        .where(scope(organisationId, projectId))
        .orderBy(sqlite.milestones.sortOrder, sqlite.milestones.id),
    people: (organisationId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.organisationId, canonical(organisationId))),
    progress: (organisationId, projectId, ids) =>
      tx
        .select({
          milestoneId: sqlite.issues.milestoneId,
          total: sql<number>`count(*) filter (where ${sqlite.states.type} not in ('canceled', 'duplicate'))`,
          done: sql<number>`count(*) filter (where ${sqlite.states.type} = 'completed')`,
        })
        .from(sqlite.issues)
        .innerJoin(
          sqlite.states,
          and(
            eq(sqlite.issues.organisationId, sqlite.states.organisationId),
            eq(sqlite.issues.projectId, sqlite.states.projectId),
            eq(sqlite.issues.stateId, sqlite.states.id),
          ),
        )
        .where(
          and(
            eq(sqlite.issues.organisationId, canonical(organisationId)),
            eq(sqlite.issues.projectId, canonical(projectId)),
            isNotNull(sqlite.issues.milestoneId),
            inArray(sqlite.issues.milestoneId, ids.map(canonical)),
            isNull(sqlite.issues.archivedAt),
          ),
        )
        .groupBy(sqlite.issues.milestoneId)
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
  append: AppendActivity,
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
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input: MilestoneCreate,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    createMilestoneWith(milestonesSqlite(tx, append), member, reference, input),
  );
}

export function changeMilestoneSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  id: string,
  input: MilestoneWrite,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    changeMilestoneWith(milestonesSqlite(tx, append), member, reference, id, input),
  );
}
