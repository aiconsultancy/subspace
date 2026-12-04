import { describe, expect, it, vi } from "vitest";

import {
  AuthenticationRequiredError,
  SignInCancelledError,
} from "./adapter.ts";
import { AuthSession, takeReturnUrl } from "./session.ts";
import { PairingRefusedError } from "@/lib/pairing/refusals.ts";

import type { RuntimeConfigResult } from "@/lib/runtime-config.ts";
import type { AuthAdapter } from "./adapter.ts";

const config: RuntimeConfigResult = {
  ok: true,
  config: { version: 1, providers: [{ kind: "dev" }] },
};

const unreachable: RuntimeConfigResult = {
  ok: false,
  reason: "Subspace could not be reached.",
  transient: true,
};

function fakeAdapter(overrides: Partial<AuthAdapter> = {}): AuthAdapter {
  return {
    kind: "dev",
    initialise: vi.fn<AuthAdapter["initialise"]>(async () => null),
    signIn: vi.fn<AuthAdapter["signIn"]>(async () => ({
      name: "Ada Kim",
      username: "ada@example.com",
    })),
    signOut: vi.fn<AuthAdapter["signOut"]>(async () => {}),
    getAccessToken: vi.fn<AuthAdapter["getAccessToken"]>(async () => "token-1"),
    onUnauthorised: vi.fn<AuthAdapter["onUnauthorised"]>(() => "expired"),
    ...overrides,
  };
}

function sessionWith(
  adapter: AuthAdapter,
  result: RuntimeConfigResult = config,
) {
  return new AuthSession({
    loadConfig: async () => result,
    createAdapter: async () => adapter,
  });
}

