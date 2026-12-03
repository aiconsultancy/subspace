import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import type { Member } from "../../identity";
import { readableIssueIds } from "../../initiative-policy";
import { issueRowsById } from "../../issues";
import { readProject, readProjectForWrite } from "../../projects";
import { cycleResults, cycles, issues, organisations, projects, states } from "../../schema";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { recordAuditPostgres } from "../audit/postgres";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import type { CycleStore } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL cycle statements. The caller's transaction supplies the locks and snapshot. */
export function cyclesPostgres(db: Db, member: Member): CycleStore {
  const org = member.organisationId;
  const scope = (projectId: string) =>
    and(eq(cycles.organisationId, org), eq(cycles.projectId, projectId));
  const cycleIn = (projectId: string, cycleId: string) =>
    and(scope(projectId), eq(cycles.id, cycleId));
  const scoped = () => postgresInitiativeAuthorisation(db).scoped(member);
  return {
    lockIssues: () =>
      db
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.id, org))
        .for("update")
        .pipe(Effect.asVoid),
    project: (reference) => readProject(db, member, reference),
    requireProjectWrite: (reference) => readProjectForWrite(db, member, reference),
    cycle: (id) =>
      db
        .select()
        .from(cycles)
        .where(and(eq(cycles.organisationId, org), eq(cycles.id, id)))
        .pipe(Effect.map(([row]) => row)),
    projectCycles: (projectId) =>
      db.select().from(cycles).where(scope(projectId)).orderBy(asc(cycles.number)),
    cycleIssues: (cycleId) =>
      db
        .select({ issue: issues, state: states })
        .from(issues)
        .innerJoin(
          states,
          and(
            eq(states.organisationId, org),
            eq(states.id, issues.stateId),
            eq(states.projectId, issues.projectId),
          ),
        )
        .where(
          and(
            eq(issues.organisationId, org),
            eq(issues.cycleId, cycleId),
            isNull(issues.archivedAt),
          ),
        ),
    enrolledIssues: (cycleId) =>
      db
        .select()
        .from(issues)
        .where(and(eq(issues.organisationId, org), eq(issues.cycleId, cycleId))),
    frozenIssues: (cycleId) =>
      Effect.gen(function* () {
        const policy = yield* scoped();
        return yield* db
          .select({ issue: issues, state: cycleResults.stateType })
          .from(cycleResults)
          .innerJoin(
            issues,
            and(eq(issues.organisationId, org), eq(issues.id, cycleResults.issueId)),
          )
          .where(
            and(
              eq(cycleResults.organisationId, org),
              eq(cycleResults.cycleId, cycleId),
              policy ? inArray(issues.id, readableIssueIds(db, member, policy)) : undefined,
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
            and(
              eq(cycleResults.organisationId, org),
              eq(cycleResults.cycleId, cycleId),
              policy
                ? inArray(cycleResults.issueId, readableIssueIds(db, member, policy))
                : undefined,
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
          .where(
            and(eq(issues.id, row.id), inArray(issues.id, readableIssueIds(db, member, policy))),
          );
        return visible ? row : undefined;
      }),
    candidates: (ids, trackerIds) =>
      db
        .select({ issue: issues, state: states, previous: cycles })
        .from(issues)
        .innerJoin(
          states,
          and(
            eq(states.organisationId, org),
            eq(states.projectId, issues.projectId),
            eq(states.id, issues.stateId),
          ),
        )
        .leftJoin(
          cycles,
          and(
            eq(cycles.organisationId, org),
            eq(cycles.projectId, issues.projectId),
            eq(cycles.id, issues.cycleId),
          ),
        )
        .where(
          and(
            eq(issues.organisationId, org),
            or(
              inArray(issues.id, [...ids]),
              trackerIds.length ? inArray(issues.parentId, [...trackerIds]) : undefined,
            ),
          ),
        ),
    issueSummaries: (ids) => issueRowsById(db, member, [...ids]),
    saveSettings: (projectId, cycleSettings, version) =>
      db
        .update(projects)
        .set({ cycleSettings, version: version + 1, updatedAt: sql`now()` })
        .where(and(eq(projects.organisationId, org), eq(projects.id, projectId)))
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
      db.update(cycles).set(dates).where(cycleIn(projectId, cycleId)).pipe(Effect.asVoid),
    startCycle: (projectId, cycleId) =>
      db
        .update(cycles)
        .set({ state: "current" })
        .where(cycleIn(projectId, cycleId))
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
        .where(cycleIn(projectId, cycleId))
        .pipe(Effect.asVoid),
    deleteCycle: (projectId, cycleId) =>
      db.delete(cycles).where(cycleIn(projectId, cycleId)).pipe(Effect.asVoid),
    setLastCycleNumber: (projectId, number) =>
      db
        .update(projects)
        .set({ lastCycleNumber: number })
        .where(and(eq(projects.organisationId, org), eq(projects.id, projectId)))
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
        .where(and(eq(issues.organisationId, org), eq(issues.id, issue.id)))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}
