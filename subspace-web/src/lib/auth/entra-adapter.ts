import {
  AuthenticationRequiredError,
  SignInCancelledError,
  TokenUnavailableError,
  redirectUri,
} from "./adapter.ts";

import type { EntraProvider } from "@/lib/runtime-config.ts";
import type { PublicClientApplication } from "@azure/msal-browser";
import type { AuthAccount, AuthAdapter } from "./adapter.ts";

type Client = PublicClientApplication;

type Account = NonNullable<ReturnType<Client["getActiveAccount"]>>;

function accountOf(account: Account | null): AuthAccount | null {
  if (!account) return null;

  return { name: account.name ?? null, username: account.username };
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
      postLogoutRedirectUri: `${globalThis.location.origin}/sign-in`,
    },
    cache: { cacheLocation: "sessionStorage" },
  });

  const scopes = [provider.scope];

  function account() {
    return client.getActiveAccount() ?? client.getAllAccounts()[0] ?? null;
  }

  return {
    kind: "entra",

    async initialise() {
      await client.initialize();

      try {
        const result = await client.handleRedirectPromise();

        if (result?.account) client.setActiveAccount(result.account);
      } catch (error) {
        if (
          error instanceof msal.AuthError &&
          ["user_cancelled", "access_denied"].includes(error.errorCode)
        )
          throw new SignInCancelledError();

        throw error;
      }

      return accountOf(account());
    },

    async signIn() {
      await client.loginRedirect({ scopes });

      return null;
    },

    async signOut() {
      const current = account();

      await client.logoutRedirect(current ? { account: current } : {});
    },

    async getAccessToken() {
      const current = account();

      if (!current) throw new AuthenticationRequiredError();

      try {
        const result = await client.acquireTokenSilent({
          scopes,
          account: current,
        });

        return result.accessToken;
      } catch (error) {
        if (error instanceof msal.InteractionRequiredAuthError)
          throw new AuthenticationRequiredError();

        throw new TokenUnavailableError();
      }
    },

    onUnauthorised() {
      // MSAL refreshes on its own; a 401 with a fresh token means sign in again.
    },
  };
}
