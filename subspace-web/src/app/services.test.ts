import { http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  identityQuery,
  reloadIdentity,
} from "@/integrations/identity/queries.ts";
import { setApiMode } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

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

    // Scoped access: an access-only stream, live at once.
    expect(streams).toHaveLength(1);
    expect(services.live.getStatus()).toBe("live");

    // The server ends it; the next one's `ready` reloads identity.
    streams[0]?.end();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => {
      expect(loads).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(5000);

    expect(streams).toHaveLength(2);
    expect(streams[1]?.request.signal.aborted).toBe(false);
    expect(loads).toHaveBeenCalledTimes(1);
  });

  it("opens the access-only stream when the access mode becomes scoped", async () => {
    const { transport, streams } = readyTransport();
    const services = createTestServices({ transport });

    setApiMode("organisation");
    await signInAs(services, "contributor");
    await services.queryClient.query(identityQuery(services.api));
    services.live.start();
    await vi.waitFor(() => {
      expect(services.live.getStatus()).toBe("idle");
    });

    setApiMode("accessContract");
    await reloadIdentity(services.queryClient, services.api);

    await vi.waitFor(() => {
      expect(services.live.getStatus()).toBe("live");
    });
    expect(streams).toHaveLength(1);
  });
});
