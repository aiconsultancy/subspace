import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AgentCatalogueEdits } from "../agent-catalogue/contract";
import type { CredentialEdits } from "../credential-management/contract";
import type { TokenRow } from "../enrolment-tokens/contract";
import type { auditLogs, fleets, ships } from "../../schema";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type FleetRow = typeof fleets.$inferSelect;
export type ShipRow = typeof ships.$inferSelect;
/** An audit row written by an enrolment token, which has no member to attribute it to. */
export type EnrolmentAuditRow = typeof auditLogs.$inferInsert;

/** The unlocked reads a check of enrolments makes, and the agent operations it runs on them. */
export interface EnrolmentCheckEdits {
  readonly fleet: (organisationId: string, fleetId: string) => Query<FleetRow | undefined>;
  readonly agents: AgentCatalogueEdits;
}

/** The operations of one enrolment, each run in the transaction its store opened. */
export interface EnrolmentRedemptionEdits extends EnrolmentCheckEdits {
  /** The token of the organisation with this ID, under the transaction's lock. */
  readonly lockToken: (organisationId: string, tokenId: string) => Query<TokenRow | undefined>;
  /** The token's fleet, under the transaction's lock. */
  readonly lockFleet: (organisationId: string, fleetId: string) => Query<FleetRow | undefined>;
  /** The fleet's ship with this name, created if it is new. Undefined if it cannot be read back. */
  readonly placeShip: (
    organisationId: string,
    fleetId: string,
    name: string,
  ) => Query<ShipRow | undefined>;
  readonly credentials: CredentialEdits;
  /** Uses one of the token's uses and returns the new count. */
  readonly useToken: (tokenId: string) => Query<number>;
  readonly audit: (rows: EnrolmentAuditRow[]) => Query<void>;
}

export interface EnrolmentRedemptionStore {
  /** Runs a check's reads without a write lock. */
  readonly read: <A, E>(
    work: (reads: EnrolmentCheckEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
  /**
   * Runs an enrolment in one transaction. PostgreSQL first takes the organisation's lock;
   * SQLite's `BEGIN IMMEDIATE` already holds the write lock for the whole transaction.
   */
  readonly transaction: <A, E>(
    organisationId: string,
    work: (tx: EnrolmentRedemptionEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
