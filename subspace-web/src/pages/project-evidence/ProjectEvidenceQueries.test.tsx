import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { problem } from "@/mocks/http.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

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

function pagedResponse(
  full: ProjectEvidence,
  cursors: string[],
  releasePage: Promise<void>,
) {
  const firstItems = full.items.slice(0, 1);

  return http.get(endpoint, async ({ request }) => {
    const params = new URL(request.url).searchParams;

    if (params.get("groupBy") !== "milestone") return;

    const cursor = params.get("cursor");

    if (cursor === null)
      return HttpResponse.json({
        ...full,
        items: firstItems,
        nextCursor: "second-page",
      });

    cursors.push(cursor);
    await releasePage;

    return HttpResponse.json({
      ...full,
      items: full.items.slice(1),
      nextCursor: null,
    });
  });
}

async function openPagedEvidence(releasePage = Promise.resolve()) {
  const { body: full } = await call<ProjectEvidence>(
    "/projects/PLAT/evidence?groupBy=milestone",
  );

  const cursors: string[] = [];

  server.use(pagedResponse(full, cursors, releasePage));
  await renderApp(`${page}&groupBy=milestone`);
  await screen.findByRole("main");

  const initiallyShown = await content().findByRole("link", {
    name: streamIssue,
  });

  return { cursors, initiallyShown };
}

function changedPages(
  ...pages: readonly (ProjectEvidence | Promise<Response>)[]
) {
  const requests: (string | null)[] = [];

  server.use(
    http.get(endpoint, ({ request }) => {
      const response = pages[requests.length];

      requests.push(new URL(request.url).searchParams.get("cursor"));

      if (response === undefined)
        throw new Error("Unexpected evidence request.");

      return response instanceof Promise
        ? response
        : HttpResponse.json(response);
    }),
  );

  return requests;
}

async function showMoreMilestoneEvidence() {
  const app = await renderApp(`${page}&groupBy=milestone`);
  await screen.findByRole("main");
  await content().findByRole("link", { name: streamIssue });
  await userEvent.click(content().getByRole("button", { name: "Show more" }));

  return app;
}

function staleCursor() {
  return Promise.resolve(
    problem(409, "Project evidence changed.", {
      type: "urn:subspace:problem:stale-cursor",
    }),
  );
}

