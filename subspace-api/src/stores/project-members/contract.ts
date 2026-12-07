import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { projects } from "../../schema";
import type { RosterEdits, RosterTransactionKind } from "../initiative-members/contract";

export type ProjectRosterEdits = Omit<
  RosterEdits,
  "people" | "personMemberships" | "personProjectMemberships" | "personOwnerships"
> & {
  readonly project: (
    organisationId: string,
    projectId: string,
  ) => Effect.Effect<
    | Pick<typeof projects.$inferSelect, "id" | "initiativeId" | "archivedAt" | "version">
    | undefined,
    EffectDrizzleQueryError
  >;
};

export interface ProjectRosterStore {
  readonly transaction: <A, E>(
    work: (edits: ProjectRosterEdits) => Effect.Effect<A, E>,
    organisationId: string,
    kind: RosterTransactionKind,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
}
