import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { DecisionComment } from "@/integrations/decisions/comments.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

const key = "D-00042-PLAT";

describe("a decision's page while the stream is open", () => {
  it("shows a comment from somewhere else, and does not read the decision again", async () => {
    const { body: decision } = await call<DecisionDetail>(`/decisions/${key}`);

    const { body: comments } = await call<{
      readonly items: readonly DecisionComment[];
      readonly nextCursor: string | null;
    }>(`/decisions/${key}/comments`);

    const { live, services } = await renderLive(`/decisions/${key}`);

    const panel = within(
      await screen.findByRole("region", { name: "Comments" }),
    );

    await panel.findAllByRole("button", { name: "Reply" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });
    const details = countRequests(server.events, `/api/v1/decisions/${key}`);

    server.use(
      http.get("*/api/v1/decisions/:id/comments", () =>
        HttpResponse.json({
          ...comments,
          items: [
            ...comments.items,
            ...comments.items.slice(0, 1).map((comment) => ({
              ...comment,
              id: "said-elsewhere",
              body: "Said elsewhere",
              replyCount: 0,
            })),
          ],
        }),
      ),
    );
    act(() => {
      live.decisionChanged(decision.id, key, "comment.created");
    });

    await expect(panel.findByText("Said elsewhere")).resolves.toBeVisible();
    expect(details()).toBe(0);
  });
});
