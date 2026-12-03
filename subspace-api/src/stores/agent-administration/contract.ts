import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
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
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  /** The organisation's sign-in provider, which sets the form a service token subject takes. */
  readonly signupProvider: (organisationId: string) => Query<string | undefined>;
  /** A fleet by ID or slug, with its row locked for the rest of the transaction. */
  readonly lockFleet: (
    organisationId: string,
    reference: { readonly id: string } | { readonly slug: string },
  ) => Query<AgentFleet | undefined>;
  /** A ship of the fleet by ID, with its row locked for the rest of the transaction. */
  readonly lockShip: (fleetId: string, shipId: string) => Query<AgentShip | undefined>;
  /** A ship of the fleet by its name, compared without case, with its row locked. */
  readonly lockShipNamed: (fleetId: string, name: string) => Query<AgentShip | undefined>;
  /** Inserts a ship by name in the fleet, or does nothing when the name is taken there. */
  readonly insertShip: (organisationId: string, fleetId: string, name: string) => Query<void>;
  readonly agentById: (organisationId: string, id: string) => Query<AgentRow | undefined>;
  /** Revokes the agent's active credentials and returns the ones it revoked. */
  readonly revokeCredentials: (
    organisationId: string,
    agentId: string,
    revokedById: string,
  ) => Query<readonly { readonly id: string; readonly fingerprint: string }[]>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface AgentAdministrationStore {
  readonly transaction: <A, E>(
    work: (edits: AgentAdministrationEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
