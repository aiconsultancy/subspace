import { http, HttpResponse } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  identityQuery,
  reloadIdentity,
} from "@/integrations/identity/queries.ts";
import { livePosition, setApiMode, setPersona } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { revokeSigner } from "@/test/pairing.ts";
import { createTestServices, pairAs, signInAs } from "@/test/services.ts";

import type { Services } from "@/app/services.ts";
import type { UpdateRequest, UpdateTransport } from "@/lib/live/transport.ts";

/**
 * A live transport like the API's: every stream says `ready` at once and
 * stays open until it is aborted or `end` closes it from the server's side.
 */
function readyTransport() {
  const streams: { request: UpdateRequest; end: () => void }[] = [];

  const transport: UpdateTransport = {
    open: async (request) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();

      request.signal.addEventListener("abort", () => {
        resolve(undefined);
      });
      streams.push({
        request,
        end: () => {
          resolve(undefined);
        },
      });
      await Promise.resolve();
      request.onEvent({ event: "ready", data: "null", id: null });
      await promise;
    },
  };

  return { transport, streams };
}

/** Counts identity loads, letting each through to the mock API. */
function countIdentityLoads() {
  const loads = vi.fn<() => void>();

  server.use(
    http.get("*/api/v1/me", () => {
      loads();
    }),
  );

  return loads;
}

