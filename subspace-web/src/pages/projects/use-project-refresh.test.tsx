import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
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

  it("shows a tracker that changed while the project was still loading", async () => {
    const held = Promise.withResolvers<undefined>();

    const { body } = await call<{ items: readonly object[] }>(
      "/issues?type=tracker&project=PLAT",
    );

    const titles = ["Old tracker"];

    const trackers = () => ({
      ...body,
      items: body.items.slice(0, 1).map((item) => ({
        ...item,
        title: titles.at(-1),
      })),
      nextCursor: null,
    });

    server.use(
      http.get("*/api/v1/projects/PLAT", async () => {
        await held.promise;

        return undefined;
      }),
      http.get("*/api/v1/issues", async () => {
        const answer = HttpResponse.json(trackers());

        await held.promise;

        return answer;
      }),
    );
    const read = countRequests(server.events, "/api/v1/issues");
    const { live } = await renderLive("/projects/PLAT");

    await waitFor(() => {
      expect(read()).toBe(1);
      expect(live.watched()).toContain("PLAT");
    });
    titles.push("New tracker");
    act(() => {
      live.change("PLAT", "tracker-1", "PLAT-1");
    });
    held.resolve(undefined);

    await expect(screen.findByText("New tracker")).resolves.toBeVisible();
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
