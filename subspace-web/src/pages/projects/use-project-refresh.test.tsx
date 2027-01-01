import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { told } from "@/test/told.ts";

const paths = [
  "projects/PLAT",
  "projects/PLAT/milestones",
  "projects/PLAT/updates",
  "projects/PLAT/attachments",
  "document-references/project/PLAT",
  "issues",
  "issues/groups",
  "decisions",
];

/** Opens the overview, waits until it has settled, and counts each part's reads from then on. */
async function openOverview() {
  const { live, services } = await renderLive("/projects/PLAT");

  const settled = async () =>
    waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });

  await screen.findByRole("heading", { level: 2, name: "Platform API" });
  await settled();
  // The stream that opened has just refreshed it all.
  dropRefreshes(services.queryClient);

  const counts = paths.map((path) =>
    countRequests(server.events, `/api/v1/${path}`),
  );

  return { live, settled, reads: () => counts.map((count) => count()) };
}

describe("an open project's overview", () => {
  it("reads each part once for ten issue changes and a decision that arrive together", async () => {
    const { live, settled, reads } = await openOverview();

    act(() => {
      for (let change = 0; change < 10; change += 1)
        live.change(
          "PLAT",
          `issue-${String(change)}`,
          `PLAT-${String(change)}`,
        );

      live.decisionChanged("decision-1");
    });
    await waitFor(() => {
      expect(reads()).not.toContain(0);
    });
    await settled();
    expect(reads()).toStrictEqual(paths.map(() => 1));
  });

  it("reads nothing for a comment or a to-do", async () => {
    const { live, settled, reads } = await openOverview();

    act(() => {
      live.change("PLAT", "issue-1", "PLAT-1", "commentCreated");
      live.change("PLAT", "issue-1", "PLAT-1", "issueTodoCompleted");
      live.decisionChanged("decision-1", "D-00001-PLAT", "comment.created");
    });
    await act(told);
    await settled();
    expect(reads()).toStrictEqual(paths.map(() => 0));
  });
});
