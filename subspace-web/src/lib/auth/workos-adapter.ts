import {
  AuthenticationRequiredError,
  TokenUnavailableError,
  readiness,
  redirectUri,
} from "./adapter.ts";

import type { WorkosProvider } from "@/lib/runtime-config.ts";
import type { AuthAccount, AuthAdapter } from "./adapter.ts";

/** The parts of an AuthKit user the adapter reads. */
export interface WorkosUser {
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly email: string;
}

/** The parts of an AuthKit client the adapter uses, so tests can fake it. */
export interface WorkosClient {
  readonly getUser: () => WorkosUser | null;
  readonly signIn: () => Promise<void>;
  readonly signOut: (options: { returnTo: string }) => void;
  readonly getAccessToken: (options: {
    forceRefresh: boolean;
  }) => Promise<string>;
}

export interface WorkosClientOptions {
  redirectUri: string;
  devMode: boolean;
  apiHostname?: string;
}

/** AuthKit's client factory and the reader for its errors. */
export interface WorkosLibrary {
  /**
   * Builds the client. On `/auth/callback` it also exchanges the code from
   * the redirect for a session.
   */
  readonly createClient: (
    clientId: string,
    options: WorkosClientOptions,
  ) => Promise<WorkosClient>;
  /** The error means the person must sign in again, not that a refresh may pass. */
  readonly needsSignIn: (error: unknown) => boolean;
}

function accountOf(client: WorkosClient): AuthAccount | null {
  const user = client.getUser();

  if (!user) return null;

  const name = [user.firstName, user.lastName]
    .filter((part) => part !== null && part !== "")
    .join(" ");

  return { name: name === "" ? null : name, username: user.email };
}

/**
 * The WorkOS adapter over AuthKit. The client is built once, on first use,
 * and every method awaits that one readiness promise.
 */
export function workosAdapter(
  provider: WorkosProvider,
  { createClient, needsSignIn }: WorkosLibrary,
): AuthAdapter {
  let forceRefresh = false;

  const ready = readiness(async () => {
    const options: WorkosClientOptions = {
      redirectUri: redirectUri(),
      devMode: provider.apiHostname === null,
    };

    if (provider.apiHostname !== null)
      options.apiHostname = provider.apiHostname;

    return createClient(provider.clientId, options);
  });

  return {
    kind: "workos",

    async initialise() {
      return accountOf(await ready());
    },

    async signIn() {
      const client = await ready();

      await client.signIn();

      return null;
    },

    async signOut() {
      const client = await ready();

      /*
       * Back to the redirect URI, which sends a signed-out visitor to sign
       * in. WorkOS checks it against its list of sign-out redirects.
       */
      client.signOut({ returnTo: redirectUri() });
    },

    async getAccessToken() {
      const client = await ready();

      try {
        const token = await client.getAccessToken({ forceRefresh });

        forceRefresh = false;

        return token;
      } catch (error) {
        if (needsSignIn(error)) throw new AuthenticationRequiredError();

        throw new TokenUnavailableError();
      }
    },

    onUnauthorised() {
      forceRefresh = true;

      return "expired";
    },
  };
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

  return workosAdapter(provider, {
    createClient: authKit.createClient,
    needsSignIn: (error) =>
      error instanceof authKit.LoginRequiredError ||
      error instanceof authKit.NoSessionError ||
      (error instanceof authKit.RefreshError && !error.isTransient),
  });
}
