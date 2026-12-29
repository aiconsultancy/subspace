import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type {
  InitiativeCaller,
  InitiativeFailure,
  InitiativePolicy,
} from "../initiative-access/policy";
import type { projects } from "../../schema";
import type { RosterEdits, RosterTransactionKind } from "../initiative-members/contract";

export type ChatCount = { state: string; count: number };

export type ProjectRosterEdits = Omit<
  RosterEdits,
  "people" | "personMemberships" | "personProjectMemberships" | "personOwnerships"
> & {
  readonly scopedPolicy: (
    member: InitiativeCaller,
  ) => Effect.Effect<InitiativePolicy | null, InitiativeFailure>;
  readonly chatCounts: (
    organisationId: string,
    projectId: string,
  ) => Effect.Effect<ChatCount[], EffectDrizzleQueryError>;
  readonly chatUpdate: (
    organisationId: string,
    projectId: string,
  ) => Effect.Effect<string | null, EffectDrizzleQueryError>;
  readonly topics: (
    organisationId: string,
    projectId: string,
    userId: string,
  ) => Effect.Effect<string[], EffectDrizzleQueryError>;
  readonly setTopics: (
    organisationId: string,
    projectId: string,
    userId: string,
    topics: string[],
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
  readonly project: (
    organisationId: string,
    projectId: string,
  ) => Effect.Effect<
    | Pick<
        typeof projects.$inferSelect,
        "id" | "key" | "name" | "initiativeId" | "archivedAt" | "version"
      >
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
