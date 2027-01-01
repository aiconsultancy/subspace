import { QueryObserver } from "@tanstack/react-query";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { issueQuery } from "@/integrations/issues/queries.ts";
import { apiRefResolver } from "@/integrations/refs/api.ts";
import { refQuery } from "@/integrations/refs/queries.ts";
import { openSession } from "@/test/live-session.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { withoutReferenceCards } from "@/test/reference-cards.ts";

describe("an issue's tile, from an API without cards", () => {
  it.each(["change", "reconnect"] as const)(
    "has the new title after a %s while an older read of the issue is slow",
    async (event) => {
      await withoutReferenceCards();
      const { body } = await call<object>("/issues/PLAT-31");
      const { api, queryClient, show, stream } = await openSession();
      const detail = issueQuery(api, "PLAT-31");

      const tile = refQuery(apiRefResolver(api, queryClient), {
        kind: "issue",
        key: "PLAT-31",
      });

      const started = Promise.withResolvers<undefined>();
      const slow = Promise.withResolvers<undefined>();

      const title = (query: typeof detail | typeof tile) =>
        queryClient.getQueryData<{ title: string }>(query.queryKey)?.title;

      server.use(
        http.get(
          "*/api/v1/issues/PLAT-31",
          async () => {
            started.resolve(undefined);
            await slow.promise;

            return HttpResponse.json({ ...body, title: "Old title" });
          },
          { once: true },
        ),
        http.get("*/api/v1/issues/PLAT-31", () =>
          HttpResponse.json({ ...body, title: "New title" }),
        ),
      );

      // The tile is idle: it has what an earlier page read.
      queryClient.setQueryData<unknown>(tile.queryKey, { title: "Old title" });
      show(new QueryObserver(queryClient, tile));
      show(new QueryObserver(queryClient, detail));
      await started.promise;

      stream[event]("PLAT", "issue-31", "PLAT-31");
      await vi.waitFor(() => {
        expect(title(tile)).toBe("New title");
      });
      expect(title(detail)).toBeUndefined();

      slow.resolve(undefined);
      await vi.waitFor(() => {
        expect(title(detail)).toBe("New title");
      });
    },
  );
});
