import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AuditActor, AuditFields } from "../audit/contract";
import type { enrolmentTokens } from "../../schema";

export type TokenRow = typeof enrolmentTokens.$inferSelect;
/** A grant row with the ID it is issued under, which the caller always supplies. */
export type NewTokenRow = typeof enrolmentTokens.$inferInsert & { readonly id: string };

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The reads that issuing, listing and revoking a fleet's enrolment tokens make. */
export interface EnrolmentTokenReads {
  /** The organisation's fleet with this ID or slug, or undefined when there is none. */
  readonly fleet: (
    organisationId: string,
    reference: string,
  ) => Query<{ readonly id: string } | undefined>;
  /** A fleet's tokens, newest first, revoked and spent ones included. */
  readonly tokens: (organisationId: string, fleetId: string) => Query<readonly TokenRow[]>;
}

/** The operations of one issue or revocation, each run in the transaction its store opened. */
export interface EnrolmentTokenEdits extends EnrolmentTokenReads {
  readonly lockOrganisation: (organisationId: string) => Query<void>;
  /** The token of the fleet with this ID, under the transaction's lock: undefined when there is none. */
  readonly lockToken: (
    organisationId: string,
    fleetId: string,
    tokenId: string,
  ) => Query<TokenRow | undefined>;
  readonly insert: (row: NewTokenRow) => Query<TokenRow>;
  readonly revoke: (tokenId: string, revokedById: string, now: Date) => Query<TokenRow>;
  readonly audit: (actor: AuditActor, fields: AuditFields) => Query<void>;
}

export interface EnrolmentTokenStore {
  readonly reads: EnrolmentTokenReads;
  /** Runs the work in one transaction; PostgreSQL takes whatever locks the work asks for. */
  readonly transaction: <A, E>(
    work: (tx: EnrolmentTokenEdits) => Effect.Effect<A, E>,
  ) => Effect.Effect<A, E | SqlError | EffectDrizzleQueryError>;
}
