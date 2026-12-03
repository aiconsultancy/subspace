import { and, asc, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readProjectForWriteSqlite, readProjectSqlite } from "../../projects";
import { recordAuditSqlite } from "../audit/sqlite";
import { readableIssueIdsSqlite, sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { issueRowsByIdSqlite } from "../issue-summary/sqlite";
import { decodeSqliteProject } from "../project-lookup/sqlite";
import type { CycleReads, CycleStore } from "./contract";
import {
  addCycleIssuesWith,
  cycleDetailWith,
  type CycleListQuery,
  type CycleSettingsChange,
  listCycleResultsWith,
  listCycleTrackersWith,
  reconcileCyclesWith,
} from "./policy";
import { cycleQueries } from "./query";

/** The SQLite cycle reads for one member, on the caller's transaction so one call's reads share a snapshot. */
export function cycleReadsSqlite(tx: SqliteIssueTransaction, member: Member): CycleReads {
  const org = member.organisationId;
  const query = cycleQueries(sqlite, org);
  const scoped = () => sqliteInitiativeAuthorisation(tx).scoped(member);
  return {
    project: (reference) => readProjectSqlite(tx, member, reference),
    requireProjectWrite: (reference) => readProjectForWriteSqlite(tx, member, reference),
    cycle: (id) =>
      tx
        .select()
        .from(sqlite.cycles)
        .where(query.cycle(id))
        .pipe(Effect.map(([row]) => row)),
    projectCycles: (projectId) =>
      tx
        .select()
        .from(sqlite.cycles)
        .where(query.projectCycles(projectId))
        .orderBy(asc(sqlite.cycles.number)),
    cycleIssues: (cycleId) =>
      tx
        .select({ issue: sqlite.issues, state: sqlite.states })
        .from(sqlite.issues)
        .innerJoin(sqlite.states, query.issueStateJoin)
        .where(query.cycleIssues(cycleId)),
    enrolledIssues: (cycleId) =>
      tx.select().from(sqlite.issues).where(query.enrolledIssues(cycleId)),
    frozenIssues: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* tx
          .select({ issue: sqlite.issues, state: sqlite.cycleResults.stateType })
          .from(sqlite.cycleResults)
          .innerJoin(sqlite.issues, query.resultIssueJoin)
          .where(
            query.results(
              cycleId,
              policy
                ? inArray(sqlite.issues.id, readableIssueIdsSqlite(member, policy))
                : undefined,
            ),
          );
      }),
    results: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* tx
          .select()
          .from(sqlite.cycleResults)
          .where(
            query.results(
              cycleId,
              policy
                ? inArray(sqlite.cycleResults.issueId, readableIssueIdsSqlite(member, policy))
                : undefined,
            ),
          );
      }),
    issue: (reference) =>
      Effect.gen(function* () {
        const row = yield* lookupIssueSqlite(tx, org, reference);
        const policy = yield* scoped();
        if (!row || !policy) return row;
        const [visible] = yield* tx
          .select({ id: sqlite.issues.id })
          .from(sqlite.issues)
          .where(
            and(
              eq(sqlite.issues.id, row.id),
              inArray(sqlite.issues.id, readableIssueIdsSqlite(member, policy)),
            ),
          );
        return visible ? row : undefined;
      }),
    candidates: (ids, trackerIds) =>
      tx
        .select({ issue: sqlite.issues, state: sqlite.states, previous: sqlite.cycles })
        .from(sqlite.issues)
        .innerJoin(sqlite.states, query.issueStateJoin)
        .leftJoin(sqlite.cycles, query.issueCycleJoin)
        .where(query.candidates(ids, trackerIds)),
    issueSummaries: (ids) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        if (!policy || !ids.length) return yield* issueRowsByIdSqlite(tx, member, ids);
        const visible = yield* tx
          .select({ id: sqlite.issues.id })
          .from(sqlite.issues)
          .where(
            and(
              eq(sqlite.issues.organisationId, org),
              inArray(sqlite.issues.id, ids),
              inArray(sqlite.issues.id, readableIssueIdsSqlite(member, policy)),
            ),
          );
        const readable = new Set(visible.map(({ id }) => id));
        return yield* issueRowsByIdSqlite(
          tx,
          member,
          ids.filter((id) => readable.has(id.toLowerCase())),
        );
      }),
  };
}

