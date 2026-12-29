import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { InitiativeMemberRole } from "../../initiative-contract";
import type { initiatives } from "../../schema";

export type MembershipRole = typeof InitiativeMemberRole.Type;
export type InitiativeRow = typeof initiatives.$inferSelect;

/** The membership and account fields that decide whether a caller may administer a roster. */
export type RosterActor = {
  readonly role: "admin" | "member";
  readonly tokenRole: "admin" | "member" | null;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
  readonly active: boolean;
};

export type RosterPerson = { readonly userId: string; readonly displayName: string };
export type RosterEntry = RosterPerson & { readonly role: MembershipRole };

/** An active human of the organisation, keyed for the people view's paging. */
export type PersonRow = {
  readonly id: string;
  readonly displayName: string;
  readonly username: string | null;
  readonly email: string | null;
  readonly isAdmin: boolean;
  readonly isAdminForAllSignIns: boolean;
  readonly lastActiveAt: Date | null;
  readonly key: string;
};
export type PeopleScope = {
  readonly q?: string;
  readonly withoutAccess: boolean;
  readonly useTokenRole: boolean;
};
export type PersonMembership = {
  readonly userId: string;
  readonly initiativeId: string;
  readonly role: MembershipRole;
};
export type PersonProjectMembership = {
  readonly userId: string;
  readonly projectId: string;
  readonly role: MembershipRole;
};
export type PersonOwnership = { readonly userId: string; readonly id: string };

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/**
 * The reads and writes one roster operation makes in one transaction. Ids are canonical lower-case
 * UUIDs at this boundary. A write is only made inside a transaction that holds the lock.
 */
export interface RosterEdits {
  readonly actor: (organisationId: string, userId: string) => Query<RosterActor | undefined>;
  readonly initiative: (organisationId: string, id: string) => Query<InitiativeRow | undefined>;
  /** Direct memberships after `after` in userId order, at most `take` of them. */
  readonly roster: (
    organisationId: string,
    initiativeId: string,
    after: string | undefined,
    take: number,
  ) => Query<readonly RosterEntry[]>;
  readonly membership: (
    organisationId: string,
    initiativeId: string,
    userId: string,
  ) => Query<MembershipRole | undefined>;
  /** An active human or agent of the organisation, as the roster names members. */
  readonly activeUser: (organisationId: string, userId: string) => Query<RosterPerson | undefined>;
  readonly upsertMembership: (
    organisationId: string,
    initiativeId: string,
    userId: string,
    role: MembershipRole,
  ) => Query<void>;
  readonly deleteMembership: (
    organisationId: string,
    initiativeId: string,
    userId: string,
  ) => Query<void>;
  readonly setVersion: (organisationId: string, id: string, version: number) => Query<void>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
  /** Active humans in bytewise key order, optionally limited to people with no access. */
  readonly people: (
    organisationId: string,
    scope: PeopleScope,
    after: string | undefined,
    take: number,
  ) => Query<readonly PersonRow[]>;
  readonly personMemberships: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly PersonMembership[]>;
  readonly personProjectMemberships: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly PersonProjectMembership[]>;
  readonly personOwnerships: (
    organisationId: string,
    userIds: readonly string[],
  ) => Query<readonly PersonOwnership[]>;
}

export type RosterTransactionKind = "read" | "write";

export interface RosterStore {
  /**
   * A read runs in one snapshot. A write takes the organisation's lock before its first read and
   * holds it to commit, so the caller's refusals see the rows the write then changes.
   */
  readonly transaction: <A, E>(
    work: (edits: RosterEdits) => Effect.Effect<A, E>,
    organisationId: string,
    kind: RosterTransactionKind,
  ) => Effect.Effect<A, E | EffectDrizzleQueryError | SqlError>;
}
