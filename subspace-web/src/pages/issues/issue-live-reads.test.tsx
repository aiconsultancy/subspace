import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { told } from "@/test/told.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const issuePath = "/api/v1/issues/PLAT-31";
const recordPath = `/api/v1/issues/${issueEvidenceEntry.issueId}`;

/** Opens PLAT-31, and waits until the stream covers it and it has settled. */
async function openIssue() {
  const page = await renderLive("/issues/PLAT-31", { badges: true });

  await screen.findByRole("article", { name: issueEvidenceEntry.title });
  await waitFor(() => {
    expect(page.live.watched()).toContain("PLAT");
    expect(page.services.queryClient.isFetching()).toBe(0);
  });
  // The stream that opened has just refreshed it all.
  dropRefreshes(page.services.queryClient);

  return page;
}

/** Holds the next read of the issue, which has `old`, until it is released. Later ones have the new issue. */
function holdIssue(old: IssueDetail) {
  const started = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<undefined>();
  let current = old;
  let first = true;

  server.use(
    http.get("*/api/v1/issues/PLAT-31", async () => {
      if (!first) return HttpResponse.json(current);

      first = false;
      started.resolve(undefined);
      await answer.promise;

      return HttpResponse.json(old);
    }),
  );

  return {
    started: started.promise,
    release: (issue: IssueDetail) => {
      current = issue;
      answer.resolve(undefined);
    },
  };
}

/** Counts what an open PLAT-31 reads after `send`, by the reads' names. */
async function readsAfter(
  send: (live: Awaited<ReturnType<typeof renderLive>>["live"]) => void,
) {
  const { live, services } = await openIssue();

  const counts = {
    issue: countRequests(server.events, issuePath),
    comments: countRequests(server.events, `${issuePath}/comments`),
    attachments: countRequests(server.events, `${issuePath}/attachments`),
    pullRequests: countRequests(server.events, `${issuePath}/pull-requests`),
    activity: countRequests(server.events, `${recordPath}/activity`),
    evidence: countRequests(server.events, `${recordPath}/evidence`),
    designs: countRequests(server.events, `${recordPath}/documents`),
  };

  act(() => {
    send(live);
  });
  await waitFor(() => {
    expect(counts.issue()).toBeGreaterThan(0);
    expect(services.queryClient.isFetching()).toBe(0);
  });

  return Object.fromEntries(
    Object.entries(counts).flatMap(([name, count]) =>
      count() === 0 ? [] : [[name, count()]],
    ),
  );
}

describe("what an open issue reads again", () => {
  const { issueId } = issueEvidenceEntry;

  it("reads the conversation and its files for a comment", async () => {
    await expect(
      readsAfter((live) => {
        live.change("PLAT", issueId, "PLAT-31", "commentCreated");
      }),
    ).resolves.toStrictEqual({
      issue: 1,
      comments: 1,
      attachments: 1,
      activity: 1,
    });
  });

  it("reads the issue and its activity for a to-do", async () => {
    await expect(
      readsAfter((live) => {
        live.change("PLAT", issueId, "PLAT-31", "issueTodoCompleted");
      }),
    ).resolves.toStrictEqual({ issue: 1, activity: 1 });
  });

  it("reads the issue alone for a change to one it shows a row of", async () => {
    await expect(
      readsAfter((live) => {
        // A comment there changes nothing here.
        live.change(
          "PLAT",
          "a-sub-issue",
          "PLAT-900",
          "commentCreated",
          "PLAT-31",
        );
        live.change(
          "PLAT",
          "a-sub-issue",
          "PLAT-900",
          "issueUpdated",
          "PLAT-31",
        );
      }),
    ).resolves.toStrictEqual({ issue: 1 });
  });

  it("reads everything once for ten changes at once", async () => {
    await expect(
      readsAfter((live) => {
        for (let change = 0; change < 10; change += 1)
          live.change("PLAT", issueId, "PLAT-31");
      }),
    ).resolves.toStrictEqual({
      issue: 1,
      comments: 1,
      attachments: 1,
      pullRequests: 1,
      activity: 1,
      evidence: 1,
      designs: 1,
    });
  });

  it("finishes a slow read of the issue, and reads it once more for what came meanwhile", async () => {
    const { live, services } = await openIssue();
    const { body } = await call<IssueDetail>("/issues/PLAT-31");
    const held = holdIssue(body);
    const read = countRequests(server.events, issuePath);

    act(() => {
      live.change("PLAT", issueId, "PLAT-31");
    });
    await held.started;

    for (const action of [
      "issueUpdated",
      "commentCreated",
      "issueUpdated",
    ] as const) {
      // Each in a turn of its own.
      await act(told);
      act(() => {
        live.change("PLAT", issueId, "PLAT-31", action);
      });
    }

    held.release({ ...body, title: "The newest title" });
    await expect(
      screen.findByRole("heading", { name: "The newest title" }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(read()).toBe(2);
  });

  it("shows a change that came during the first read of the issue", async () => {
    const { body } = await call<IssueDetail>("/issues/PLAT-31");
    const held = holdIssue(body);
    const read = countRequests(server.events, issuePath);
    const { live, services } = await renderLive("/issues/PLAT-31");

    // Another part of the app, such as a tile, follows the project.
    const leave = services.live.watch(["PLAT"]);

    await held.started;
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    act(() => {
      live.change("PLAT", issueId, "PLAT-31");
    });
    held.release({ ...body, title: "The newest title" });

    await expect(
      screen.findByRole("heading", { name: "The newest title" }),
    ).resolves.toBeVisible();
    expect(read()).toBeGreaterThan(1);
    leave();
  });
});
