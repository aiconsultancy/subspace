import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { serviceIdentitiesDisabled } from "../service-switch/guard";
import type { AgentCatalogueEdits, AgentRow } from "../agent-catalogue/contract";
import type { AgentReadStore } from "../agent-catalogue/reads";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type AgentRank = "rearAdmiral" | "captain" | "crew";

/** An agent registration as an administrator submits it, before it is checked. */
export interface AgentRegistration {
  readonly name: string;
  readonly rank: AgentRank;
  readonly fleet?: string | null;
  readonly ship?: string | null;
  readonly fleetId?: string | null;
  readonly shipId?: string | null;
  readonly defaultModel: string;
  readonly serviceTokenClientId: string;
  readonly ircNick?: string | null;
}

export type AgentChange =
  | {
      readonly kind: "register" | "update";
      readonly registration: AgentRegistration;
      readonly version?: number;
    }
  | { readonly kind: "activate" | "deactivate"; readonly version?: number };

export interface AgentFleet {
  readonly id: string;
  readonly slug: string;
}

export interface AgentShip {
  readonly id: string;
  readonly name: string;
}

/**
 * The operations of one administrator agent change. The caller's transaction supplies the write
 * lock: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 */
export interface AgentAdministrationEdits extends AgentCatalogueEdits {
  readonly reads: (organisationId: string) => AgentReadStore;
  /** The organisation's sign-in provider, which sets the form a service token subject takes. */
  readonly signupProvider: (organisationId: string) => Query<string | undefined>;
  /** A fleet by ID or slug, with its row locked for the rest of the transaction. */
  readonly lockFleet: (
    organisationId: string,
    reference: { readonly id: string } | { readonly slug: string },
  ) => Query<AgentFleet | undefined>;
  /** A ship of the fleet by ID, with its row locked for the rest of the transaction. */
  readonly lockShip: (fleetId: string, shipId: string) => Query<AgentShip | undefined>;
  /** Creates or locks the fleet's named ship. Undefined if it cannot be read back. */
  readonly placeShip: (
    organisationId: string,
    fleetId: string,
    name: string,
  ) => Query<AgentShip | undefined>;
  readonly agentById: (organisationId: string, id: string) => Query<AgentRow | undefined>;
  /** Whether the agent is a service identity (`service-identity.ts`). */
  readonly isServiceAgent: (organisationId: string, agentId: string) => Query<boolean>;
  /** Lets this transaction reactivate the service identity, which the database otherwise refuses. */
  readonly markServiceReactivation: (
    agentId: string,
  ) => Effect.Effect<void, EffectDrizzleQueryError | ReturnType<typeof serviceIdentitiesDisabled>>;
  /** Revokes the agent's active credentials and returns the ones it revoked. */
  readonly revokeCredentials: (
    organisationId: string,
    agentId: string,
    revokedById: string,
  ) => Query<readonly { readonly id: string; readonly fingerprint: string }[]>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface AgentAdministrationStore {
  /** Whether the agent is a service identity, read outside any transaction to choose one. */
  readonly isServiceAgent: (organisationId: string, agentId: string) => Query<boolean>;
  /**
   * Runs a change in one transaction; PostgreSQL first takes the organisation's lock. Its edits
   * refuse to mark a service identity's reactivation (409).
   */
  readonly transaction: <A, E>(
    organisationId: string,
    work: (edits: AgentAdministrationEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
  /**
   * Runs a service identity's reactivation under `serviceGuardedTransaction`: the switch, then the
   * organisation's lock. Its edits mark the reactivation only if the switch was read on.
   */
  readonly reactivation: <A, E>(
    organisationId: string,
    work: (edits: AgentAdministrationEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