describe("AuthSession", () => {
  const pairingOnly: RuntimeConfigResult = {
    ok: true,
    config: { version: 1, providers: [{ kind: "pairing" }] },
  };

  it("keeps a pairing refusal for the pairing page to word", async () => {
    const auth = sessionWith(
      fakeAdapter({
        kind: "pairing",
        signIn: vi.fn<AuthAdapter["signIn"]>(async () => {
          throw new PairingRefusedError("inviteUnusable");
        }),
      }),
      pairingOnly,
    );

    await auth.initialise();
    await auth.signIn("pairing", "/", {
      kind: "pairing",
      invite: "spair1.EXAMPLE",
      label: null,
    });

    expect(auth.getState()).toMatchObject({
      status: "signedOut",
      notice: null,
      refusal: "inviteUnusable",
    });
  });

  it("ends a session with the adapter's own notice", async () => {
    const auth = sessionWith(
      fakeAdapter({
        kind: "pairing",
        onUnauthorised: async () => "unpaired" as const,
      }),
      pairingOnly,
    );

    await auth.initialise();
    await auth.signIn("pairing", "/", {
      kind: "pairing",
      invite: "spair1.EXAMPLE",
      label: null,
    });
    auth.noteUnauthorised();

    await vi.waitFor(() => {
      expect(auth.getState()).toMatchObject({
        status: "signedOut",
        notice: "unpaired",
      });
    });
  });

  it("keeps the session when the adapter finds it still works", async () => {
    const { promise, resolve } = Promise.withResolvers<null>();

    const onUnauthorised = vi.fn<AuthAdapter["onUnauthorised"]>(
      async () => promise,
    );

    const auth = sessionWith(
      fakeAdapter({ kind: "pairing", onUnauthorised }),
      pairingOnly,
    );

    await auth.initialise();
    await auth.signIn("pairing", "/", {
      kind: "pairing",
      invite: "spair1.EXAMPLE",
      label: null,
    });
    auth.noteUnauthorised();
    auth.noteUnauthorised();

    expect(onUnauthorised).toHaveBeenCalledTimes(1);

    resolve(null);
    // Once the check has finished, a new 401 starts another.
    await vi.waitFor(() => {
      auth.noteUnauthorised();
      expect(onUnauthorised).toHaveBeenCalledTimes(2);
    });

    expect(auth.isSignedIn()).toBe(true);
  });

  it("starts signed out with the configured providers", async () => {
    const auth = sessionWith(fakeAdapter());

    await auth.initialise();

    expect(auth.getState()).toMatchObject({
      status: "signedOut",
      providers: [{ kind: "dev" }],
      provider: null,
    });
  });

  it("reports a broken configuration", async () => {
    const auth = sessionWith(fakeAdapter(), {
      ok: false,
      reason: "No providers.",
      transient: false,
    });

    await auth.initialise();

    expect(auth.getState()).toMatchObject({
      status: "error",
      configError: "No providers.",
    });
  });

  it("tries again by itself while Subspace cannot be reached", async () => {
    const loadConfig = vi
      .fn<() => Promise<RuntimeConfigResult>>()
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce({
        ok: false,
        reason: "The configuration could not be loaded (HTTP 503).",
        transient: true,
      })
      .mockResolvedValue(config);

    const auth = new AuthSession({
      loadConfig,
      createAdapter: async () => fakeAdapter(),
      retryDelayMs: () => 0,
    });

    await auth.initialise();

    expect(auth.getState().status).toBe("unreachable");

    await vi.waitFor(() => {
      expect(auth.getState()).toMatchObject({
        status: "signedOut",
        configError: null,
      });
    });
    expect(loadConfig).toHaveBeenCalledTimes(3);
  });

  it("tries again at once when asked", async () => {
    const auth = new AuthSession({
      loadConfig: vi
        .fn<() => Promise<RuntimeConfigResult>>()
        .mockResolvedValueOnce(unreachable)
        .mockResolvedValue(config),
      createAdapter: async () => fakeAdapter(),
      retryDelayMs: () => 60_000,
    });

    await auth.initialise();
    await auth.retry();

    expect(auth.getState().status).toBe("signedOut");
  });

  it("signs in, keeps a safe return address and gives tokens", async () => {
    const auth = sessionWith(fakeAdapter());

    await auth.initialise();
    await auth.signIn("dev", "//example.com/steal");

    expect(auth.getState()).toMatchObject({
      status: "signedIn",
      account: { name: "Ada Kim" },
    });
    expect(takeReturnUrl()).toBe("/");
    await expect(auth.getAccessToken()).resolves.toBe("token-1");
  });

  it("restores the last provider's session on start", async () => {
    globalThis.localStorage.setItem("subspace.auth.provider", "dev");

    const adapter = fakeAdapter({
      initialise: vi.fn<AuthAdapter["initialise"]>(async () => ({
        name: "Ada Kim",
        username: null,
      })),
    });

    const auth = sessionWith(adapter);

    await auth.initialise();

    expect(auth.isSignedIn()).toBe(true);
    expect(adapter.initialise).toHaveBeenCalledTimes(1);
  });

  it("ends the session once on a 401 and tells listeners", async () => {
    const adapter = fakeAdapter();
    const auth = sessionWith(adapter);
    const expired = vi.fn<() => void>();

    auth.onExpired(expired);
    await auth.initialise();
    await auth.signIn("dev", "/issues");
    auth.noteUnauthorised();
    auth.noteUnauthorised();

    expect(auth.getState()).toMatchObject({
      status: "signedOut",
      notice: "expired",
    });
    expect(adapter.onUnauthorised).toHaveBeenCalledTimes(1);
    expect(expired).toHaveBeenCalledTimes(1);
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
  });

  it("ends the session when the provider demands sign-in, without a 401", async () => {
    const adapter = fakeAdapter({
      getAccessToken: vi.fn<AuthAdapter["getAccessToken"]>(async () => {
        throw new AuthenticationRequiredError(
          "Pairing is off.",
          "pairingChanged",
        );
      }),
    });

    const auth = sessionWith(adapter);
    const expired = vi.fn<() => void>();

    auth.onExpired(expired);
    await auth.initialise();
    await auth.signIn("dev", "/");
    await expect(auth.getAccessToken()).rejects.toBeInstanceOf(
      AuthenticationRequiredError,
    );
    // The API client reports the missing token as a 401 too.
    auth.noteUnauthorised();

    expect(auth.getState()).toMatchObject({
      status: "signedOut",
      notice: "pairingChanged",
    });
    expect(adapter.onUnauthorised).not.toHaveBeenCalled();
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("says when sign-in was cancelled or failed", async () => {
    const cancelled = sessionWith(
      fakeAdapter({
        signIn: vi.fn<AuthAdapter["signIn"]>(async () => {
          throw new SignInCancelledError();
        }),
      }),
    );

    await cancelled.initialise();
    await cancelled.signIn("dev", "/");

    expect(cancelled.getState()).toMatchObject({
      status: "signedOut",
      notice: "cancelled",
    });

    const failed = sessionWith(
      fakeAdapter({
        signIn: vi.fn<AuthAdapter["signIn"]>(async () => {
          throw new Error("boom");
        }),
      }),
    );

    await failed.initialise();
    await failed.signIn("dev", "/");

    expect(failed.getState().notice).toBe("failed");
  });

  it("tells end listeners about sign-out and expiry alike", async () => {
    const auth = sessionWith(fakeAdapter());
    const ended = vi.fn<() => void>();
    const expired = vi.fn<() => void>();

    auth.onEnded(ended);
    auth.onExpired(expired);
    await auth.initialise();
    await auth.signIn("dev", "/");
    await auth.signOut();

    expect(ended).toHaveBeenCalledTimes(1);
    expect(expired).not.toHaveBeenCalled();

    await auth.signIn("dev", "/");
    auth.noteUnauthorised();

    expect(ended).toHaveBeenCalledTimes(2);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("signs out through the adapter", async () => {
    const adapter = fakeAdapter();
    const auth = sessionWith(adapter);

    await auth.initialise();
    await auth.signIn("dev", "/");
    await auth.signOut();

    expect(auth.getState()).toMatchObject({
      status: "signedOut",
      notice: null,
    });
    expect(adapter.signOut).toHaveBeenCalledTimes(1);
    expect(
      globalThis.localStorage.getItem("subspace.auth.provider"),
    ).toBeNull();
  });
});
