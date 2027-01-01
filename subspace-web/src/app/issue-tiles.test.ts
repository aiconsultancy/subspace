import { QueryObserver } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { issueQuery } from "@/integrations/issues/queries.ts";
import { apiRefResolver } from "@/integrations/refs/api.ts";
import { refQuery } from "@/integrations/refs/queries.ts";
import { openSession } from "@/test/live-session.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

describe("an issue and its tile", () => {
  it.each([
    { read: "first", cached: [] },
    { read: "later", cached: [{ title: "Cached title" }] },
  ])(
    "both show the title that changed during a $read read",
    async ({ cached }) => {
      const { api, queryClient, show, stream } = await openSession();
      const { body } = await call<IssueDetail>("/issues/PLAT-31");
      const detail = issueQuery(api, "PLAT-31");

      const tile = refQuery(apiRefResolver(api, queryClient), {
        kind: "issue",
        key: "PLAT-31",
      });

      const started = Promise.withResolvers<undefined>();
      const answer = Promise.withResolvers<undefined>();
      const titles = ["Old title"];

      server.use(
        http.get("*/api/v1/issues/PLAT-31", async () => {
          const title = titles.at(-1);

          started.resolve(undefined);
          await answer.promise;

          return HttpResponse.json({ ...body, title });
        }),
      );

      for (const data of cached)
        queryClient.setQueryData<unknown>(detail.queryKey, data, {
          updatedAt: 1,
        });

      // The tile is idle: it has what an earlier page read.
      queryClient.setQueryData<unknown>(tile.queryKey, { title: "Old title" });
      show(new QueryObserver(queryClient, { ...detail, staleTime: 1000 }));
      show(new QueryObserver(queryClient, tile));
      await started.promise;

      titles.push("New title");
      stream.change("PLAT", body.id, "PLAT-31");
      answer.resolve(undefined);

      await vi.waitFor(() => {
        expect(queryClient.getQueryData(detail.queryKey)?.title).toBe(
          "New title",
        );
        expect(queryClient.isFetching()).toBe(0);
      });
      expect(queryClient.getQueryData(tile.queryKey)?.title).toBe("New title");
    },
  );
});
