import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../../initiative-policy";
import type { problem } from "../../problems";
import type { initiatives } from "../../schema";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { editInitiativeCatalogue } from "../initiative-repositories";
import type { FleetOwnershipReads } from "../fleet-ownership/contract";
import type { MembershipRole } from "../initiative-members/contract";
import type {
  InitiativeReadError,
  InitiativeRow,
  InitiativeRows,
  readInitiativeWith,
} from "../initiative-reads/reads";

export type InitiativeInsert = typeof initiatives.$inferInsert;
export type { InitiativeRow };

/** The columns one change sets. The change bumps the version and stamps the update time itself. */
export type InitiativeChanges = Partial<
  Pick<
    InitiativeInsert,
    | "name"
    | "channels"
    | "description"
    | "ownerId"
    | "parentId"
    | "fleetId"
    | "status"
    | "targetDate"
    | "archived"
  >
>;

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * The reads and writes one initiative change makes in one transaction. The caller holds the write
 * lock for the whole change: PostgreSQL's organisation row lock, or SQLite's BEGIN IMMEDIATE.
 * `policy` is the shared access check for the caller over `rows`. `requireAdmin` rechecks the
 * stored actor under that lock, so a role or activity change made meanwhile is seen here.
 */
export interface InitiativeEdits {
  readonly rows: (organisationId: string) => Query<InitiativeRows>;
  readonly policy: (
    member: Member,
    rows: InitiativeRows,
  ) => Effect.Effect<InitiativePolicy, InitiativeReadError>;
  readonly requireAdmin: (
    member: Member,
  ) => Effect.Effect<void, EffectDrizzleQueryError | ReturnType<typeof problem<403>>>;
  /** The ownership reads that the fleet reparent policy makes under the same lock. */
  readonly ownership: FleetOwnershipReads;
  /** The active members among the IDs, one row each. `humanOnly` leaves out agents. */
  readonly activeUsers: (
    organisationId: string,
    ids: readonly string[],
    humanOnly: boolean,
  ) => Query<readonly { readonly id: string }[]>;
  readonly fleetExists: (organisationId: string, id: string) => Query<boolean>;
  readonly repositories: ReturnType<typeof editInitiativeCatalogue>;
  readonly replaceFleetLinks: (
    organisationId: string,
    initiativeId: string,
    fleetIds: readonly string[],
  ) => Query<void>;
  readonly memberships: (
    organisationId: string,
    initiativeId: string,
  ) => Query<readonly { readonly userId: string; readonly role: MembershipRole }[]>;
  readonly insertInitiative: (values: InitiativeInsert) => Query<InitiativeRow | undefined>;
  readonly insertMemberships: (
    organisationId: string,
    initiativeId: string,
    userIds: readonly string[],
  ) => Query<void>;
  readonly deleteMemberships: (
    organisationId: string,
    initiativeId: string,
    userIds: readonly string[],
  ) => Query<void>;
  /** Sets the columns and bumps the version and update time once. */
  readonly updateInitiative: (
    organisationId: string,
    id: string,
    changes: InitiativeChanges,
  ) => Query<void>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
  /** The initiative as the API returns it, read in the same transaction. */
  readonly read: (member: Member, id: string) => ReturnType<typeof readInitiativeWith>;
}

export interface InitiativeWriteStore {
  /** Runs the work in one transaction, after the store has taken the organisation's write lock. */
  readonly transaction: <A, E>(
    work: (edits: InitiativeEdits) => Effect.Effect<A, E>,
    organisationId: string,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
