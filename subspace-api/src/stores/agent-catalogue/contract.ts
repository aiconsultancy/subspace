import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { users } from "../../schema";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** An agent's row as the catalogue reads and writes it. */
export type AgentRow = typeof users.$inferSelect;
/** The values of a new agent row. */
export type AgentInsert = typeof users.$inferInsert;
/** The columns an agent registration or lifecycle change sets; the version and update time follow. */
export type AgentUpdate = Partial<
  Pick<
    AgentInsert,
    | "displayName"
    | "agentRank"
    | "agentFleet"
    | "agentFleetId"
    | "agentShip"
    | "agentShipId"
    | "agentModel"
    | "agentIrcNick"
    | "username"
    | "subject"
    | "active"
    | "deactivatedAt"
    | "deactivatedById"
  >
>;

export interface OfficerFleet {
  readonly id: string;
  readonly slug: string;
  readonly organisationId: string;
}

export interface OfficerShip {
  readonly id: string;
  readonly name: string;
}

/** An agent of a name, with its fleet's current slug, for a refusal that names it. */
export interface AgentHolder {
  readonly agent: AgentRow;
  readonly fleet: string | null;
}

/** Who holds a name, in the words a refusal uses. */
export interface HolderSummary {
  readonly displayName: string;
  readonly agentRank: string | null;
  readonly active: boolean;
  readonly fleet: string | null;
}

/** A row that holds one of a claim's names, IRC nick or subject. */
export interface NameHolder extends HolderSummary {
  readonly subject: string;
  readonly agentIrcNick: string | null;
  readonly username: string | null;
}

/**
 * The names and subject a registration claims. `nameKey` and `nickKey` are canonical ASCII
 * forms; `displayName` is the raw name, which the engine compares by its own key. `excludeId`
 * is the record being edited.
 */
export interface NameClaim {
  readonly subject: string;
  readonly displayName: string;
  readonly nameKey: string;
  readonly nickKey: string | null;
  readonly newName: boolean;
  readonly newNick: boolean;
  readonly excludeId?: string;
}

/**
 * The operations of one agent write transaction. Each backend's transaction supplies the locks
 * its organisation row relies on, or the write lock where it holds one instead.
 */
export interface AgentCatalogueEdits {
  /** The agent of this name in the organisation, compared by the engine's name key. */
  readonly agentNamed: (organisationId: string, name: string) => Query<AgentHolder | undefined>;
  /** The fleet's active rear admirals and captains: never its crew, service identities or people. */
  readonly fleetOfficers: (organisationId: string, fleetId: string) => Query<readonly AgentRow[]>;
  /** Up to eight rows that hold one of the claim's names, nick or subject. */
  readonly claimants: (organisationId: string, claim: NameClaim) => Query<readonly NameHolder[]>;
  /** The record that retired a name, if another record did, so it may not be given to it. */
  readonly retiredHolder: (
    organisationId: string,
    name: string,
    userId: string | undefined,
  ) => Query<HolderSummary | undefined>;
  /** Inserts an agent, or returns undefined when another writer took its subject. */
  readonly insertAgent: (values: AgentInsert) => Query<AgentRow | undefined>;
  /** Updates the agent read in this locked transaction and increments its version. */
  readonly updateAgent: (old: AgentRow, change: AgentUpdate) => Query<AgentRow | undefined>;
}

/** The agent catalogue operations a backend provides. */
export interface AgentCatalogueStore {
  readonly transaction: <A, E>(
    work: (edits: AgentCatalogueEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
