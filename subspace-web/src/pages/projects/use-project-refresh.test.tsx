import { act, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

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

describe("an open project's overview", () => {
  it("reads each part once for ten issue changes and a decision that arrive together", async () => {
    const { live, services } = await renderLive("/projects/PLAT");

    await screen.findByRole("heading", { level: 2, name: "Platform API" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });

    const counts = paths.map((path) =>
      countRequests(server.events, `/api/v1/${path}`),
    );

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
      expect(counts.map((count) => count())).not.toContain(0);
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(counts.map((count) => count())).toStrictEqual(paths.map(() => 1));
  });
});
