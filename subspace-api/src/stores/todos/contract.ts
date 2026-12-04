import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { issues, todos, users } from "../../schema";
import type { IssueActivity } from "../issue-activity/activity";
import type { ProjectReads } from "../project-access/contract";

/** A todo row as either backend returns it. */
export type TodoRow = typeof todos.$inferSelect;
/** The issue row a todo belongs to, as either backend returns it. */
export type TodoIssue = typeof issues.$inferSelect;
/** A user row, the profile a todo's people are shown with. */
export type TodoUser = typeof users.$inferSelect;

export type TodoEntry = { readonly text: string; readonly position: number };

/** A completion change. Done sets `doneAt` and `doneById`; reopening clears both. */
export type TodoCompletion = { readonly doneAt: Date | null; readonly doneById: string | null };

/** A todo's new version and who changed it. `text` and `completion` are only written when given. */
export type TodoChange = {
  readonly version: number;
  readonly updatedById: string;
  readonly text?: string | undefined;
  readonly completion?: TodoCompletion | undefined;
};

/** A todo's new position. A non-null `changedById` bumps the version and records who moved it. */
export type TodoPlacement = {
  readonly todoId: string;
  readonly position: number;
  readonly changedById: string | null;
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads a todo list and every write's preconditions use. */
export type TodoReadStore = ProjectReads & {
  readonly issueByReference: (
    organisationId: string,
    reference: string,
  ) => Query<TodoIssue | undefined>;
  readonly rows: (organisationId: string, issueId: string) => Query<readonly TodoRow[]>;
  readonly profiles: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly TodoUser[]>;
};

/**
 * The reads and writes one todo operation makes in a single transaction. PostgreSQL takes the
 * organisation write lock and then the issue row; SQLite's BEGIN IMMEDIATE already holds the write
 * lock for the whole change, so `lockIssues` takes nothing further.
 */
export type TodoStore = TodoReadStore & {
  readonly lockIssues: (organisationId: string) => Query<void>;
  readonly lockIssue: (organisationId: string, resolved: TodoIssue) => Query<TodoIssue | undefined>;
  readonly row: (
    organisationId: string,
    issueId: string,
    todoId: string,
  ) => Query<TodoRow | undefined>;
  readonly insert: (
    organisationId: string,
    issueId: string,
    createdById: string,
    entries: readonly TodoEntry[],
  ) => Query<readonly TodoRow[]>;
  readonly update: (
    organisationId: string,
    issueId: string,
    todoId: string,
    change: TodoChange,
  ) => Query<TodoRow | undefined>;
  readonly remove: (organisationId: string, issueId: string, todoId: string) => Query<void>;
  readonly shiftPositions: (organisationId: string, issueId: string) => Query<void>;
  readonly place: (
    organisationId: string,
    issueId: string,
    placement: TodoPlacement,
  ) => Query<void>;
  readonly touchIssue: (organisationId: string, issueId: string) => Query<void>;
  readonly recordActivity: (activity: IssueActivity) => Query<void>;
};