/**
 * The SQLite cycle writes, inside the caller's write transaction. BEGIN IMMEDIATE already holds the
 * organisation's write lock, so `lockIssues` takes nothing further. Activity goes through `append`.
 */
export function cyclesSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  append: AppendSqliteIssueActivity,
): CycleStore {
  const org = member.organisationId;
  const query = cycleQueries(sqlite, org);
  return {
    ...cycleReadsSqlite(tx, member),
    lockIssues: () => Effect.void,
    saveSettings: (projectId, cycleSettings, version) =>
      tx
        .update(sqlite.projects)
        .set({ cycleSettings, version: version + 1, updatedAt: sqlite.epochMilliseconds })
        .where(query.project(projectId))
        .returning()
        .pipe(
          Effect.flatMap(([row]) => (row ? decodeSqliteProject(row) : Effect.succeed(undefined))),
        ),
    insertCycle: (fields) =>
      tx
        .insert(sqlite.cycles)
        .values({
          organisationId: org,
          projectId: fields.projectId,
          number: fields.number,
          state: "upcoming",
          startDate: fields.startDate,
          endDate: fields.endDate,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    redateCycle: (projectId, cycleId, dates) =>
      tx
        .update(sqlite.cycles)
        .set(dates)
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    startCycle: (projectId, cycleId) =>
      tx
        .update(sqlite.cycles)
        .set({ state: "current" })
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    finishCycle: (projectId, cycleId, finish) =>
      tx
        .update(sqlite.cycles)
        .set({
          state: "closed",
          finishedAt: finish.finishedAt,
          finishedEarly: finish.early,
          carriedToNumber: finish.carriedToNumber,
        })
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    deleteCycle: (projectId, cycleId) =>
      tx.delete(sqlite.cycles).where(query.cycleInProject(projectId, cycleId)).pipe(Effect.asVoid),
    setLastCycleNumber: (projectId, number) =>
      tx
        .update(sqlite.projects)
        .set({ lastCycleNumber: number })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
    insertResult: (row) =>
      tx
        .insert(sqlite.cycleResults)
        .values({
          organisationId: org,
          projectId: row.projectId,
          cycleId: row.cycleId,
          issueId: row.issueId,
          stateType: row.stateType,
          stateName: row.stateName,
          points: row.points,
          outcome: row.outcome,
          joinedAfterStart: row.joinedAfterStart,
        })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    assignIssue: (issue, cycleId, cycleJoinedAt) =>
      tx
        .update(sqlite.issues)
        .set({
          cycleId,
          cycleJoinedAt,
          version: issue.version + 1,
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(query.issue(issue.id))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, issueId, kind, data)).pipe(Effect.asVoid),
    audit: (fields) => recordAuditSqlite(tx, member, fields).pipe(Effect.asVoid),
  };
}

export function reconcileCyclesSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input?: CycleSettingsChange,
) {
  return activity.withIssueActivity((tx, append) =>
    reconcileCyclesWith(cyclesSqlite(tx, member, append), reference, input),
  );
}

export function addCycleIssuesSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  id: string,
  references: readonly string[],
) {
  return activity.withIssueActivity((tx, append) =>
    addCycleIssuesWith(cyclesSqlite(tx, member, append), id, references),
  );
}

export function cycleDetailSqlite(db: SqliteDatabase, member: Member, id: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) => cycleDetailWith(cycleReadsSqlite(tx, member), id)),
  );
}

export function listCycleResultsSqlite(
  db: SqliteDatabase,
  member: Member,
  id: string,
  query: CycleListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => listCycleResultsWith(cycleReadsSqlite(tx, member), member, id, query)),
  );
}

export function listCycleTrackersSqlite(
  db: SqliteDatabase,
  member: Member,
  id: string,
  query: CycleListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => listCycleTrackersWith(cycleReadsSqlite(tx, member), member, id, query)),
  );
}