describe("the project evidence queries", () => {
  it.each([403, 404])(
    "discards a fresh snapshot for another filter after a %i",
    async (status) => {
      const user = userEvent.setup();

      const { body: full } = await call<ProjectEvidence>(
        "/projects/PLAT/evidence",
      );

      const { promise: heldRead, resolve: releaseRead } =
        Promise.withResolvers<Response>();

      onTestFinished(() => {
        releaseRead(HttpResponse.json(full));
      });

      const requests = changedPages(
        { ...full, nextCursor: "old-cursor" },
        Promise.resolve(problem(status, "Cannot read project evidence.")),
        heldRead,
      );

      await renderApp(page);
      await screen.findByRole("main");
      await content().findByRole("link", { name: streamIssue });
      await user.click(content().getByRole("button", { name: "Open" }));
      await content().findByRole("heading", { name: "Project not found" });
      await user.click(content().getByRole("button", { name: "All" }));

      expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
      expect(content().queryByRole("button", { name: "Show more" })).toBeNull();
      await waitFor(() => {
        expect(requests).toStrictEqual([null, null, null]);
      });

      releaseRead(HttpResponse.json(full));
      await expect(
        content().findByRole("link", { name: streamIssue }),
      ).resolves.toBeVisible();
    },
  );

  it("keeps denied rows and their cursor discarded when a later refresh fails", async () => {
    const user = userEvent.setup();

    const { body: full } = await call<ProjectEvidence>(
      "/projects/PLAT/evidence",
    );

    const unavailable = () =>
      Promise.resolve(problem(503, "Please try again."));

    const requests = changedPages(
      { ...full, nextCursor: "denied-cursor" },
      Promise.resolve(problem(403, "Cannot read project evidence.")),
      unavailable(),
      unavailable(),
      unavailable(),
      full,
    );

    const { services } = await renderApp(page);
    await screen.findByRole("main");
    const issue = await content().findByRole("link", { name: streamIssue });
    await user.click(content().getByRole("button", { name: "Show more" }));
    await content().findByRole("heading", { name: "Project not found" });
    expect(issue).not.toBeInTheDocument();

    await act(async () => {
      await services.queryClient.refetchQueries({
        queryKey: projectEvidenceKeys.project("PLAT"),
      });
    });

    const retry = await content().findByRole("button", { name: "Try again" });

    expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
    expect(content().queryByRole("button", { name: "Show more" })).toBeNull();
    await user.click(retry);
    await expect(
      content().findByRole("link", { name: streamIssue }),
    ).resolves.toBeVisible();
    expect(requests).toStrictEqual([
      null,
      "denied-cursor",
      null,
      null,
      null,
      null,
    ]);
  });

  it("loads the next cursor once, fills the existing groups and preserves their disclosure state", async () => {
    const user = userEvent.setup();
    const { promise, resolve } = Promise.withResolvers<void>();
    const { cursors, initiallyShown } = await openPagedEvidence(promise);
    const group = milestoneDisclosure();

    await user.click(group);
    await user.dblClick(content().getByRole("button", { name: "Show more" }));

    try {
      await expect(
        content().findByRole("button", { name: "Loading…" }),
      ).resolves.toHaveAttribute("aria-disabled", "true");
    } finally {
      resolve();
    }

    await expect(
      content().findByRole("link", { name: /^PLAT-2 /u }),
    ).resolves.toBeVisible();
    content().getByText("No milestone", { exact: true });
    expect(cursors).toStrictEqual(["second-page"]);
    expect(initiallyShown).not.toBeVisible();
    expect(milestoneDisclosure()).toBe(group);
  });

  it("restarts on a stale cursor and keeps accepted rows until page one arrives", async () => {
    const { body: full } = await call<ProjectEvidence>(
      "/projects/PLAT/evidence?groupBy=milestone",
    );

    const { promise: heldReload, resolve: releaseReload } =
      Promise.withResolvers<Response>();

    const reordered = HttpResponse.json({
      ...full,
      items: full.items.slice(1),
      nextCursor: "new-second-page",
    });

    onTestFinished(() => {
      releaseReload(reordered);
    });

    const requests = changedPages(
      { ...full, items: full.items.slice(0, 1), nextCursor: "second-page" },
      staleCursor(),
      heldReload,
    );

    const { services } = await showMoreMilestoneEvidence();
    await waitFor(() => {
      expect(requests).toStrictEqual([null, "second-page", null]);
    });
    expect(
      services.queryClient.getQueriesData({
        queryKey: projectEvidenceKeys.project("PLAT"),
      }),
    ).toHaveLength(1);
    const first = content().getByRole("link", { name: streamIssue });

    expect(first).toBeVisible();
    expect(content().queryByRole("button", { name: "Show more" })).toBeNull();

    releaseReload(reordered);
    await content().findByRole("link", { name: /^PLAT-2 /u });
    expect(first).not.toBeInTheDocument();
    expect(content().getByRole("button", { name: "Show more" })).toBeEnabled();
  });

  it.each([400, 409])(
    "offers a restart rather than retrying the continuation after a %i",
    async (status) => {
      const { body: full } = await call<ProjectEvidence>(
        "/projects/PLAT/evidence?groupBy=milestone",
      );

      const requests = changedPages(
        { ...full, items: full.items.slice(0, 1), nextCursor: "second-page" },
        Promise.resolve(problem(status, "Cannot continue.")),
        { ...full, nextCursor: null },
      );

      await showMoreMilestoneEvidence();
      await content().findByRole("alert");
      expect(content().getByRole("link", { name: streamIssue })).toBeVisible();
      expect(content().queryByRole("button", { name: "Show more" })).toBeNull();
      expect(requests).toStrictEqual([null, "second-page"]);

      await userEvent.click(
        content().getByRole("button", { name: "Restart from page one" }),
      );
      await content().findByRole("link", { name: /^PLAT-2 /u });
      expect(requests).toStrictEqual([null, "second-page", null]);
    },
  );

  it.each([
    ["groups", (page: ProjectEvidence) => ({ ...page, groups: [] })],
    [
      "summary",
      (page: ProjectEvidence) => ({
        ...page,
        summary: { ...page.summary, entries: 99 },
      }),
    ],
  ] as const)(
    "restarts when continuation %s differ",
    async (_field, change) => {
      const { body: full } = await call<ProjectEvidence>(
        "/projects/PLAT/evidence?groupBy=milestone",
      );

      const second = { ...full, items: full.items.slice(1), nextCursor: null };

      const { promise: held, resolve: release } =
        Promise.withResolvers<Response>();

      onTestFinished(() => {
        release(HttpResponse.json(full));
      });

      const requests = changedPages(
        { ...full, items: full.items.slice(0, 1), nextCursor: "second-page" },
        change(second),
        held,
      );

      await showMoreMilestoneEvidence();
      await waitFor(() => {
        expect(requests).toStrictEqual([null, "second-page", null]);
      });
      expect(content().getByRole("link", { name: streamIssue })).toBeVisible();
      expect(content().queryByRole("link", { name: /^PLAT-2 /u })).toBeNull();
      release(HttpResponse.json(second));
      await content().findByRole("link", { name: /^PLAT-2 /u });
      expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
    },
  );

  it("keeps Show more for a temporary continuation failure", async () => {
    const { body: full } = await call<ProjectEvidence>(
      "/projects/PLAT/evidence?groupBy=milestone",
    );

    const unavailable = () =>
      Promise.resolve(problem(503, "Please try again."));

    const requests = changedPages(
      { ...full, items: full.items.slice(0, 1), nextCursor: "second-page" },
      unavailable(),
      unavailable(),
      unavailable(),
      { ...full, items: full.items.slice(1), nextCursor: null },
    );

    await showMoreMilestoneEvidence();
    await content().findByRole("alert");
    expect(
      content().queryByRole("button", { name: "Restart from page one" }),
    ).toBeNull();
    await userEvent.click(content().getByRole("button", { name: "Show more" }));
    await content().findByRole("link", { name: /^PLAT-2 /u });
    expect(requests).toStrictEqual([
      null,
      ...Array<string>(4).fill("second-page"),
    ]);
  });

  it("keeps two accepted pages through a failed reload and retries from page one", async () => {
    const user = userEvent.setup();

    const { body: full } = await call<ProjectEvidence>(
      "/projects/PLAT/evidence?groupBy=milestone",
    );

    const { promise: heldReload, resolve: failReload } =
      Promise.withResolvers<Response>();

    onTestFinished(() => {
      failReload(problem(400, "Could not reload evidence."));
    });

    const requests = changedPages(
      { ...full, items: full.items.slice(0, 1), nextCursor: "second-page" },
      { ...full, items: full.items.slice(1), nextCursor: "third-page" },
      staleCursor(),
      heldReload,
      { ...full, items: full.items.slice(1), nextCursor: null },
    );

    await showMoreMilestoneEvidence();
    const first = content().getByRole("link", { name: streamIssue });
    const second = await content().findByRole("link", { name: /^PLAT-2 /u });

    await user.click(content().getByRole("button", { name: "Show more" }));
    await waitFor(() => {
      expect(requests).toStrictEqual([null, "second-page", "third-page", null]);
    });

    const visibleIssues = () =>
      content().getAllByRole("link", { name: /^PLAT-(31|2) /u });

    expect(visibleIssues()).toStrictEqual([first, second]);

    failReload(problem(400, "Could not reload evidence."));
    await content().findByText(/Showing what was last read/u);
    const retry = content().getByRole("button", { name: "Retry" });

    expect(visibleIssues()).toStrictEqual([first, second]);
    await user.click(retry);
    await waitFor(() => {
      expect(first).not.toBeInTheDocument();
    });
    expect(second).toBeVisible();
    expect(requests).toStrictEqual([
      null,
      "second-page",
      "third-page",
      null,
      null,
    ]);
  });
});
