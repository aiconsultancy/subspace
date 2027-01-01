import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  countRequests,
  liveTestTransport,
  renderLive,
} from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import type { DecisionComment } from "@/integrations/decisions/comments.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

const key = "D-00042-PLAT";
const decisionPath = `*/api/v1/decisions/${key}`;
const commentsPath = "*/api/v1/decisions/:id/comments";

/** The decision, and its comments with one more, as the server has them after the change. */
async function changed() {
  const { body: decision } = await call<DecisionDetail>(`/decisions/${key}`);

  const { body: comments } = await call<{
    readonly items: readonly DecisionComment[];
    readonly nextCursor: string | null;
  }>(`/decisions/${key}/comments`);

  const said = comments.items.slice(0, 1).map((comment) => ({
    ...comment,
    id: "said-elsewhere",
    body: "Said elsewhere",
    replyCount: 0,
  }));

  return {
    decision,
    decisionAfter: { ...decision, title: "Changed elsewhere" },
    commentsAfter: { ...comments, items: [...comments.items, ...said] },
  };
}

/** Holds the next answer at `path`, which is from now, and answers `after` from then on. */
function holdFirst(path: string, now: object, after: object) {
  const started = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<undefined>();

  server.use(
    http.get(
      path,
      async () => {
        started.resolve(undefined);
        await answer.promise;

        return HttpResponse.json(now);
      },
      { once: true },
    ),
    http.get(path, () => HttpResponse.json(after)),
  );

  return {
    started: started.promise,
    release: () => {
      answer.resolve(undefined);
    },
  };
}

/**
 * Opens the page with the stream already on its project, as another part of the
 * app can have it. The page then opens no new one, which would read all again.
 */
async function openWatched() {
  const live = liveTestTransport();
  const services = createTestServices({ transport: live.transport });
  const stops = [services.live.watch(["PLAT"]), services.live.start()];

  onTestFinished(() => {
    for (const stop of stops) stop();
  });
  await renderApp(`/decisions/${key}`, { services });
  await waitFor(() => {
    expect(live.watched()).toContain("PLAT");
  });

  return live;
}

describe("a decision's page while the stream is open", () => {
  it("shows a comment from somewhere else, and does not read the decision again", async () => {
    const { decision, commentsAfter } = await changed();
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

    server.use(http.get(commentsPath, () => HttpResponse.json(commentsAfter)));
    act(() => {
      live.decisionChanged(decision.id, key, "comment.created");
    });

    await expect(panel.findByText("Said elsewhere")).resolves.toBeVisible();
    expect(details()).toBe(0);
  });

  it("shows a comment that came during the first read of them", async () => {
    const { decision, commentsAfter } = await changed();

    const held = holdFirst(
      commentsPath,
      { items: [], nextCursor: null },
      commentsAfter,
    );

    const live = await openWatched();

    await held.started;
    act(() => {
      live.decisionChanged(decision.id, key, "comment.created");
    });
    held.release();

    await expect(screen.findByText("Said elsewhere")).resolves.toBeVisible();
  });

  it("shows a change that came during the first read of the decision", async () => {
    const { decision, decisionAfter } = await changed();
    const held = holdFirst(decisionPath, decision, decisionAfter);
    const live = await openWatched();

    await held.started;
    act(() => {
      live.decisionChanged(decision.id, key);
    });
    held.release();

    await expect(
      screen.findByRole("heading", { name: "Changed elsewhere" }),
    ).resolves.toBeVisible();
  });
});
