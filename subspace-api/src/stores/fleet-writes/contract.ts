import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { UpdateFleet } from "../../fleets";
import type { fleets } from "../../schema";
import type { FleetRead, FleetRow, ShipRow } from "../fleet-reads/reads";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type FleetInsert = typeof fleets.$inferInsert;
/** The columns one fleet change sets. A column left `undefined` keeps its stored value. */
export type FleetChanges = Partial<
  Pick<FleetInsert, Exclude<keyof typeof UpdateFleet.Type, "version">>
>;
export type ShipInsert = {
  readonly organisationId: string;
  readonly fleetId: string;
  readonly name: string;
  readonly channel?: string | null;
};
export type ShipChanges = { readonly name: string; readonly channel: string | null };

/**
 * The reads and writes one fleet or ship change makes in one transaction. The caller holds the
 * write lock for the whole change: PostgreSQL's row and organisation locks, or SQLite's BEGIN
 * IMMEDIATE. A unique name or slug the write refuses comes back as null, and every other failure
 * stays an error.
 */
export type FleetWriteStore = {
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  /** A fleet by ID or slug. `lock` takes the fleet's row lock for the rest of the transaction. */
  readonly findFleet: (
    organisationId: string,
    reference: string,
    lock: boolean,
  ) => Query<FleetRow | undefined>;
  readonly fleetExists: (organisationId: string, fleetId: string) => Query<boolean>;
  readonly insertFleet: (fields: FleetInsert) => Query<FleetRow | null>;
  /** Sets the changes and bumps the version from `version`. Null when the slug is taken. */
  readonly updateFleet: (
    fleetId: string,
    version: number,
    changes: FleetChanges,
  ) => Query<FleetRow | null>;
  /** Tells open update streams, after the commit, that people's fleet lists changed. */
  readonly accessChanged: (organisationId: string) => Query<void>;
  readonly loadFleets: (
    organisationId: string,
    rows: readonly FleetRow[],
  ) => Query<readonly FleetRead[]>;
  /** A ship by ID in the organisation, with its row locked for the rest of the transaction. */
  readonly lockShip: (organisationId: string, shipId: string) => Query<ShipRow | undefined>;
  readonly insertShip: (fields: ShipInsert) => Query<ShipRow | null>;
  /** Sets the changes and bumps the version from `version`. Null when the name is taken. */
  readonly updateShip: (
    organisationId: string,
    shipId: string,
    version: number,
    changes: ShipChanges,
  ) => Query<ShipRow | null>;
};

/** Runs one fleet or ship write's store operations in one transaction. */
export type FleetWriteTransaction = <A, E>(
  work: (store: FleetWriteStore) => Effect.Effect<A, E>,
) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
