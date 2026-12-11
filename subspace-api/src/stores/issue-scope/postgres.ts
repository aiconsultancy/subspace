import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { lockOrganisation } from "../../organisation-lock";
import { issues, users } from "../../schema";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { IssueScopeReads, IssueScopeWrites } from "./contract";

type Db = (typeof Database)["Service"];

/** The issue, project and profile reads, on the connection or transaction the caller holds. */
export function issueScopeReadsPostgres(db: Db): IssueScopeReads {
  return {
    ...projectAccessPostgres(db),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    issueByReference: (organisationId, reference) =>
      lookupIssuePostgres(db, organisationId, reference),
    profiles: (organisationId, userIds) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, organisationId), inArray(users.id, [...userIds]))),
  };
}

/** The issue locks and activity, inside the caller's transaction. */
export function issueScopeWritesPostgres(db: Db): IssueScopeWrites {
  return {
    ...issueScopeReadsPostgres(db),
    lockIssues: (organisationId) =>
      lockOrganisation(db, organisationId, "update").pipe(Effect.asVoid),
    lockIssue: (organisationId, resolved) =>
      db
        .select()
        .from(issues)
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, resolved.id)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    touchIssue: (organisationId, issueId) => touchIssuePostgres(db, organisationId, issueId),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
