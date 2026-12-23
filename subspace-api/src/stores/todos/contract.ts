import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { todos } from "../../schema";
import type { IssueScopeReads, IssueScopeWrites } from "../issue-scope/contract";

/** A todo row as either backend returns it. */
export type TodoRow = typeof todos.$inferSelect;

export type TodoEntry = {
  readonly text: string;
  readonly position: number;
  readonly relayedCrew: TodoRow["relayedCrew"];
};

/** A completion change. Done sets `doneAt` and `doneById`; reopening clears both. */
export type TodoCompletion = { readonly doneAt: Date | null; readonly doneById: string | null };

/** A todo's new version and who changed it. `text` and `completion` are only written when given. */
export type TodoChange = {
  readonly version: number;
  readonly updatedById: string;
  readonly updatedRelayedCrew: TodoRow["updatedRelayedCrew"];
  readonly text?: string | undefined;
  readonly completion?: TodoCompletion | undefined;
};

/** A todo's new position. A non-null `changedById` bumps the version and records who moved it. */
export type TodoPlacement = {
  readonly todoId: string;
  readonly position: number;
  readonly changedById: string | null;
  readonly updatedRelayedCrew: TodoRow["updatedRelayedCrew"];
};

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads a todo list and every write's preconditions use. */
export type TodoReadStore = IssueScopeReads & {
  readonly rows: (organisationId: string, issueId: string) => Query<readonly TodoRow[]>;
};

/** The reads and writes one todo operation makes in a single transaction. */
export type TodoStore = TodoReadStore &
  IssueScopeWrites & {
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
  };