describe("services", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reconnects once when a stream ends, though identity reloads", async () => {
    const { transport, streams } = readyTransport();
    const services = createTestServices({ transport });

    await signInAs(services, "contributor");
    await services.queryClient.query(identityQuery(services.api));

    const loads = countIdentityLoads();

    vi.useFakeTimers();
    services.live.start();
    await vi.advanceTimersByTimeAsync(0);

    // Scoped sessions watch access immediately.
    expect(streams).toHaveLength(1);
    expect(services.live.getStatus()).toBe("live");

    streams[0]?.end();
    await vi.advanceTimersByTimeAsync(0);
    await reloadIdentity(services.queryClient, services.api);
    await vi.advanceTimersByTimeAsync(5000);

    expect(streams).toHaveLength(2);
    expect(streams[1]?.request.signal.aborted).toBe(false);
    expect(loads).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (services: Services) => Promise<unknown>]>([
    [
      "after the session ended",
      async (services) => {
        await services.auth.signOut();
        await signInAs(services);
      },
    ],
    [
      "after the session ended, though its reply comes later",
      async (services) => {
        const asked = Promise.withResolvers<undefined>();
        const answer = Promise.withResolvers<undefined>();

        server.use(
          http.get("*/api/v1/me", async () => {
            asked.resolve(undefined);
            await answer.promise;
          }),
        );

        const late = services.queryClient.query(identityQuery(services.api));

        await asked.promise;
        await services.auth.signOut();
        await signInAs(services);
        answer.resolve(undefined);
        await Promise.allSettled([late]);
        // By the end of a whole request the first has its reply too.
        await services.api.client.GET("/api/v1/projects");
      },
    ],
    [
      "once a reply of `/me` has none",
      async ({ api }) => {
        server.use(http.get("*/api/v1/me", () => HttpResponse.json({})));
        await api.client.GET("/api/v1/me");
      },
    ],
  ])(
    "starts the stream where `/me` said, and at no position %s",
    async (_case, forget) => {
      const { transport, streams } = readyTransport();
      const services = createTestServices({ transport });

      const start = async () => {
        const release = services.live.start();

        await vi.waitFor(() => {
          expect(services.live.getStatus()).toBe("live");
        });
        release();

        return streams.at(-1)?.request.after;
      };

      await signInAs(services);
      services.live.watch(["PLAT"]);
      await services.api.client.GET("/api/v1/me");
      await expect(start()).resolves.toBe(livePosition());
      await forget(services);
      await expect(start()).resolves.toBeUndefined();
    },
  );

  it("keeps the badge stream when the access mode becomes scoped", async () => {
    const { transport, streams } = readyTransport();
    const services = createTestServices({ transport });

    setApiMode("organisation");
    await signInAs(services, "contributor");
    await services.queryClient.query(identityQuery(services.api));
    services.live.start();
    await vi.waitFor(() => {
      expect(services.live.getStatus()).toBe("live");
    });

    setApiMode("accessContract");
    await reloadIdentity(services.queryClient, services.api);

    await vi.waitFor(() => {
      expect(services.live.getStatus()).toBe("live");
    });
    expect(streams).toHaveLength(1);
  });

  describe("when a session ends", () => {
    /** Signs in as `persona` and loads identity as the shell's guard does: once, then kept. */
    async function signedIn(persona: "admin" | "contributor") {
      const services = createTestServices();

      await signInAs(services, persona);
      await loadedIdentity(services);

      return services;
    }

    async function loadedIdentity(
      services: ReturnType<typeof createTestServices>,
    ) {
      return services.queryClient.query({
        ...identityQuery(services.api),
        staleTime: "static",
      });
    }

    it("forgets the person's data when the API refuses the session", async () => {
      const services = await signedIn("admin");
      const reset = vi.fn<() => void>();

      services.accessResets.register(reset);
      services.live.start();
      services.auth.noteUnauthorised();

      expect(services.queryClient.getQueryCache().getAll()).toHaveLength(0);
      expect(reset).toHaveBeenCalledTimes(1);
      expect(services.live.getStatus()).toBe("off");
    });

    it("shows the next person their own identity after an expiry", async () => {
      const services = await signedIn("admin");
      const before = await loadedIdentity(services);

      services.auth.noteUnauthorised();
      setPersona("contributor");
      await services.auth.signIn("dev", "/");

      const after = await loadedIdentity(services);

      expect(after.me.userId).not.toBe(before.me.userId);
      expect(after.me.isAdmin).toBe(false);
    });

    it("forgets the person's data on sign-out", async () => {
      const services = await signedIn("admin");
      const reset = vi.fn<() => void>();
      const sessionReset = vi.fn<() => void>();

      services.accessResets.register(reset);
      services.sessionResets.register(sessionReset);
      await services.auth.signOut();

      expect(services.queryClient.getQueryCache().getAll()).toHaveLength(0);
      expect(reset).toHaveBeenCalledTimes(1);
      expect(sessionReset).toHaveBeenCalledTimes(1);
    });

    it("forgets the data when a different account signs in", async () => {
      const services = await signedIn("admin");
      const reset = vi.fn<() => void>();

      services.accessResets.register(reset);
      await services.auth.signIn("dev", "/", {
        kind: "dev",
        name: "Someone Else",
      });

      expect(services.queryClient.getQueryCache().getAll()).toHaveLength(0);
      expect(reset).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps the session's own data when access changes", async () => {
    const { transport, streams } = readyTransport();
    const services = createTestServices({ transport });
    const reset = vi.fn<() => void>();
    const sessionReset = vi.fn<() => void>();

    // Scoped access opens a stream once identity has loaded.
    await signInAs(services, "contributor");
    await services.queryClient.query(identityQuery(services.api));
    services.accessResets.register(reset);
    services.sessionResets.register(sessionReset);
    services.live.start();
    await vi.waitFor(() => {
      expect(services.live.getStatus()).toBe("live");
    });
    streams[0]?.request.onEvent({
      event: "accessChanged",
      data: "null",
      id: null,
    });

    // The access resets run once identity has reloaded.
    await vi.waitFor(() => {
      expect(reset).toHaveBeenCalledTimes(1);
    });
    expect(sessionReset).not.toHaveBeenCalled();
  });

  it("sends a removed paired browser to sign in, forgetting its key and data", async () => {
    const services = createTestServices();

    await pairAs(services, "contributor");
    await services.queryClient.query(identityQuery(services.api));

    revokeSigner(await services.auth.getAccessToken());
    await expect(
      services.queryClient.query({
        ...identityQuery(services.api),
        staleTime: 0,
      }),
    ).rejects.toMatchObject({ kind: "unauthorised" });

    await vi.waitFor(() => {
      expect(services.auth.getState()).toMatchObject({
        status: "signedOut",
        notice: "unpaired",
      });
    });
    expect(services.queryClient.getQueryCache().getAll()).toHaveLength(0);
  });
});
