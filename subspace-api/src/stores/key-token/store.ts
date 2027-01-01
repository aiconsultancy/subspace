import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { agentCredentials, organisations, users } from "../../schema";
import type { TokenClaim, TokenClaimOutcome } from "../token-replay/claim";

/** A failure of the database itself. The key token policy reports it as a server error. */
export type KeyTokenStoreError = EffectDrizzleQueryError | SqlError;

/** A credential with its member, the member's organisation provider, and the names of their fleet and ship. */
export interface KeyCredentialRecord {
  readonly credential: Pick<
    typeof agentCredentials.$inferSelect,
    "id" | "scopes" | "algorithm" | "publicKey"
  >;
  readonly activityAt?: Date | null;
  readonly member: typeof users.$inferSelect;
  readonly provider: (typeof organisations.$inferSelect)["provider"];
  readonly fleet: string | null;
  readonly ship: string | null;
  /** The project a service identity is confined to, or null for any other member. */
  readonly serviceProjectId: string | null;
  /** The person a service identity's decisions are assigned to, or null for any other member. */
  readonly serviceAssigneeId: string | null;
  readonly serviceEnrolledById: string | null;
  /** Whether service identities are enabled for the installation; null before its migration. */
  readonly serviceEnabled: boolean | null;
}

/** An active credential, and whether `touch` would update it now by the database clock. */
export type ActiveKeyCredential = KeyCredentialRecord & { readonly stampDue: boolean };

/** The operations key token verification needs, each implemented natively by a backend. */
export interface KeyTokenStore {
  /** The active credentials with a fingerprint: one is accepted, and any other count is refused. */
  readonly findCredentials: (
    fingerprint: string,
  ) => Effect.Effect<readonly ActiveKeyCredential[], KeyTokenStoreError>;
  /**
   * The revoked credentials with a fingerprint, read only when no active one has it, so that a
   * token that still verifies under a revoked key is told apart from an invalid one.
   */
  readonly findRevokedCredentials: (
    fingerprint: string,
  ) => Effect.Effect<readonly KeyCredentialRecord[], KeyTokenStoreError>;
  readonly claim: (claim: TokenClaim) => Effect.Effect<TokenClaimOutcome, KeyTokenStoreError>;
  /** Stamps the last use unless a concurrent request already did. */
  readonly touch: (credentialId: string) => Effect.Effect<void, KeyTokenStoreError>;
  readonly prune: () => Effect.Effect<void, KeyTokenStoreError>;
}
