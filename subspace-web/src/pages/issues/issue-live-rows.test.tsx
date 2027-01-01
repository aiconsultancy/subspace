import { act, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { issueStore } from "@/mocks/handlers/issues-store.ts";
import { relateToWholeProject, storedIssue } from "@/test/issues.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

describe("the rows of an open issue", () => {
  it.each([
    {
      row: "its parent",
      change: "MOB-1",
      add: () => {
        storedIssue("PLAT-31").parentId = storedIssue("MOB-1").id;
      },
    },
    {
      row: "a sub-issue",
      change: "MOB-1",
      add: () => {
        storedIssue("MOB-1").parentId = storedIssue("PLAT-31").id;
      },
    },
    {
      row: "a relation on the second page, and not into an archived one",
      change: "WEB-1",
      add: () => {
        for (const to of ["LEG-1", "WEB-1"])
          issueStore().relations.push({
            from: "PLAT-31",
            kind: "relatedTo",
            to,
          });

        // All rows of PLAT come before WEB-1.
        relateToWholeProject("PLAT-31");
      },
    },
  ])("follows $row into another project", async ({ change, add }) => {
    add();
    const { live, services } = await renderLive("/issues/PLAT-31");

    await waitFor(() => {
      expect(live.watched().toSorted()).toStrictEqual(
        ["PLAT", change.slice(0, 3)].toSorted(),
      );
    });
    await waitFor(() => expect(services.queryClient.isFetching()).toBe(0));
    // The stream that opened has just refreshed it all.
    dropRefreshes(services.queryClient);

    const read = countRequests(server.events, "/api/v1/issues/PLAT-31");

    act(() => {
      live.change(change.slice(0, 3), storedIssue(change).id, change);
    });
    await waitFor(() => expect(read()).toBe(1));
  });
});
