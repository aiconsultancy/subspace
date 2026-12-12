import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const oldIdentifier = "MOB-31";

describe("evidence live updates", () => {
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
      http.get(`*/api/v1/issues/${movedIdentifier}/evidence`, () =>
        HttpResponse.json({ items: [remote], nextCursor: null }),
      ),
    );

    const { live } = await renderLive("/issues/PLAT-31");

    await screen.findByRole("article", { name: remote.title });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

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
    await waitFor(() => {
      expect(live.watched()).toContain("MOB");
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
        http.get("*/api/v1/issues/PLAT-31/evidence", () =>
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
