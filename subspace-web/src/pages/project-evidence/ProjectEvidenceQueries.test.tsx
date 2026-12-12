import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { problem } from "@/mocks/http.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { ProjectEvidence } from "@/integrations/project-evidence/types.ts";

const page = "/project-evidence?project=PLAT";
const endpoint = "*/api/v1/projects/:reference/evidence";
const streamIssue = /^PLAT-31 /u;

function content() {
  return within(screen.getByRole("main"));
}

function milestoneDisclosure() {
  const summary = content()
    .getByText("M2 Sessions end to end")
    .closest("summary");

  if (summary === null) throw new Error("Missing milestone disclosure.");

  return summary;
}

function pagedResponse(full: ProjectEvidence, cursors: string[]) {
  return http.get(endpoint, ({ request }) => {
    const params = new URL(request.url).searchParams;

    if (params.get("groupBy") !== "milestone") return;

    const cursor = params.get("cursor");

    if (cursor === null)
      return HttpResponse.json({
        ...full,
        items: full.items.slice(0, 1),
        nextCursor: "second-page",
      });

    cursors.push(cursor);

    return HttpResponse.json({
      ...full,
      groups: [],
      items: full.items.slice(1),
      nextCursor: null,
    });
  });
}

describe("the project evidence queries", () => {
  it("appends the next cursor's rows without replacing page one's groups", async () => {
    const user = userEvent.setup();

    const { body: full } = await call<ProjectEvidence>(
      "/projects/PLAT/evidence?groupBy=milestone",
    );

    const cursors: string[] = [];

    server.use(pagedResponse(full, cursors));
    await renderLive(`${page}&groupBy=milestone`);
    await screen.findByRole("main");

    const initiallyShown = await content().findByRole("link", {
      name: streamIssue,
    });

    const group = milestoneDisclosure();

    await user.click(group);
    await user.click(content().getByRole("button", { name: "Show more" }));
    await expect(
      content().findByRole("link", { name: /^PLAT-2 /u }),
    ).resolves.toBeVisible();
    expect(cursors).toStrictEqual(["second-page"]);
    expect(
      content().queryByRole("button", { name: "Show more" }),
    ).not.toBeInTheDocument();
    expect(initiallyShown).not.toBeVisible();
    expect(milestoneDisclosure()).toBe(group);
  });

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

    server.use(http.get(endpoint, () => problem(503, "Please try again.")));
    act(() => {
      live.change("PLAT", issueEvidenceEntry.issueId, "PLAT-31");
    });
    await content().findByText(/Showing what was last read/u);
    expect(issue).toBeVisible();

    server.use(http.get(endpoint, () => problem(404, "Project not found.")));
    act(() => {
      services.live.announceAccessChanged();
    });
    await content().findByRole("alert");
    expect(issue).not.toBeInTheDocument();
  });
});
