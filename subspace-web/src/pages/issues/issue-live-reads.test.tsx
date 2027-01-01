import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { told } from "@/test/told.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const issuePath = "/api/v1/issues/PLAT-31";

/** Opens an issue, and waits until the stream covers it and it has settled. */
async function openIssue(key = "PLAT-31") {
  const { body: issue } = await call<IssueDetail>(`/issues/${key}`);
  const page = await renderLive(`/issues/${key}`, { badges: true });

  await screen.findByRole("heading", { name: issue.title });
  await vi.dynamicImportSettled();
  await waitFor(() => {
    expect(page.live.watched()).toContain("PLAT");
    expect(page.services.queryClient.isFetching()).toBe(0);
  });
  // The stream that opened has just refreshed it all.
  dropRefreshes(page.services.queryClient);

  return { ...page, issue };
}

/** Holds the next read of the issue, which has `old`, until it is released. Later ones have the new issue. */
function holdIssue(old: IssueDetail, reference = "PLAT-31") {
  const started = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<undefined>();
  let current = old;
  let first = true;

  server.use(
    http.get(`*/api/v1/issues/${reference}`, async () => {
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

/** Counts what an open issue, PLAT-31 or `key`, reads after `send`, by the reads' names. */
async function readsAfter(
  send: (page: Awaited<ReturnType<typeof openIssue>>) => void,
  key?: string,
) {
  const page = await openIssue(key);
  const { issue, services } = page;
  const keyPath = `/api/v1/issues/${issue.identifier}`;
  const recordPath = `/api/v1/issues/${issue.id}`;

  const counts = {
    issue: countRequests(server.events, keyPath),
    comments: countRequests(server.events, `${keyPath}/comments`),
    attachments: countRequests(server.events, `${keyPath}/attachments`),
    pullRequests: countRequests(server.events, `${keyPath}/pull-requests`),
    activity: countRequests(server.events, `${recordPath}/activity`),
    evidence: countRequests(server.events, `${recordPath}/evidence`),
    proposals: countRequests(server.events, "/api/v1/decisions"),
    designs: countRequests(server.events, `${recordPath}/documents`),
  };

  act(() => {
    send(page);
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
      readsAfter(({ live }) => {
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
      readsAfter(({ live }) => {
        live.change("PLAT", issueId, "PLAT-31", "issueTodoCompleted");
      }),
    ).resolves.toStrictEqual({ issue: 1, activity: 1 });
  });

  it("reads the issue alone for a change to one it shows a row of", async () => {
    await expect(
      readsAfter(({ live }) => {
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
      readsAfter(({ live }) => {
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

  it("reads the issue, its activity and its design proposals when a decision is logged for it", async () => {
    await expect(
      readsAfter(({ live, issue }) => {
        // The API sends the decision's event, and one for each linked issue.
        live.decisionChanged("decision-1", "D-90001-PLAT", "decision.logged");
        live.change("PLAT", issue.id, "PLAT-12", "decisionLogged");
      }, "PLAT-12"),
    ).resolves.toStrictEqual({ issue: 1, activity: 1, proposals: 1 });
  });

  it("reads no design proposals for a comment on a decision", async () => {
    await expect(
      readsAfter(({ live, issue }) => {
        live.decisionChanged("decision-1", "D-90001-PLAT", "comment.created");
        live.change("PLAT", issue.id, "PLAT-12", "issueTodoCompleted");
      }, "PLAT-12"),
    ).resolves.toStrictEqual({ issue: 1, activity: 1 });
  });

  it("follows its rows into other projects", async () => {
    const { body } = await call<IssueDetail>("/issues/PLAT-31");
    const { body: parent } = await call<IssueDetail>("/issues/MOB-1");

    server.use(
      http.get(`*${issuePath}`, () => HttpResponse.json({ ...body, parent })),
    );

    const { live } = await openIssue();
    const read = countRequests(server.events, issuePath);

    expect(live.watched()).toStrictEqual(["MOB", "PLAT"]);
    act(() => {
      live.change("MOB", parent.id, parent.identifier);
    });
    await waitFor(() => expect(read()).toBe(1));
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

  it.each([
    { address: "key", reference: "PLAT-31" },
    { address: "ID", reference: "ABCDEF00-0000-4000-8000-000000000031" },
  ])(
    "shows a change that came during the first read of the issue by its $address",
    async ({ reference }) => {
      const { body: issue } = await call<IssueDetail>("/issues/PLAT-31");
      // The ID has letters, and the address has them in capitals.
      const body = { ...issue, id: "abcdef00-0000-4000-8000-000000000031" };
      const held = holdIssue(body, reference);
      const read = countRequests(server.events, `/api/v1/issues/${reference}`);
      const { live, services } = await renderLive(`/issues/${reference}`);

      // Another part of the app, such as a tile, follows the project.
      const leave = services.live.watch(["PLAT"]);

      await held.started;
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });
      act(() => {
        live.change("PLAT", body.id, "PLAT-31");
      });
      held.release({ ...body, title: "The newest title" });

      await expect(
        screen.findByRole("heading", { name: "The newest title" }),
      ).resolves.toBeVisible();
      expect(read()).toBeGreaterThan(1);
      leave();
    },
  );
});
