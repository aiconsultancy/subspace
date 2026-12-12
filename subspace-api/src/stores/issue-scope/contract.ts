import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { issues, users } from "../../schema";
import type { IssueActivity } from "../issue-activity/activity";
import type { ProjectReads } from "../project-access/contract";

/** The issue a child record (a todo, an evidence entry) belongs to, as either backend returns it. */
export type ScopedIssue = typeof issues.$inferSelect;
/** A user row, the profile a child record's people are shown with. */
export type ScopedUser = typeof users.$inferSelect;

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads every record that lives on an issue uses: the issue, its project and the people. */
export type IssueScopeReads = ProjectReads & {
  readonly issueByReference: (
    organisationId: string,
    reference: string,
  ) => Query<ScopedIssue | undefined>;
  readonly profiles: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly ScopedUser[]>;
};

/**
 * The locks and activity of one write to a record on an issue, in a single transaction.
 * PostgreSQL takes the organisation write lock and then the issue row; SQLite's BEGIN IMMEDIATE
 * already holds the write lock for the whole change, so `lockIssues` takes nothing further.
 */
export type IssueScopeWrites = IssueScopeReads & {
  readonly lockIssues: (organisationId: string) => Query<void>;
  readonly lockIssue: (
    organisationId: string,
    resolved: ScopedIssue,
  ) => Query<ScopedIssue | undefined>;
  readonly touchIssue: (organisationId: string, issueId: string) => Query<void>;
  readonly recordActivity: (activity: IssueActivity) => Query<void>;
};
