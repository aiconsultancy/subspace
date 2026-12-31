import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import {
  screenshot,
  watchProjectEvidence,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const oldIdentifier = "MOB-31";
const [image] = issueEvidenceEntry.media;

if (image === undefined) throw new Error("Missing screenshot fixture.");

const issuePath = "/api/v1/issues/PLAT-31";
const recordPath = `/api/v1/issues/${issueEvidenceEntry.issueId}`;

/** Counts what an open PLAT-31 reads after `send`, by the reads' names. */
async function readsAfter(
  send: (live: Awaited<ReturnType<typeof renderLive>>["live"]) => void,
) {
  const { live, services } = await renderLive("/issues/PLAT-31", {
    badges: true,
  });

  await screen.findByRole("article", { name: issueEvidenceEntry.title });
  await waitFor(() => {
    expect(live.watched()).toContain("PLAT");
    expect(services.queryClient.isFetching()).toBe(0);
  });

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
});

describe("evidence live updates", () => {
  it("refreshes the open issue and attachments once on reconnect regardless of tile count", async () => {
    const detail = countRequests(server.events, "/api/v1/issues/PLAT-31");

    const attachments = countRequests(
      server.events,
      "/api/v1/issues/PLAT-31/attachments",
    );

    const { live, services } = await renderLive("/issues/PLAT-31");
    await screen.findByRole("article", { name: issueEvidenceEntry.title });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });
    const before = [detail(), attachments()];
    live.reconnect();
    await waitFor(() => {
      expect([detail(), attachments()]).toStrictEqual(before.map((n) => n + 1));
      expect(services.queryClient.isFetching()).toBe(0);
    });
  });

  it("refreshes evidence after the open issue moves to another project", async () => {
    const { body, status } = await call<IssueDetail>("/issues/PLAT-31");
    let issue = body;
    let remote = issueEvidenceEntry;
    const movedIdentifier = "MOB-41";

    expect(status).toBe(200);
    server.use(
      http.get("*/api/v1/issues/PLAT-31", () => HttpResponse.json(issue)),
      http.get(`*/api/v1/issues/${movedIdentifier}`, () =>
        HttpResponse.json(issue),
      ),
      http.get(`*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`, () =>
        HttpResponse.json({ items: [remote], nextCursor: null }),
      ),
    );

    const { live, services } = await renderLive("/issues/PLAT-31");

    const article = await screen.findByRole(
      "article",
      { name: remote.title },
      { timeout: 8000 },
    );

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const user = userEvent.setup();
    server.use(
      http.post(
        "*/api/v1/issues/:reference/evidence/:entry/images",
        () => new HttpResponse(null, { status: 503 }),
      ),
    );
    await user.click(within(article).getByRole("button", { name: "Edit" }));
    const edit = within(screen.getByRole("form", { name: "Edit evidence" }));
    await user.upload(
      edit.getByLabelText("Add screenshots"),
      screenshot("failed.png"),
    );
    await user.click(edit.getByRole("button", { name: "Save" }));
    await screen.findByRole("button", { name: "Retry failed.png" });
    await user.click(screen.getByRole("button", { name: "Add evidence" }));
    const draft = within(screen.getByRole("form", { name: "Add evidence" }));
    await user.type(
      draft.getByRole("textbox", { name: "What does it show?" }),
      "The draft survives",
    );
    await user.upload(
      draft.getByLabelText("Add screenshots"),
      screenshot("staged.png"),
    );

    issue = {
      ...issue,
      identifier: movedIdentifier,
      projectKey: "MOB",
      version: 2,
    };
    remote = { ...remote, title: "Evidence in the new project" };
    // The source project's move event already names the new identifier.
    live.change("PLAT", issue.id, movedIdentifier);
    await screen.findByRole("article", { name: remote.title });
    expect(
      screen.getByRole("textbox", { name: "What does it show?" }),
    ).toHaveValue("The draft survives");
    expect(
      screen.getByRole("button", { name: "Remove staged.png" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Retry failed.png" }),
    ).toBeVisible();
    await waitFor(() => {
      expect(live.watched()).toContain("MOB");
    });

    // A retry after the move refreshes the destination project's Evidence page.
    const destinationInvalidated = watchProjectEvidence(
      services.queryClient,
      "MOB",
    );

    server.use(
      http.post("*/api/v1/issues/:reference/evidence/:entry/images", () =>
        HttpResponse.json(
          { ...image, mediaRevision: 1, media: remote.media },
          { status: 201 },
        ),
      ),
    );
    await user.click(screen.getByRole("button", { name: "Retry failed.png" }));
    await waitFor(() => {
      expect(destinationInvalidated()).toBe(true);
    });

    remote = {
      ...remote,
      title: "Evidence updated after the move",
      version: 2,
    };
    live.change("MOB", issue.id, movedIdentifier);

    await expect(
      screen.findByRole("article", { name: remote.title }),
    ).resolves.toBeVisible();
  });

  it.each([
    ["UUID", issueEvidenceEntry.issueId],
    ["old identifier", oldIdentifier],
  ])(
    "refreshes evidence on an issue opened by %s",
    async (_kind, reference) => {
      const { body, status } = await call<IssueDetail>("/issues/PLAT-31");
      let remote = issueEvidenceEntry;

      expect(status).toBe(200);
      server.use(
        http.get(`*/api/v1/issues/${oldIdentifier}`, () =>
          HttpResponse.json(body),
        ),
        http.get(`*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`, () =>
          HttpResponse.json({ items: [remote], nextCursor: null }),
        ),
      );

      const { live } = await renderLive(`/issues/${reference}`);

      await screen.findByRole("article", { name: remote.title });
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });

      remote = { ...remote, title: "Evidence updated remotely", version: 2 };
      live.change("PLAT", issueEvidenceEntry.issueId, "PLAT-31");

      await expect(
        screen.findByRole("article", { name: remote.title }),
      ).resolves.toBeVisible();
    },
  );
});
