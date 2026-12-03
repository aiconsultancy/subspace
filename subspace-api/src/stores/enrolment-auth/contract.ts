import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { TokenRow } from "../enrolment-tokens/contract";

/** A failure of the database itself. The enrolment token policy reports it as a server error. */
export type EnrolmentAuthStoreError = EffectDrizzleQueryError | SqlError;

/** The read that authenticates an enrolment token, taken without a lock. */
export interface EnrolmentAuthStore {
  /** The grant with this ID, revoked and spent ones included, or undefined when there is none. */
  readonly findGrant: (
    tokenId: string,
  ) => Effect.Effect<TokenRow | undefined, EnrolmentAuthStoreError>;
}
