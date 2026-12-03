import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { readableIssueIds } from "../../initiative-policy";
import { issueRowsById } from "../../issues";
import { readProject, readProjectForWrite } from "../../projects";
import { lockInitiativeWrites } from "../../organisation-lock";
import { cycleResults, cycles, issues, projects, states } from "../../schema";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import type { CycleStore } from "./contract";
import { cycleQueries } from "./query";

type Db = (typeof Database)["Service"];

/** The PostgreSQL cycle statements. The caller's transaction supplies the locks and snapshot. */
export function cyclesPostgres(db: Db, member: Member): CycleStore {
  const org = member.organisationId;
  const query = cycleQueries({ cycles, cycleResults, issues, projects, states }, org);
  const scoped = () => postgresInitiativeAuthorisation(db).scoped(member);
  return {
    lockIssues: () => lockInitiativeWrites(db, org).pipe(Effect.asVoid),
    project: (reference) => readProject(db, member, reference),
    requireProjectWrite: (reference) => readProjectForWrite(db, member, reference),
    cycle: (id) =>
      db
        .select()
        .from(cycles)
        .where(query.cycle(id))
        .pipe(Effect.map(([row]) => row)),
    projectCycles: (projectId) =>
      db.select().from(cycles).where(query.projectCycles(projectId)).orderBy(asc(cycles.number)),
    cycleIssues: (cycleId) =>
      db
        .select({ issue: issues, state: states })
        .from(issues)
        .innerJoin(states, query.issueStateJoin)
        .where(query.cycleIssues(cycleId)),
    enrolledIssues: (cycleId) => db.select().from(issues).where(query.enrolledIssues(cycleId)),
    frozenIssues: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* db
          .select({ issue: issues, state: cycleResults.stateType })
          .from(cycleResults)
          .innerJoin(issues, query.resultIssueJoin)
          .where(
            query.results(
              cycleId,
              policy ? inArray(issues.id, readableIssueIds(member, policy)) : undefined,
            ),
          );
      }),
    results: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* db
          .select()
          .from(cycleResults)
          .where(
            query.results(
              cycleId,
              policy ? inArray(cycleResults.issueId, readableIssueIds(member, policy)) : undefined,
            ),
          );
      }),
    issue: (reference) =>
      Effect.gen(function* () {
        const row = yield* lookupIssuePostgres(db, org, reference);
        const policy = yield* scoped();
        if (!row || !policy) return row;
        const [visible] = yield* db
          .select({ id: issues.id })
          .from(issues)
          .where(and(eq(issues.id, row.id), inArray(issues.id, readableIssueIds(member, policy))));
        return visible ? row : undefined;
      }),
    candidates: (ids, trackerIds) =>
      db
        .select({ issue: issues, state: states, previous: cycles })
        .from(issues)
        .innerJoin(states, query.issueStateJoin)
        .leftJoin(cycles, query.issueCycleJoin)
        .where(query.candidates(ids, trackerIds)),
    issueSummaries: (ids) => issueRowsById(db, member, [...ids]),
    saveSettings: (projectId, cycleSettings, version) =>
      db
        .update(projects)
        .set({ cycleSettings, version: version + 1, updatedAt: sql`now()` })
        .where(query.project(projectId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertCycle: (fields) =>
      db
        .insert(cycles)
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
      db
        .update(cycles)
        .set(dates)
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    startCycle: (projectId, cycleId) =>
      db
        .update(cycles)
        .set({ state: "current" })
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    finishCycle: (projectId, cycleId, finish) =>
      db
        .update(cycles)
        .set({
          state: "closed",
          finishedAt: finish.finishedAt,
          finishedEarly: finish.early,
          carriedToNumber: finish.carriedToNumber,
        })
        .where(query.cycleInProject(projectId, cycleId))
        .pipe(Effect.asVoid),
    deleteCycle: (projectId, cycleId) =>
      db.delete(cycles).where(query.cycleInProject(projectId, cycleId)).pipe(Effect.asVoid),
    setLastCycleNumber: (projectId, number) =>
      db
        .update(projects)
        .set({ lastCycleNumber: number })
        .where(query.project(projectId))
        .pipe(Effect.asVoid),
    insertResult: (row) =>
      db
        .insert(cycleResults)
        .values({ organisationId: org, ...row })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    assignIssue: (issue, cycleId, cycleJoinedAt) =>
      db
        .update(issues)
        .set({
          cycleId,
          cycleJoinedAt,
          version: issue.version + 1,
          updatedAt: sql`now()`,
          lastActivityAt: sql`now()`,
        })
        .where(query.issue(issue.id))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}
