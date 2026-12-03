/** A token ID presented by a credential, and the instant after which its record may be removed. */
export interface TokenClaim {
  readonly credentialId: string;
  readonly jti: string;
  readonly expiresAt: Date;
}

/** Whether the token ID was newly recorded for the credential, or was already present. */
export type TokenClaimOutcome = "accepted" | "replayed";
