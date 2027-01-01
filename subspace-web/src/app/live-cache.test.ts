import { QueryObserver } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { liveCacheOptions } from "./live-cache.ts";

describe("live workspace directory", () => {
  it("invalidates a pre-reconnect read that finishes during identity refresh", async () => {
    const services = createTestServices();
    await signInAs(services);
    const client = services.queryClient;
    const pending = Promise.withResolvers<string[]>();

    const old = client.query({
      queryKey: initiativeArchiveKey,
      queryFn: async () => pending.promise,
    });

    server.use(
      http.get("*/api/v1/me", async () => {
        pending.resolve(["old"]);
        await old;

        return HttpResponse.json({
          isAdmin: true,
          accessStatus: "available",
          directory: { items: [], memberIds: [] },
        });
      }),
    );
    const cache = liveCacheOptions(client, services.api);
    await cache.reloadIdentity(false);
    cache.refreshWorkScope();
    expect(client.getQueryState(initiativeArchiveKey)).toMatchObject({
      data: ["old"],
      isInvalidated: true,
    });
  });

  it("primes the readable directory without treating every visible initiative as membership", async () => {
    const services = createTestServices();
    await signInAs(services);

    const reads: string[] = [];

    const items = [
      { id: "one", name: "One" },
      { id: "two", name: "Two" },
    ];

    server.use(
      http.get("*/api/v1/me", ({ request }) => {
        reads.push(new URL(request.url).search);

        return HttpResponse.json({
          isAdmin: true,
          accessStatus: "available",
          directory: { items, memberIds: ["two"] },
        });
      }),
    );

    const identity = await services.queryClient.query(
      identityQuery(services.api),
    );

    expect(identity.initiatives).toStrictEqual([items[1]]);
    expect(
      services.queryClient.getQueryData(initiativeArchiveKey),
    ).toStrictEqual(items);

    const observer = new QueryObserver(services.queryClient, {
      queryKey: initiativeArchiveKey,
      queryFn: async () => {
        reads.push("separate directory");

        return items;
      },
      staleTime: 60_000,
    });

    const unsubscribe = observer.subscribe(() => undefined);
    const cache = liveCacheOptions(services.queryClient, services.api);
    const other = ["initiatives", "list"];
    services.queryClient.setQueryData(other, items);
    items.push({ id: "three", name: "Updated" });
    await cache.reloadIdentity(false);
    cache.refreshWorkScope();
    unsubscribe();
    expect(reads).toStrictEqual([
      "?includeDirectory=true",
      "?includeDirectory=true",
    ]);
    expect(
      services.queryClient.getQueryState(initiativeArchiveKey),
    ).toMatchObject({ data: items, isInvalidated: false });
    expect(services.queryClient.getQueryState(other)?.isInvalidated).toBe(true);
  });
});
