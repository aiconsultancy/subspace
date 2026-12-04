import {
  AuthenticationRequiredError,
  TokenUnavailableError,
  redirectUri,
} from "./adapter.ts";

import type { WorkosProvider } from "@/lib/runtime-config.ts";
import type { createClient } from "@workos-inc/authkit-js";
import type { AuthAccount, AuthAdapter } from "./adapter.ts";

type Client = Awaited<ReturnType<typeof createClient>>;

function accountOf(client: Client): AuthAccount | null {
  const user = client.getUser();

  if (!user) return null;

  const name = [user.firstName, user.lastName]
    .filter((part) => part !== null && part !== "")
    .join(" ");

  return { name: name === "" ? null : name, username: user.email };
}

/**
 * WorkOS AuthKit. Without a custom AuthKit domain the client runs in its
 * development mode, which keeps the refresh token in `localStorage`; with
 * one it uses the domain's cookies.
 */
export async function createWorkosAdapter(
  provider: WorkosProvider,
): Promise<AuthAdapter> {
  const authKit = await import("@workos-inc/authkit-js");
  let client: Client | null = null;
  let forceRefresh = false;

  async function ready() {
    if (client) return client;

    const options: Parameters<typeof createClient>[1] = {
      redirectUri: redirectUri(),
      devMode: provider.apiHostname === null,
    };

    if (provider.apiHostname !== null)
      options.apiHostname = provider.apiHostname;

    client = await authKit.createClient(provider.clientId, options);

    return client;
  }

  return {
    kind: "workos",

    async initialise() {
      return accountOf(await ready());
    },

    async signIn() {
      const current = await ready();

      await current.signIn();

      return null;
    },

    async signOut() {
      const current = await ready();

      current.signOut({
        returnTo: `${globalThis.location.origin}/sign-in`,
      });
    },

    async getAccessToken() {
      const current = await ready();

      try {
        const token = await current.getAccessToken({ forceRefresh });

        forceRefresh = false;

        return token;
      } catch (error) {
        if (
          error instanceof authKit.LoginRequiredError ||
          error instanceof authKit.NoSessionError
        )
          throw new AuthenticationRequiredError();

        if (error instanceof authKit.RefreshError && !error.isTransient)
          throw new AuthenticationRequiredError();

        throw new TokenUnavailableError();
      }
    },

    onUnauthorised() {
      forceRefresh = true;
    },
  };
}
