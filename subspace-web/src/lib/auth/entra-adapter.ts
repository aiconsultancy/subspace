import {
  AuthenticationRequiredError,
  SignInCancelledError,
  TokenUnavailableError,
  readiness,
  redirectUri,
} from "./adapter.ts";

import type { EntraProvider } from "@/lib/runtime-config.ts";
import type { AuthAccount, AuthAdapter } from "./adapter.ts";

/** The parts of an MSAL account the adapter reads. */
export interface EntraAccount {
  readonly name?: string | undefined;
  readonly username: string;
}

/**
 * The parts of MSAL's `PublicClientApplication` the adapter uses, so tests
 * can give it a fake. `Account` is MSAL's own account type.
 */
export interface EntraClient<Account extends EntraAccount> {
  readonly initialize: () => Promise<void>;
  readonly handleRedirectPromise: () => Promise<{
    readonly account: Account | null;
  } | null>;
  readonly getActiveAccount: () => Account | null;
  readonly getAllAccounts: () => Account[];
  readonly setActiveAccount: (account: Account | null) => void;
  readonly loginRedirect: (request: { scopes: string[] }) => Promise<void>;
  readonly logoutRedirect: (request: {
    account?: Account;
    postLogoutRedirectUri: string;
  }) => Promise<void>;
  /** Removes accounts and tokens from MSAL's cache, without signing out at Microsoft. */
  readonly clearCache: () => Promise<void>;
  readonly acquireTokenSilent: (request: {
    scopes: string[];
    account: Account;
  }) => Promise<{ readonly accessToken: string }>;
}

/** An MSAL client and the readers for MSAL's errors. */
export interface EntraLibrary<Account extends EntraAccount> {
  readonly client: EntraClient<Account>;
  /** The person cancelled at Microsoft, or refused consent. */
  readonly isCancellation: (error: unknown) => boolean;
  /** A token needs the person to sign in again. */
  readonly needsInteraction: (error: unknown) => boolean;
}

/** The MSAL error classes the adapter reads, so tests can pass MSAL's own. */
export interface MsalErrorClasses {
  readonly AuthError: new (...args: never[]) => { readonly errorCode: string };
  readonly InteractionRequiredAuthError: new (...args: never[]) => object;
}

/**
 * MSAL's codes for a silent renewal that cannot succeed without the
 * person. MSAL renews in a hidden frame only once the refresh token has
 * stopped working (expired, revoked or missing), so a frame that fails is
 * the end of the session: it timed out (`timed_out`: the bridge never
 * answered, or Microsoft wanted the person), came back empty or broken, or
 * another renewal's frame failed and MSAL rethrew the refresh token's own
 * error.
 */
const renewalFailures: ReadonlySet<string> = new Set([
  "timed_out",
  "redirect_bridge_empty_response",
  "iframe_closed_prematurely",
  "empty_response",
  "block_iframe_reload",
  "hash_empty_error",
  "no_state_in_hash",
  "hash_does_not_contain_known_properties",
  "unable_to_parse_state",
  "state_interaction_type_mismatch",
  "invalid_grant",
  "token_refresh_required",
  "no_tokens_found",
  "refresh_token_expired",
]);

/** The readers for MSAL's errors, over MSAL's own error classes. */
export function msalErrorReaders({
  AuthError,
  InteractionRequiredAuthError,
}: MsalErrorClasses): Pick<
  EntraLibrary<EntraAccount>,
  "isCancellation" | "needsInteraction"
> {
  return {
    isCancellation: (error) =>
      error instanceof AuthError &&
      ["user_cancelled", "access_denied"].includes(error.errorCode),
    needsInteraction: (error) =>
      error instanceof InteractionRequiredAuthError ||
      (error instanceof AuthError && renewalFailures.has(error.errorCode)),
  };
}

function accountOf(account: EntraAccount | null): AuthAccount | null {
  if (!account) return null;

  return { name: account.name ?? null, username: account.username };
}

/**
 * The Entra adapter over an MSAL client. MSAL must finish `initialize()`,
 * and then handle any redirect back from Microsoft, before it does anything
 * else, so every method first awaits that one readiness promise. A failed
 * redirect is kept for `initialise` to report; it does not stop sign-in
 * from starting again.
 */
export function entraAdapter<Account extends EntraAccount>(
  provider: EntraProvider,
  { client, isCancellation, needsInteraction }: EntraLibrary<Account>,
): AuthAdapter {
  const scopes = [provider.scope];

  /** MSAL started, with the error of a redirect back that failed, if any. */
  const ready = readiness(async () => {
    await client.initialize();

    try {
      const result = await client.handleRedirectPromise();

      if (result?.account) client.setActiveAccount(result.account);

      return { redirectError: null };
    } catch (error) {
      return { redirectError: error };
    }
  });

  function account() {
    return client.getActiveAccount() ?? client.getAllAccounts()[0] ?? null;
  }

  return {
    kind: "entra",

    async initialise() {
      const { redirectError } = await ready();

      if (redirectError !== null) {
        if (isCancellation(redirectError)) throw new SignInCancelledError();

        throw redirectError instanceof Error
          ? redirectError
          : new Error("Sign-in did not complete.", { cause: redirectError });
      }

      return accountOf(account());
    },

    async signIn() {
      await ready();
      await client.loginRedirect({ scopes });

      return null;
    },

    async signOut() {
      await ready();

      const current = account();

      // Back to the registered redirect URI, which sends a signed-out visitor to sign in.
      await client.logoutRedirect({
        ...(current && { account: current }),
        postLogoutRedirectUri: redirectUri(),
      });
    },

    // MSAL's cache is in this tab's `sessionStorage`; a reload would restore it.
    async forgetLocally() {
      await ready();
      client.setActiveAccount(null);
      await client.clearCache();
    },

    async getAccessToken() {
      await ready();

      const current = account();

      if (!current) throw new AuthenticationRequiredError();

      try {
        const result = await client.acquireTokenSilent({
          scopes,
          account: current,
        });

        return result.accessToken;
      } catch (error) {
        if (needsInteraction(error)) throw new AuthenticationRequiredError();

        throw new TokenUnavailableError();
      }
    },

    onUnauthorised() {
      // MSAL refreshes on its own; a 401 with a fresh token means sign in again.
      return "expired";
    },
  };
}

/**
 * Microsoft Entra ID through MSAL, with redirects. The client ID is the
 * API's own registration (the API checks `azp`), so the token's audience
 * is the API's scope. MSAL keeps its cache in `sessionStorage`.
 */
export async function createEntraAdapter(
  provider: EntraProvider,
): Promise<AuthAdapter> {
  const msal = await import("@azure/msal-browser");

  const client = new msal.PublicClientApplication({
    auth: {
      clientId: provider.clientId,
      authority: `https://login.microsoftonline.com/${provider.tenantId}`,
      redirectUri: redirectUri(),
    },
    cache: { cacheLocation: "sessionStorage" },
  });

  return entraAdapter(provider, { client, ...msalErrorReaders(msal) });
}
