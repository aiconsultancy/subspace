import { QueryObserver } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { initiativesQuery } from "@/integrations/initiatives/queries.ts";
import { openSession } from "@/test/live-session.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { setTab } from "@/test/tab.ts";

/** Shows the person and the list of every initiative, which `/me` brings unless `directory` is null. */
async function showInitiatives(directory: { items: object[] } | null) {
  const session = await openSession();
  const { api, queryClient, show } = session;

  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        isAdmin: true,
        accessStatus: "available",
        directory: directory && { ...directory, memberIds: [] },
      }),
    ),
  );
  show(new QueryObserver(queryClient, identityQuery(api)));
  show(new QueryObserver(queryClient, initiativesQuery(api, true)));
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));

  return {
    ...session,
    people: countRequests(server.events, "/api/v1/me"),
    lists: countRequests(server.events, "/api/v1/initiatives"),
  };
}

const events = ["reconnect", "directoryChanged"] as const;

describe("the list of every initiative", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(events)("comes with the person after %s", async (event) => {
    const items = [{ id: "one" }];
    const { queryClient, stream, ...asked } = await showInitiatives({ items });

    items.push({ id: "two" });
    stream[event]();
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(initiativeArchiveKey)).toStrictEqual(
        items,
      );
    });
    expect(queryClient.isFetching()).toBe(0);
    expect([asked.people(), asked.lists()]).toStrictEqual([1, 0]);
  });

  it.each(events)(
    "is read after %s where there are too many to come with the person",
    async (event) => {
      const { queryClient, stream, ...asked } = await showInitiatives(null);

      stream[event]();
      await vi.waitFor(() => expect(asked.lists()).toBe(1));
      await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect([asked.people(), asked.lists()]).toStrictEqual([1, 1]);
    },
  );

  it("is not read by a hidden tab until that is seen", async () => {
    const { queryClient, stream, ...asked } = await showInitiatives(null);
    const { promise, resolve } = Promise.withResolvers<undefined>();

    queryClient.mount();
    onTestFinished(() => {
      queryClient.unmount();
    });
    server.use(
      http.get("*/api/v1/me", async () => {
        await promise;
      }),
    );
    stream.directoryChanged();
    await vi.waitFor(() => expect(asked.people()).toBe(1));
    setTab("hidden");
    resolve(undefined);
    await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(asked.lists()).toBe(0);
    setTab("visible");
    await vi.waitFor(() => expect(asked.lists()).toBe(1));
  });

  it.each(events)(
    "is read again after %s when an older read of it is under way",
    async (event) => {
      const { queryClient, stream } = await showInitiatives({ items: [] });
      const { promise, resolve } = Promise.withResolvers<undefined>();

      const answers = [
        { items: [{ id: "old" }], nextCursor: null },
        { items: [{ id: "new" }], nextCursor: null },
      ];

      server.use(
        http.get("*/api/v1/initiatives", async () => {
          const answer = answers.shift();

          await promise;

          return HttpResponse.json(answer);
        }),
      );
      void queryClient.refetchQueries({ queryKey: initiativeArchiveKey });
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      stream[event]();
      resolve(undefined);
      await vi.waitFor(() => {
        expect(queryClient.getQueryData(initiativeArchiveKey)).toStrictEqual([
          { id: "new" },
        ]);
      });
    },
  );
});
