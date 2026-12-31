import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { DecisionPage } from "@/integrations/decisions/types.ts";

describe("the decisions log while it is open", () => {
  it("adds a decision logged elsewhere to the list and to its tab's count", async () => {
    const { live, services } = await renderLive("/decisions");
    const list = await screen.findByRole("list", { name: "Decisions" });

    await screen.findByRole("button", { name: "Proposed 10" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });

    const { body } = await call<DecisionPage>("/decisions?status=proposed");

    const added = body.items.slice(0, 1).map((item) => ({
      ...item,
      id: "logged-elsewhere",
      identifier: "D-90001-PLAT",
    }));

    server.use(
      http.get("*/api/v1/decisions", () =>
        HttpResponse.json({ ...body, items: [...added, ...body.items] }),
      ),
      http.get("*/api/v1/decisions/counts", () =>
        HttpResponse.json({
          proposed: 11,
          accepted: 0,
          rejected: 0,
          superseded: 0,
          withdrawn: 0,
        }),
      ),
    );
    const lists = countRequests(server.events, "/api/v1/decisions");
    const counts = countRequests(server.events, "/api/v1/decisions/counts");

    act(() => {
      live.decisionChanged("logged-elsewhere");
    });

    await expect(
      within(list).findByRole("link", { name: /^D-90001-PLAT: /u }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("button", { name: "Proposed 11" }),
    ).resolves.toBeVisible();
    expect([lists(), counts()]).toStrictEqual([1, 1]);
  });
});
