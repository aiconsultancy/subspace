import type { AuthNotice } from "./session.ts";
import type { ProviderKind } from "@/lib/runtime-config.ts";

/** Who signed in, as the identity provider describes them. */
export interface AuthAccount {
  readonly name: string | null;
  readonly username: string | null;
}

/** Development sign-in: the name and address to use, both optional. */
export interface DevSignInDetails {
  readonly kind: "dev";
  readonly name?: string | undefined;
  readonly email?: string | undefined;
}

/** Pairing: the invite, and this device's label. */
export interface PairingSignInDetails {
  readonly kind: "pairing";
  /** An invite already checked for its shape. */
  readonly invite: string;
  /** This device's label, already normalised, or null for none. */
  readonly label: string | null;
}

/** What a provider's sign-in takes; WorkOS and Entra take nothing. */
export type SignInDetails = DevSignInDetails | PairingSignInDetails;

/** A result now or later: an adapter with nothing to wait for answers at once. */
export type Awaitable<T> = T | Promise<T>;

/**
 * One identity provider. Adapters are imported lazily, so a provider's
 * library loads only when the configuration lists it and someone uses it.
 */
export interface AuthAdapter {
  readonly kind: ProviderKind;
  /**
   * Restores a session, or completes a redirect back from the provider on
   * `/auth/callback`. Resolves with the account, or null when signed out.
   */
  readonly initialise: () => Awaitable<AuthAccount | null>;
  /**
   * Starts sign-in. Redirecting providers leave the page and never resolve;
   * development sign-in resolves with the account.
   */
  readonly signIn: (details?: SignInDetails) => Promise<AuthAccount | null>;
  /** Ends the session here and, where the provider has one, there. */
  readonly signOut: () => Awaitable<void>;
  /**
   * Another tab of this browser signed out: forget this page's session and
   * everything this tab keeps for it, so a reload cannot bring it back.
   * Never asks the provider and never leaves the page; the other tab did
   * that.
   */
  readonly forgetLocally: () => Awaitable<void>;
  /**
   * A bearer token for the API. Rejects with `AuthenticationRequiredError`
   * when the person must sign in again, or `TokenUnavailableError` when a
   * refresh failed for a reason that may pass.
   */
  readonly getAccessToken: () => Awaitable<string>;
  /**
   * The API refused a token with 401: forget it, so the next one is fresh,
   * and say how the session ends: the notice for the sign-in page, or null
   * when the adapter checked again and the session still works.
   */
  readonly onUnauthorised: () => Awaitable<AuthNotice | null>;
  /**
   * Whether the browser still holds what this page signs in with; false
   * ends the session here. Checked when the tab is shown or focused again,
   * so it must be cheap. Optional: providers whose session lives in this
   * page alone need no check.
   */
  readonly stillSignedIn?: () => Awaitable<boolean>;
}

/**
 * The adapter itself asks for sign-in (no session, or a provider that
 * demands it). The session ends with `notice`, without `onUnauthorised`:
 * the API refused nothing.
 */
export class AuthenticationRequiredError extends Error {
  public readonly notice: AuthNotice;

  public constructor(
    message = "Sign in again to continue.",
    notice: AuthNotice = "expired",
  ) {
    super(message);
    this.name = "AuthenticationRequiredError";
    this.notice = notice;
  }
}

/** A token could not be fetched for now (offline, provider unavailable). */
export class TokenUnavailableError extends Error {
  public constructor(message = "A sign-in token is not available just now.") {
    super(message);
    this.name = "TokenUnavailableError";
  }
}

/** The person cancelled at the identity provider. */
export class SignInCancelledError extends Error {
  public constructor() {
    super("Sign-in was cancelled.");
    this.name = "SignInCancelledError";
  }
}

/** Where providers send the browser back after sign-in. */
export function redirectUri() {
  return `${globalThis.location.origin}/auth/callback`;
}

/**
 * One shared start-up for an adapter: the first call starts `start`, and
 * every call until it settles waits for the same promise. A start that
 * fails is forgotten, so the next call tries again.
 */
export function readiness<T>(start: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;

  async function attempt() {
    try {
      return await start();
    } catch (error) {
      pending = null;

      throw error;
    }
  }

  async function ready() {
    pending ??= attempt();

    return pending;
  }

  return ready;
}
