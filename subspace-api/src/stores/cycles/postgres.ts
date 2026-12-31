import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { readableIssueIds } from "../../initiative-policy";
import { issueRowsById } from "../../issues";
import { readProject, readProjectForWrite } from "../../projects";
import { lockInitiativeWrites } from "../../organisation-lock";
import { cycleResults, cycles, issueAliases, issues, projects, states } from "../../schema";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import { appendPostgresIssueActivities } from "../issue-activity/postgres";
import type { CycleStore } from "./contract";
import { resolveIssueReferences } from "../issue-lookup/reference";
import { cycleAssignmentActivity, cycleQueries } from "./query";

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
    issues: (references) =>
      Effect.flatMap(scoped(), (policy) =>
        resolveIssueReferences(
          references,
          (identifiers) =>
            db
              .select({ identifier: issueAliases.identifier, issueId: issueAliases.issueId })
              .from(issueAliases)
              .where(
                and(
                  eq(issueAliases.organisationId, org),
                  inArray(issueAliases.identifier, identifiers),
                ),
              ),
          (ids, identifiers) =>
            db
              .select()
              .from(issues)
              .where(
                and(
                  query.issues(ids, identifiers),
                  policy ? inArray(issues.id, readableIssueIds(member, policy)) : undefined,
                ),
              ),
        ),
      ),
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
      db.execute(query.redateCycle(projectId, cycleId, dates), "objects").pipe(Effect.asVoid),
    startCycle: (projectId, cycleId) =>
      db.execute(query.startCycle(projectId, cycleId), "objects").pipe(Effect.asVoid),
    finishCycle: (projectId, cycleId, finish) =>
      db.execute(query.finishCycle(projectId, cycleId, finish), "objects").pipe(Effect.asVoid),
    deleteCycle: (projectId, cycleId) =>
      db.execute(query.deleteCycle(projectId, cycleId), "objects").pipe(Effect.asVoid),
    setLastCycleNumber: (projectId, number) =>
      db.execute(query.setLastCycleNumber(projectId, number), "objects").pipe(Effect.asVoid),
    insertResult: (row) =>
      db
        .insert(cycleResults)
        .values({ organisationId: org, ...row })
        .onConflictDoNothing()
        .pipe(Effect.asVoid),
    assignIssues: (rows, cycleId, cycleJoinedAt) =>
      Effect.gen(function* () {
        yield* db
          .update(issues)
          .set({
            cycleId,
            cycleJoinedAt,
            version: sql`${issues.version} + 1`,
            updatedAt: sql`now()`,
            lastActivityAt: sql`now()`,
          })
          .where(
            query.issues(
              rows.map((issue) => issue.id),
              [],
            ),
          );
        const activities = rows.map((issue) => cycleAssignmentActivity(member, issue, cycleId));
        yield* appendPostgresIssueActivities(db, activities);
      }),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}
