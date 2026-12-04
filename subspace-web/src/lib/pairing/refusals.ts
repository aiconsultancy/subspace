/**
 * Why pairing this browser did not work. The API's refusals of a redemption
 * carry a stable problem `type`; the rest are found here before or after
 * the request. The sign-in page words each one for the person.
 */
export type PairingRefusal =
  /** The text does not have an invite's shape; nothing was sent. */
  | "invalidInvite"
  /** 400 `invalid-request`: a field, or the certificate, was not accepted. */
  | "invalidRequest"
  /** 401 `pairing-invite-unusable`: unknown, expired, revoked, used, or the person can no longer pair. */
  | "inviteUnusable"
  /** 409 `credential-conflict`: this key's certificate is already registered. */
  | "credentialConflict"
  /** 404 `pairing-unavailable`, or the probe says pairing is off. */
  | "unavailable"
  /** This browser can make no key the API accepts. */
  | "unsupportedBrowser"
  /** This browser does not let the app keep a key (no IndexedDB). */
  | "storageUnavailable"
  /** Subspace could not be reached before anything was sent. */
  | "network"
  /** The redemption was sent but its outcome is unknown; the key is kept. */
  | "unconfirmed";

/** The problem types of a refused redemption, from the API's README. */
export const redemptionProblemTypes: Readonly<Record<string, PairingRefusal>> =
  {
    "urn:subspace:problem:invalid-request": "invalidRequest",
    "urn:subspace:problem:pairing-invite-unusable": "inviteUnusable",
    "urn:subspace:problem:credential-conflict": "credentialConflict",
    "urn:subspace:problem:pairing-unavailable": "unavailable",
  };

/** Pairing did not work; `reason` says why. */
export class PairingRefusedError extends Error {
  public readonly reason: PairingRefusal;

  public constructor(reason: PairingRefusal) {
    super(`Pairing was refused (${reason}).`);
    this.name = "PairingRefusedError";
    this.reason = reason;
  }
}
