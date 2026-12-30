import { screen, waitFor, within } from "@testing-library/react";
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
