import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditFields } from "../audit/contract";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import type { GithubReadStore } from "../github-read-settings/contract";
import type { InitiativeWriteStore } from "../initiative-writes/contract";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | SqlError>;

export type PlacementSelector =
  | { readonly id: string }
  | { readonly name: string }
  | { readonly fleetId: string };

/** An initiative with its archive state and the fleet it inherits, read by the placement selector. */
export type InitiativePlacement = {
  readonly id: string;
  readonly archived: boolean;
  readonly fleetId: string | null;
};

/**
 * The reads and writes that fleet provisioning makes for initiatives and repositories, all inside
 * the caller's write transaction. PostgreSQL and SQLite each supply one, and the shared policy
 * decides every match, refusal and lock order from it.
 */
export interface ProvisioningPlacementStore {
  readonly placements: (
    organisationId: string,
    selector: PlacementSelector,
  ) => Query<readonly InitiativePlacement[]>;
  readonly initiatives: InitiativeWriteStore;
  readonly ownership: FleetOwnershipReads;
  readonly github: Pick<GithubReadStore, "reads">;
  /** Records an audit row attributed to the fleet provisioning integration. */
  readonly audit: (organisationId: string, fields: AuditFields) => Query<void>;
}
