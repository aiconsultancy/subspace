import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { problem } from "@/mocks/http.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { ProjectEvidence } from "@/integrations/project-evidence/types.ts";

type LiveStream = Awaited<ReturnType<typeof renderLive>>["live"];

type Row = ProjectEvidence["items"][number];

const page = "/project-evidence?project=PLAT";
const pageEndpoint = "*/api/v1/projects/PLAT/evidence";
const streamIssue = /^PLAT-31 /u;

function content() {
  return within(screen.getByRole("main"));
}

async function newestEvidence() {
  const { body: full } = await call<ProjectEvidence>(
    "/projects/PLAT/evidence?groupBy=none",
  );

  const [first, second] = full.items;

  if (first === undefined || second === undefined)
    throw new Error("Missing evidence issues.");

  return { full, first, second };
}

function serveTwoPages(
  full: ProjectEvidence,
  ordered: readonly Row[],
  nextCursor: string,
  firstPageReady = Promise.resolve(),
) {
  const cursors: (string | null)[] = [];

  server.use(
    http.get(pageEndpoint, async ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");

      cursors.push(cursor);

      if (cursor === null) await firstPageReady;

      return HttpResponse.json({
        ...full,
        items: cursor === null ? ordered.slice(0, 1) : ordered.slice(1),
        nextCursor: cursor === null ? nextCursor : null,
      });
    }),
  );

  return cursors;
}

function visibleIssueTargets() {
  return content()
    .getAllByRole("link", { name: /^PLAT-\d+ /u })
    .map((link) => link.getAttribute("href"));
}

describe("live project evidence", () => {
  it("restarts the child project's evidence when a tracker in another project is renamed", async () => {
    const { body: tracker } = await call<{ id: string; version: number }>(
      "/issues/MOB-1",
    );

    const { body: child } = await call<{ version: number }>("/issues/PLAT-31");

    const reparented = await send("PATCH", "/issues/PLAT-31", {
      parentId: tracker.id,
      version: child.version,
    });

    expect(reparented.status).toBe(200);

    const { live } = await renderLive(page, { api: "organisation" });
    await screen.findByRole("main");
    await content().findByText("Offline mode");
    await waitFor(() => {
      expect(live.watched()).toStrictEqual(["PLAT"]);
    });

    const title = "Offline mode for field work";

    const renamed = await send("PATCH", "/issues/MOB-1", {
      title,
      version: tracker.version,
    });

    expect(renamed.status).toBe(200);
    act(() => {
      live.evidenceChanged("PLAT");
    });

    await expect(content().findByText(title)).resolves.toBeVisible();
    expect(content().queryByText("Offline mode")).toBeNull();
  });

  it.each<[string, (live: LiveStream, issue: Row) => void]>([
    [
      "evidence is added to an issue on page two",
      (live, { id, identifier }) => {
        live.change("PLAT", id, identifier, "issueUpdated");
      },
    ],
    [
      "events were lost",
      (live) => {
        live.reconnect();
      },
    ],
  ])("restarts at page one after %s", async (_case, tell) => {
    const user = userEvent.setup();
    const { full, first, second } = await newestEvidence();
    const firstTarget = `/issues/${first.identifier}#issue-evidence`;
    const secondTarget = `/issues/${second.identifier}#issue-evidence`;

    serveTwoPages(full, [first, second], "second-page");

    const { live } = await renderLive(`${page}&groupBy=none`, {
      api: "organisation",
    });

    await screen.findByRole("main");
    await user.click(
      await content().findByRole("button", { name: "Show more" }),
    );
    await content().findByRole("link", {
      name: new RegExp(`^${second.identifier} `, "u"),
    });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const { promise: firstPageHeld, resolve: releaseFirstPage } =
      Promise.withResolvers<void>();

    onTestFinished(() => {
      releaseFirstPage();
    });

    const cursors = serveTwoPages(
      full,
      [second, first],
      "new-second-page",
      firstPageHeld,
    );

    act(() => {
      tell(live, second);
    });
    await waitFor(() => {
      expect(cursors).toStrictEqual([null]);
    });
    expect(visibleIssueTargets()).toStrictEqual([firstTarget, secondTarget]);

    releaseFirstPage();
    const more = await content().findByRole("button", { name: "Show more" });

    expect(visibleIssueTargets()).toStrictEqual([secondTarget]);
    await user.click(more);
    await content().findByRole("link", {
      name: new RegExp(`^${first.identifier} `, "u"),
    });

    expect(visibleIssueTargets()).toStrictEqual([secondTarget, firstTarget]);
    expect(cursors).toStrictEqual([null, "new-second-page"]);
  });

  it("retires the continuation when a live reload fails", async () => {
    const user = userEvent.setup();
    const { full, first, second } = await newestEvidence();

    serveTwoPages(full, [first, second], "old-cursor");
    const { live } = await renderLive(`${page}&groupBy=none`);

    await screen.findByRole("main");
    const issue = await content().findByRole("link", { name: streamIssue });
    await content().findByRole("button", { name: "Show more" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    server.use(http.get(pageEndpoint, () => problem(400, "Could not reload.")));
    act(() => {
      live.change("PLAT", first.id, first.identifier, "issueUpdated");
    });

    const retry = await content().findByRole("button", { name: "Retry" });

    expect(issue).toBeVisible();
    expect(content().queryByRole("button", { name: "Show more" })).toBeNull();

    const cursors = serveTwoPages(full, [second, first], "new-cursor");

    await user.click(retry);
    await waitFor(() => {
      expect(issue).not.toBeInTheDocument();
    });
    const more = await content().findByRole("button", { name: "Show more" });

    await user.click(more);
    await content().findByRole("link", { name: streamIssue });
    expect(cursors).toStrictEqual([null, "new-cursor"]);
  });

  it("reads a new page one after leaving a pending live reload and returning to the filter", async () => {
    const user = userEvent.setup();
    const { full, first, second } = await newestEvidence();

    serveTwoPages(full, [first, second], "old-cursor");
    const { live } = await renderLive(`${page}&groupBy=none`);

    await screen.findByRole("main");
    await content().findByRole("link", { name: streamIssue });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    const { promise: firstRead, resolve: started } =
      Promise.withResolvers<AbortSignal>();

    onTestFinished(() => {
      release();
    });

    server.use(
      http.get(pageEndpoint, async ({ request }) => {
        started(request.signal);
        await held;

        return HttpResponse.json(full);
      }),
    );

    act(() => {
      live.change("PLAT", first.id, first.identifier);
    });
    const signal = await firstRead;
    const cursors = serveTwoPages(full, [second, first], "new-cursor");

    await user.click(content().getByRole("button", { name: "Done" }));
    await content().findByRole("link", { name: /^PLAT-3 /u });
    expect(signal.aborted).toBe(true);

    await user.click(content().getByRole("button", { name: "All" }));
    await content().findByRole("link", { name: /^PLAT-3 /u });
    expect(content().getByRole("button", { name: "Show more" })).toBeEnabled();
    expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
    expect(cursors).toStrictEqual([null, null]);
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
      live.change(
        "PLAT",
        issueEvidenceEntry.issueId,
        "PLAT-31",
        "issueUpdated",
      );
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
