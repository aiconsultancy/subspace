import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * The reads the fleet-ownership checks make inside one transaction. PostgreSQL answers each with a
 * share lock on the row, held until that transaction ends. SQLite answers it under the caller's
 * BEGIN IMMEDIATE write lock.
 */
export type FleetOwnershipReads = {
  readonly agent: (
    organisationId: string,
    id: string,
  ) => Query<
    { readonly agentRank: Member["agentRank"]; readonly fleetId: string | null } | undefined
  >;
  readonly project: (
    organisationId: string,
    id: string,
  ) => Query<{ readonly initiativeId: string | null } | undefined>;
  readonly initiative: (
    organisationId: string,
    id: string,
  ) => Query<
    | {
        readonly parentId: string | null;
        readonly fleetId: string | null;
        readonly fleetIds?: readonly string[];
      }
    | undefined
  >;
};
