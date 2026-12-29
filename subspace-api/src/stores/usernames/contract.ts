import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Provider } from "../../config";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** An organisation as a provider account names it. */
export type OrganisationRef = {
  readonly provider: Provider;
  readonly externalOrganisation: string;
};

/** The fields of a record whose username may change, as the caller's transaction read them. */
export interface UsernameRecord {
  readonly id: string;
  readonly version: number;
  readonly username: string | null;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
  /** Whether it is a service identity, whose username never changes (`service-identity.ts`). */
  readonly service: boolean;
}

export interface UsernameAccount extends UsernameRecord {
  readonly role: "member" | "admin";
  readonly tokenRole: "member" | "admin" | null;
  readonly active: boolean;
}

/** The record that retired a name, for a refusal that names it. */
export interface RetiredHolder {
  readonly displayName: string;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly active: boolean;
  readonly fleet: string | null;
}

/** The part of an audit row that a username command supplies. The command attributes the rest. */
export interface CommandAudit {
  readonly action: string;
  readonly entityId: string | null;
  readonly summary: string;
  readonly changes: Record<string, unknown>;
}

/**
 * The operations of one username transaction, bound to a backend's transaction. The caller opens
 * that transaction and holds the write lock for it: PostgreSQL's organisation row lock, or SQLite's
 * `BEGIN IMMEDIATE`. Operations never open a transaction themselves, so a caller that is already in
 * one validates and allocates names with its own edits.
 */
export interface UsernameEdits {
  /** Serialises username changes in an organisation until the transaction ends. */
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  /** The organisation a provider account names, locked for the transaction; undefined when absent. */
  readonly organisation: (ref: OrganisationRef) => Query<string | undefined>;
  readonly recordOf: (
    organisationId: string,
    reference: { subject: string } | { userId: string },
  ) => Query<UsernameAccount | undefined>;
  /** Whether a record other than `userId` holds the lower-case `key` as its username, IRC nick or agent name. */
  readonly nameHeldByAnother: (
    organisationId: string,
    key: string,
    userId: string,
  ) => Query<boolean>;
  /** Whether a record other than `userId` holds the lower-case `key` as its username. */
  readonly usernameHeldByAnother: (
    organisationId: string,
    key: string,
    userId: string,
  ) => Query<boolean>;
  /** The lower-case `keys` that a record holds as a username, IRC nick or agent name, or that are retired. */
  readonly takenNames: (
    organisationId: string,
    keys: readonly string[],
  ) => Query<ReadonlySet<string>>;
  /** Whether a record other than `userId` retired the name; any record when `userId` is undefined. */
  readonly retiredByAnother: (
    organisationId: string,
    name: string,
    userId: string | undefined,
  ) => Query<boolean>;
  readonly retiredHolder: (
    organisationId: string,
    name: string,
    userId: string | undefined,
  ) => Query<RetiredHolder | undefined>;
  /** Removes a name from the retired list, and returns the record that retired it. */
  readonly releaseRetired: (organisationId: string, name: string) => Query<string | undefined>;
  /**
   * Gives `record` the name, retiring the name it held before. Returns false, changing nothing,
   * when another record retired the name; PostgreSQL's trigger refuses it with an error instead.
   */
  readonly changeUsername: (
    organisationId: string,
    record: UsernameRecord,
    name: string,
  ) => Query<boolean>;
  readonly audit: (organisationId: string, fields: CommandAudit) => Query<void>;
}
