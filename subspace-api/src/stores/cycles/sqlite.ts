import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { readProjectForWriteSqlite, readProjectSqlite } from "../../projects";
import { recordAuditSqlite } from "../audit/sqlite";
import { readableIssueIdsSqlite, sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueActivityInput } from "../issue-activity/activity";
import {
  type IssueActivityPublisher,
  type SqliteIssueTransaction,
  withSqliteIssueActivity,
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

type AppendActivity = Parameters<Parameters<typeof withSqliteIssueActivity>[2]>[1];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

/** The SQLite cycle reads for one member, on the caller's transaction so one call's reads share a snapshot. */
export function cycleReadsSqlite(tx: SqliteIssueTransaction, member: Member): CycleReads {
  const org = canonical(member.organisationId);
  const stateScope = () =>
    and(
      eq(sqlite.states.organisationId, org),
      eq(sqlite.states.id, sqlite.issues.stateId),
      eq(sqlite.states.projectId, sqlite.issues.projectId),
    );
  const scoped = () => sqliteInitiativeAuthorisation(tx).scoped(member);
  return {
    project: (reference) => readProjectSqlite(tx, member, reference),
    requireProjectWrite: (reference) => readProjectForWriteSqlite(tx, member, reference),
    cycle: (id) =>
      tx
        .select()
        .from(sqlite.cycles)
        .where(and(eq(sqlite.cycles.organisationId, org), eq(sqlite.cycles.id, canonical(id))))
        .pipe(Effect.map(([row]) => row)),
    projectCycles: (projectId) =>
      tx
        .select()
        .from(sqlite.cycles)
        .where(
          and(
            eq(sqlite.cycles.organisationId, org),
            eq(sqlite.cycles.projectId, canonical(projectId)),
          ),
        )
        .orderBy(asc(sqlite.cycles.number)),
    cycleIssues: (cycleId) =>
      tx
        .select({ issue: sqlite.issues, state: sqlite.states })
        .from(sqlite.issues)
        .innerJoin(sqlite.states, stateScope())
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            eq(sqlite.issues.cycleId, canonical(cycleId)),
            isNull(sqlite.issues.archivedAt),
          ),
        ),
    enrolledIssues: (cycleId) =>
      tx
        .select()
        .from(sqlite.issues)
        .where(
          and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.cycleId, canonical(cycleId))),
        ),
    frozenIssues: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* tx
          .select({ issue: sqlite.issues, state: sqlite.cycleResults.stateType })
          .from(sqlite.cycleResults)
          .innerJoin(
            sqlite.issues,
            and(
              eq(sqlite.issues.organisationId, org),
              eq(sqlite.issues.id, sqlite.cycleResults.issueId),
            ),
          )
          .where(
            and(
              eq(sqlite.cycleResults.organisationId, org),
              eq(sqlite.cycleResults.cycleId, canonical(cycleId)),
              policy
                ? inArray(sqlite.issues.id, readableIssueIdsSqlite(tx, member, policy))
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
            and(
              eq(sqlite.cycleResults.organisationId, org),
              eq(sqlite.cycleResults.cycleId, canonical(cycleId)),
              policy
                ? inArray(sqlite.cycleResults.issueId, readableIssueIdsSqlite(tx, member, policy))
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
              inArray(sqlite.issues.id, readableIssueIdsSqlite(tx, member, policy)),
            ),
          );
        return visible ? row : undefined;
      }),
    candidates: (ids, trackerIds) =>
      tx
        .select({ issue: sqlite.issues, state: sqlite.states, previous: sqlite.cycles })
        .from(sqlite.issues)
        .innerJoin(
          sqlite.states,
          and(
            eq(sqlite.states.organisationId, org),
            eq(sqlite.states.projectId, sqlite.issues.projectId),
            eq(sqlite.states.id, sqlite.issues.stateId),
          ),
        )
        .leftJoin(
          sqlite.cycles,
          and(
            eq(sqlite.cycles.organisationId, org),
            eq(sqlite.cycles.projectId, sqlite.issues.projectId),
            eq(sqlite.cycles.id, sqlite.issues.cycleId),
          ),
        )
        .where(
          and(
            eq(sqlite.issues.organisationId, org),
            or(
              inArray(sqlite.issues.id, ids.map(canonical)),
              trackerIds.length
                ? inArray(sqlite.issues.parentId, trackerIds.map(canonical))
                : undefined,
            ),
          ),
        ),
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
              inArray(sqlite.issues.id, ids.map(canonical)),
              inArray(sqlite.issues.id, readableIssueIdsSqlite(tx, member, policy)),
            ),
          );
        const readable = new Set(visible.map(({ id }) => id));
        return yield* issueRowsByIdSqlite(
          tx,
          member,
          ids.filter((id) => readable.has(canonical(id))),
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
  append: AppendActivity,
): CycleStore {
  const org = canonical(member.organisationId);
  const projectScope = (projectId: string) =>
    and(eq(sqlite.cycles.organisationId, org), eq(sqlite.cycles.projectId, canonical(projectId)));
  const cycleIn = (projectId: string, cycleId: string) =>
    and(projectScope(projectId), eq(sqlite.cycles.id, canonical(cycleId)));
  const projectIn = (projectId: string) =>
    and(eq(sqlite.projects.organisationId, org), eq(sqlite.projects.id, canonical(projectId)));
  return {
    ...cycleReadsSqlite(tx, member),
    lockIssues: () => Effect.void,
    saveSettings: (projectId, cycleSettings, version) =>
      tx
        .update(sqlite.projects)
        .set({ cycleSettings, version: version + 1, updatedAt: sqlite.epochMilliseconds })
        .where(projectIn(projectId))
        .returning()
        .pipe(
          Effect.flatMap(([row]) => (row ? decodeSqliteProject(row) : Effect.succeed(undefined))),
        ),
    insertCycle: (fields) =>
      tx
        .insert(sqlite.cycles)
        .values({
          organisationId: org,
          projectId: canonical(fields.projectId),
          number: fields.number,
          state: "upcoming",
          startDate: fields.startDate,
          endDate: fields.endDate,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    redateCycle: (projectId, cycleId, dates) =>
      tx.update(sqlite.cycles).set(dates).where(cycleIn(projectId, cycleId)).pipe(Effect.asVoid),
    startCycle: (projectId, cycleId) =>
      tx
        .update(sqlite.cycles)
        .set({ state: "current" })
        .where(cycleIn(projectId, cycleId))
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
        .where(cycleIn(projectId, cycleId))
        .pipe(Effect.asVoid),
    deleteCycle: (projectId, cycleId) =>
      tx.delete(sqlite.cycles).where(cycleIn(projectId, cycleId)).pipe(Effect.asVoid),
    setLastCycleNumber: (projectId, number) =>
      tx
        .update(sqlite.projects)
        .set({ lastCycleNumber: number })
        .where(projectIn(projectId))
        .pipe(Effect.asVoid),
    insertResult: (row) =>
      tx
        .insert(sqlite.cycleResults)
        .values({
          organisationId: org,
          projectId: canonical(row.projectId),
          cycleId: canonical(row.cycleId),
          issueId: canonical(row.issueId),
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
          cycleId: cycleId === null ? null : canonical(cycleId),
          cycleJoinedAt,
          version: issue.version + 1,
          updatedAt: sqlite.epochMilliseconds,
          lastActivityAt: sqlite.epochMilliseconds,
        })
        .where(
          and(eq(sqlite.issues.organisationId, org), eq(sqlite.issues.id, canonical(issue.id))),
        )
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      append(issueActivityInput(member, issueId, kind, data)).pipe(Effect.asVoid),
    audit: (fields) => recordAuditSqlite(tx, member, fields).pipe(Effect.asVoid),
  };
}

export function reconcileCyclesSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  reference: string,
  input?: CycleSettingsChange,
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
    reconcileCyclesWith(cyclesSqlite(tx, member, append), reference, input),
  );
}

export function addCycleIssuesSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
  member: Member,
  id: string,
  references: readonly string[],
) {
  return withSqliteIssueActivity(db, publish, (tx, append) =>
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
