import { act, screen, waitFor, within } from "@testing-library/react";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { problem } from "@/mocks/http.ts";
import { renderLive } from "@/test/live-transport.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

const page = "/project-evidence?project=PLAT";
const pageEndpoint = "*/api/v1/projects/PLAT/evidence";
const streamIssue = /^PLAT-31 /u;

function content() {
  return within(screen.getByRole("main"));
}

describe("live project evidence", () => {
  it("refreshes on an issue update, retains rows through a failure and clears revoked data", async () => {
    const { live, services } = await renderLive(page);

    await screen.findByRole("main");
    const issue = await content().findByRole("link", { name: streamIssue });

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const added = await send("POST", "/issues/PLAT-31/evidence", {
      title: "Refreshed evidence",
    });

    expect(added.status).toBe(201);
    act(() => {
      live.change("PLAT", issueEvidenceEntry.issueId, "PLAT-31");
    });
    await content().findByText("Refreshed evidence");
    expect(content().getByRole("link", { name: streamIssue })).toBe(issue);

    server.use(http.get(pageEndpoint, () => problem(503, "Please try again.")));
    act(() => {
      live.change("PLAT", issueEvidenceEntry.issueId, "PLAT-31");
    });
    await content().findByText(/Showing what was last read/u);
    expect(issue).toBeVisible();

    server.use(
      http.get(pageEndpoint, () => problem(404, "Project not found.")),
    );
    act(() => {
      services.live.announceAccessChanged();
    });
    await content().findByRole("alert");
    expect(issue).not.toBeInTheDocument();
  });
});
