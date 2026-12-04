import {
  AuthError,
  BrowserAuthError,
  InteractionRequiredAuthError,
  ServerError,
} from "@azure/msal-browser";
import { describe, expect, it, vi } from "vitest";

import {
  AuthenticationRequiredError,
  SignInCancelledError,
  TokenUnavailableError,
} from "./adapter.ts";
import { entraAdapter, msalErrorReaders } from "./entra-adapter.ts";

import type { EntraProvider } from "@/lib/runtime-config.ts";
import type {
  EntraAccount,
  EntraClient,
  EntraLibrary,
} from "./entra-adapter.ts";

const provider: EntraProvider = {
  kind: "entra",
  clientId: "00000000-0000-4000-8000-000000000001",
  tenantId: "00000000-0000-4000-8000-000000000002",
  scope: "api://00000000-0000-4000-8000-000000000003/API.Access",
};

const ada: EntraAccount = { name: "Ada Kim", username: "ada@example.test" };

class CancelledError extends Error {}

class InteractionError extends Error {}

interface FakeOptions {
  /** What the redirect back from Microsoft gives. */
  readonly redirect?: () => Promise<{ account: EntraAccount | null } | null>;
  readonly token?: () => Promise<{ accessToken: string }>;
  /** How MSAL's errors are read; the test's own classes by default. */
  readonly readers?: Pick<
    EntraLibrary<EntraAccount>,
    "isCancellation" | "needsInteraction"
  >;
}

/** An MSAL client that refuses everything until `initialize` has finished, as MSAL does. */
function fakeMsal({
  redirect = async () => null,
  token = async () => ({ accessToken: "token-1" }),
  readers = {
    isCancellation: (error) => error instanceof CancelledError,
    needsInteraction: (error) => error instanceof InteractionError,
  },
}: FakeOptions = {}) {
  let initialised = false;
  let active: EntraAccount | null = null;

  function needInitialised() {
    if (!initialised)
      throw new Error("uninitialized_public_client_application");
  }

  const client = {
    initialize: vi.fn<EntraClient<EntraAccount>["initialize"]>(async () => {
      await Promise.resolve();
      initialised = true;
    }),
    handleRedirectPromise: vi.fn<
      EntraClient<EntraAccount>["handleRedirectPromise"]
    >(async () => {
      needInitialised();

      return redirect();
    }),
    getActiveAccount: () => active,
    getAllAccounts: () => (active ? [active] : []),
    setActiveAccount: (account: EntraAccount | null) => {
      active = account;
    },
    loginRedirect: vi.fn<EntraClient<EntraAccount>["loginRedirect"]>(
      async () => {
        needInitialised();
      },
    ),
    logoutRedirect: vi.fn<EntraClient<EntraAccount>["logoutRedirect"]>(
      async () => {
        needInitialised();
      },
    ),
    clearCache: vi.fn<EntraClient<EntraAccount>["clearCache"]>(async () => {
      needInitialised();
      active = null;
    }),
    acquireTokenSilent: vi.fn<EntraClient<EntraAccount>["acquireTokenSilent"]>(
      async () => {
        needInitialised();

        return token();
      },
    ),
  } satisfies EntraClient<EntraAccount>;

  const adapter = entraAdapter(provider, { client, ...readers });

  return { client, adapter };
}

describe("the Entra adapter", () => {
  it("initialises MSAL before signing in on a fresh adapter", async () => {
    const { client, adapter } = fakeMsal();

    await expect(adapter.signIn()).resolves.toBeNull();

    expect(client.initialize).toHaveBeenCalledTimes(1);
    expect(client.handleRedirectPromise).toHaveBeenCalledTimes(1);
    expect(client.loginRedirect).toHaveBeenCalledWith({
      scopes: [provider.scope],
    });
  });

  it("initialises MSAL once, however many calls wait for it", async () => {
    const { client, adapter } = fakeMsal();

    await Promise.all([adapter.initialise(), adapter.signIn()]);
    await adapter.signOut();

    expect(client.initialize).toHaveBeenCalledTimes(1);
    expect(client.handleRedirectPromise).toHaveBeenCalledTimes(1);
  });

  it("comes back to the registered callback after signing out", async () => {
    const { client, adapter } = fakeMsal({
      redirect: async () => ({ account: ada }),
    });

    await adapter.initialise();
    await adapter.signOut();

    expect(client.logoutRedirect).toHaveBeenCalledWith({
      account: ada,
      postLogoutRedirectUri: `${globalThis.location.origin}/auth/callback`,
    });
  });

  it("completes the redirect back from Microsoft on the callback", async () => {
    const { adapter } = fakeMsal({ redirect: async () => ({ account: ada }) });

    await expect(adapter.initialise()).resolves.toStrictEqual({
      name: "Ada Kim",
      username: "ada@example.test",
    });
    await expect(adapter.getAccessToken()).resolves.toBe("token-1");
  });

  it("says when the person cancelled, and can sign in again", async () => {
    const { client, adapter } = fakeMsal({
      redirect: async () => {
        throw new CancelledError("user_cancelled");
      },
    });

    await expect(adapter.initialise()).rejects.toBeInstanceOf(
      SignInCancelledError,
    );
    await adapter.signIn();

    expect(client.loginRedirect).toHaveBeenCalledTimes(1);
  });

  it("asks for sign-in without an account or when MSAL needs the person", async () => {
    await expect(fakeMsal().adapter.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );

    const interaction = fakeMsal({
      redirect: async () => ({ account: ada }),
      token: async () => {
        throw new InteractionError("interaction_required");
      },
    }).adapter;

    await expect(interaction.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );

    const offline = fakeMsal({
      redirect: async () => ({ account: ada }),
      token: async () => {
        throw new Error("network");
      },
    }).adapter;

    await expect(offline.getAccessToken()).rejects.toBeInstanceOf(
      TokenUnavailableError,
    );
  });

  it("sends the person to sign in when renewal fails after the refresh token", async () => {
    const readers = msalErrorReaders({
      AuthError,
      InteractionRequiredAuthError,
    });

    async function tokenFailure(error: Error) {
      const { adapter } = fakeMsal({
        redirect: async () => ({ account: ada }),
        token: async () => {
          throw error;
        },
        readers,
      });

      try {
        return await adapter.getAccessToken();
      } catch (failure) {
        return failure;
      }
    }

    for (const error of [
      // The hidden frame's bridge never answered.
      new BrowserAuthError("timed_out", ""),
      new BrowserAuthError("redirect_bridge_empty_response", ""),
      new BrowserAuthError("iframe_closed_prematurely", ""),
      new ServerError("invalid_grant", ""),
      new InteractionRequiredAuthError("login_required", ""),
    ])
      await expect(tokenFailure(error)).resolves.toBeInstanceOf(
        AuthenticationRequiredError,
      );

    await expect(
      tokenFailure(new BrowserAuthError("no_network_connectivity", "")),
    ).resolves.toBeInstanceOf(TokenUnavailableError);
    expect(readers.isCancellation(new AuthError("user_cancelled", ""))).toBe(
      true,
    );
    expect(readers.isCancellation(new BrowserAuthError("timed_out", ""))).toBe(
      false,
    );
  });

  it("clears this tab's MSAL cache when another tab signs out", async () => {
    const { client, adapter } = fakeMsal({
      redirect: async () => ({ account: ada }),
    });

    await adapter.initialise();
    await adapter.forgetLocally();

    expect(client.clearCache).toHaveBeenCalledTimes(1);
    expect(client.logoutRedirect).not.toHaveBeenCalled();
    await expect(adapter.initialise()).resolves.toBeNull();
  });
});
