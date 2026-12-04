import { describe, expect, it, vi } from "vitest";

import {
  AuthenticationRequiredError,
  TokenUnavailableError,
} from "./adapter.ts";
import { workosAdapter } from "./workos-adapter.ts";

import type { WorkosProvider } from "@/lib/runtime-config.ts";
import type {
  WorkosClient,
  WorkosLibrary,
  WorkosUser,
} from "./workos-adapter.ts";

const provider: WorkosProvider = {
  kind: "workos",
  clientId: "client_EXAMPLE",
  apiHostname: null,
};

class LoginRequired extends Error {}

interface FakeOptions {
  /** The user the client has once built: on the callback, after the code exchange. */
  readonly user?: WorkosUser | null;
  readonly token?: () => Promise<string>;
}

/** AuthKit's `createClient`, building a client that signs in and gives tokens. */
function fakeAuthKit({
  user = null,
  token = async () => "token-1",
}: FakeOptions = {}) {
  const client = {
    getUser: () => user,
    signIn: vi.fn<WorkosClient["signIn"]>(async () => {}),
    signOut: vi.fn<WorkosClient["signOut"]>(),
    getAccessToken: vi.fn<WorkosClient["getAccessToken"]>(token),
  } satisfies WorkosClient;

  const createClient = vi.fn<WorkosLibrary["createClient"]>(async () => {
    await Promise.resolve();

    return client;
  });

  const adapter = workosAdapter(provider, {
    createClient,
    needsSignIn: (error) => error instanceof LoginRequired,
  });

  return { client, createClient, adapter };
}

describe("the WorkOS adapter", () => {
  it("builds the client before signing in on a fresh adapter", async () => {
    const { client, createClient, adapter } = fakeAuthKit();

    await expect(adapter.signIn()).resolves.toBeNull();

    expect(createClient).toHaveBeenCalledWith("client_EXAMPLE", {
      redirectUri: `${globalThis.location.origin}/auth/callback`,
      devMode: true,
    });
    expect(client.signIn).toHaveBeenCalledTimes(1);
  });

  it("comes back to the registered callback after signing out", async () => {
    const { client, adapter } = fakeAuthKit({
      user: { firstName: "Ada", lastName: "Kim", email: "ada@example.test" },
    });

    await adapter.initialise();
    await adapter.signOut();

    expect(client.signOut).toHaveBeenCalledWith({
      returnTo: `${globalThis.location.origin}/auth/callback`,
    });
  });

  it("builds one client, however many calls wait for it", async () => {
    const { createClient, adapter } = fakeAuthKit();

    await Promise.all([
      adapter.initialise(),
      adapter.signIn(),
      adapter.getAccessToken(),
    ]);

    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("builds the client again after it failed to start", async () => {
    const { client } = fakeAuthKit();

    const createClient = vi
      .fn<WorkosLibrary["createClient"]>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(client);

    const adapter = workosAdapter(provider, {
      createClient,
      needsSignIn: () => false,
    });

    await expect(adapter.initialise()).rejects.toThrow("offline");
    await expect(adapter.initialise()).resolves.toBeNull();

    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it("completes the redirect back from WorkOS on the callback", async () => {
    const { adapter } = fakeAuthKit({
      user: { firstName: "Ada", lastName: "Kim", email: "ada@example.test" },
    });

    await expect(adapter.initialise()).resolves.toStrictEqual({
      name: "Ada Kim",
      username: "ada@example.test",
    });
    await expect(adapter.getAccessToken()).resolves.toBe("token-1");
  });

  it("uses a custom AuthKit domain when there is one", async () => {
    const createClient = vi.fn<WorkosLibrary["createClient"]>(
      async () => fakeAuthKit().client,
    );

    await workosAdapter(
      { ...provider, apiHostname: "auth.example.com" },
      { createClient, needsSignIn: () => false },
    ).initialise();

    expect(createClient).toHaveBeenCalledWith("client_EXAMPLE", {
      redirectUri: `${globalThis.location.origin}/auth/callback`,
      devMode: false,
      apiHostname: "auth.example.com",
    });
  });

  it("refreshes after a 401 and reads AuthKit's errors", async () => {
    const { client, adapter } = fakeAuthKit();

    expect(adapter.onUnauthorised()).toBe("expired");
    await adapter.getAccessToken();
    await adapter.getAccessToken();

    expect(client.getAccessToken.mock.calls).toStrictEqual([
      [{ forceRefresh: true }],
      [{ forceRefresh: false }],
    ]);

    const signedOut = fakeAuthKit({
      token: async () => {
        throw new LoginRequired("login required");
      },
    }).adapter;

    await expect(signedOut.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );

    const offline = fakeAuthKit({
      token: async () => {
        throw new Error("network");
      },
    }).adapter;

    await expect(offline.getAccessToken()).rejects.toBeInstanceOf(
      TokenUnavailableError,
    );
  });
});
