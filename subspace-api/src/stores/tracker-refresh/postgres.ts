import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { type Member } from "../../identity";
import { issues, states } from "../../schema";
import { issueActivityInput } from "../issue-activity/activity";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import type { TrackerRefreshStore } from "./contract";

type Db = (typeof Database)["Service"];

/** The PostgreSQL tracker statements. The caller's transaction supplies the write lock and snapshot. */
export function postgresTrackerRefreshStore(
  db: Db,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
): TrackerRefreshStore {
  const org = member.organisationId;
  return {
    issue: (issueId) => lookupIssuePostgres(db, org, issueId),
    activeChildStates: (issueId) =>
      db
        .select({ type: states.type })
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
            eq(issues.parentId, issueId),
            isNull(issues.archivedAt),
          ),
        )
        .pipe(Effect.map((rows) => rows.map(({ type }) => type))),
    stateOfType: (projectId, type) =>
      db
        .select()
        .from(states)
        .where(
          and(
            eq(states.organisationId, org),
            eq(states.projectId, projectId),
            eq(states.type, type),
          ),
        )
        .orderBy(asc(states.position), asc(states.id))
        .limit(1)
        .pipe(Effect.map(([row]) => row)),
    changeState: (issueId, change) =>
      db
        .update(issues)
        .set({ ...change, updatedAt: sql`now()`, lastActivityAt: sql`now()` })
        .where(and(eq(issues.organisationId, org), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordActivity: (issueId, kind, data) =>
      appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data)).pipe(
        Effect.asVoid,
      ),
  };
}
