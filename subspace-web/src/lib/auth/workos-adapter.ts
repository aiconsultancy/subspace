import { writeStored } from "@/lib/storage.ts";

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
  /** The WorkOS user ID: the subject of the user's access tokens. */
  readonly id: string;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly email: string;
}

/** The parts of an AuthKit client the adapter uses, so tests can fake it. */
export interface WorkosClient {
  readonly getUser: () => WorkosUser | null;
  readonly signIn: () => Promise<void>;
  readonly signOut: (options: { returnTo: string }) => void;
  /** Stops renewing and forgets the session AuthKit holds in memory. */
  readonly dispose: () => void;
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
  /** The subject (`sub`) of an access token, or null when it has none. */
  readonly subjectOf: (accessToken: string) => string | null;
  /**
   * Removes what AuthKit keeps in this browser's storage for the client:
   * the refresh token (without a custom domain) and this tab's
   * organisation.
   */
  readonly clearStored: (clientId: string) => void;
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
 *
 * Without a custom AuthKit domain, AuthKit keeps the refresh token in
 * `localStorage`, shared by every tab. If someone signs out in another tab
 * and someone else signs in there, this tab's next renewal would bring the
 * other person's token while the page still shows the first. So every
 * token must belong to the person the session started with; one that does
 * not ends the session and asks for sign-in.
 */
export function workosAdapter(
  provider: WorkosProvider,
  { createClient, needsSignIn, subjectOf, clearStored }: WorkosLibrary,
): AuthAdapter {
  let forceRefresh = false;
  /** Whose session this page holds: the user ID it started with. */
  let subject: string | null = null;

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
      const client = await ready();

      subject = client.getUser()?.id ?? null;

      return accountOf(client);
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

    async forgetLocally() {
      const client = await ready();

      client.dispose();
      clearStored(provider.clientId);
      subject = null;
    },

    async getAccessToken() {
      const client = await ready();

      let token: string;

      try {
        token = await client.getAccessToken({ forceRefresh });
        forceRefresh = false;
      } catch (error) {
        if (needsSignIn(error)) throw new AuthenticationRequiredError();

        throw new TokenUnavailableError();
      }

      const owner = subjectOf(token);

      subject ??= owner;

      if (owner === null || owner !== subject)
        throw new AuthenticationRequiredError(
          "Someone else signed in in another tab.",
          "accountChanged",
        );

      return token;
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
    clearStored: (clientId) => {
      // AuthKit's own storage keys, as its sign-out removes them.
      writeStored("local", `workos:refresh-token:${clientId}`, null);
      writeStored("local", "workos:refresh-token", null);
      writeStored("session", `workos-org-id:${clientId}`, null);
      writeStored("session", "workos_organization_id", null);
    },
    subjectOf: (accessToken) => {
      try {
        return authKit.getClaims(accessToken).sub;
      } catch {
        return null;
      }
    },
  });
}
