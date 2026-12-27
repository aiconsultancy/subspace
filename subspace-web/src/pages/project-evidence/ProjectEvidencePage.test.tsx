import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { labels } from "@/mocks/fixtures/labels.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
import { rowKeys } from "@/test/issues.ts";
import { renderApp } from "@/test/render.tsx";

import type { ProjectEvidence } from "@/integrations/project-evidence/types.ts";

const page = "/project-evidence?project=PLAT";
const endpoint = "*/api/v1/projects/:reference/evidence";
const streamIssue = /^PLAT-31 /u;
const trackerGroup = "Live updates for the web app";
const milestoneGroup = "M2 Sessions end to end";

async function openPage(path: string) {
  const app = await renderApp(path);

  await screen.findByRole("main");

  return app;
}

function content() {
  return within(screen.getByRole("main"));
}

function disclosure(title: string) {
  const summary = content()
    .getByText(title, { exact: true })
    .closest("summary, button");

  if (summary === null) throw new Error("Missing group disclosure.");

  return summary;
}

function readOneEvidenceRowPerPage() {
  const cursors: (string | null)[] = [];

  server.use(
    http.get(endpoint, async ({ request }) => {
      const url = new URL(request.url);

      if (url.searchParams.get("limit") === "1") return;

      cursors.push(url.searchParams.get("cursor"));
      url.searchParams.set("limit", "1");

      return fetch(url, { headers: request.headers });
    }),
  );

  return cursors;
}

describe("Project evidence", () => {
  it.each([
    ["tracker", trackerGroup],
    ["milestone", milestoneGroup],
  ] as const)(
    "shows folding %s groups and passes axe",
    async (grouping, label) => {
      const { container } = await openPage(`${page}&groupBy=${grouping}`);
      await content().findByRole("link", { name: streamIssue });
      const summary = disclosure(label);
      const user = userEvent.setup();

      expect(summary).toHaveTextContent(/\d+ of \d+ issues have evidence/u);
      await user.click(summary);
      expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
      await user.click(summary);
      expect(content().getByRole("link", { name: streamIssue })).toBeVisible();
      await expect(axe(container)).resolves.toHaveNoViolations();
    },
  );

  it("keeps the tracker evidence link available after folding with the keyboard", async () => {
    const { router } = await openPage(`${page}&groupBy=tracker`);
    const user = userEvent.setup();
    const child = await content().findByRole("link", { name: streamIssue });

    const fold = content().getByRole("button", {
      name: /Live updates for the web app/u,
    });

    const link = content().getByRole("link", {
      name: "Tracker evidence for PLAT-1",
    });

    expect(child).toHaveAttribute("href", "/issues/PLAT-31#issue-evidence");
    fold.focus();
    await user.keyboard(" ");
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(child).not.toBeInTheDocument();
    await user.tab();
    expect(link).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(router.state.location.href).toBe("/issues/PLAT-1#issue-evidence");
    });
  });

  it("omits the tracker action from milestone groups", async () => {
    await openPage(`${page}&groupBy=milestone`);
    await content().findByRole("link", { name: streamIssue });
    expect(
      content().queryByRole("link", { name: /^Tracker evidence/u }),
    ).toBeNull();
  });

  it("shows a single chronological list and totals without grouping, and passes axe", async () => {
    const { container } = await openPage(`${page}&groupBy=none`);

    const list = await content().findByRole("region", {
      name: "Issues with evidence",
    });

    expect(
      within(list)
        .getAllByRole("link", { name: /^PLAT-\d+ /u })
        .map(({ textContent }) => textContent),
    ).toStrictEqual([
      "Stream issue changes to the web app over server-sent events",
      "Reconnect the stream with back-off after a drop",
      "Store audit events in their own table",
      "Publish issue changes on the update stream",
    ]);
    expect(
      content().getByRole("status", { name: "Evidence totals" }),
    ).toHaveTextContent("4 issues with evidence · 4 items");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps state, author, grouping and search in the address, then clears the filters", async () => {
    const user = userEvent.setup();
    const { container, router } = await openPage(page);

    await content().findByRole("link", { name: streamIssue });
    await user.click(content().getByRole("button", { name: "Open" }));
    await user.selectOptions(
      content().getByRole("combobox", { name: "Group by" }),
      "none",
    );
    await user.selectOptions(
      content().getByRole("combobox", { name: "Added by" }),
      "agents",
    );

    const search = content().getByRole("searchbox", {
      name: "Search evidence",
    });

    await user.type(search, "state change{Enter}");
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject({
        project: "PLAT",
        state: "open",
        addedBy: "agents",
        groupBy: "none",
        q: "state change",
      });
    });
    await content().findByRole("link", { name: streamIssue });
    expect(
      content().queryByRole("link", {
        name: /completed issues? (has|have) no evidence/u,
      }),
    ).not.toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(content().getByRole("button", { name: "Done" }));
    await content().findByRole("heading", { name: "No evidence matches" });
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(content().getByRole("button", { name: "Clear filters" }));
    await content().findByRole("link", { name: streamIssue });
    expect(search).toHaveValue("");
    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      state: "all",
      addedBy: "anyone",
      groupBy: "none",
    });
  });

  it("cancels a queued search when clearing filters", async () => {
    const { router } = await openPage(`${page}&groupBy=none&q=no-match`);

    const clear = await content().findByRole("button", {
      name: "Clear filters",
    });

    const search = content().getByRole("searchbox", {
      name: "Search evidence",
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      fireEvent.change(search, { target: { value: "queued draft" } });
      expect(search).toHaveValue("queued draft");
      fireEvent.click(clear);
      expect(search).toHaveValue("");
      await act(async () => vi.advanceTimersByTimeAsync(300));
    } finally {
      vi.useRealTimers();
    }

    await content().findByRole("link", { name: streamIssue });
    expect(search).toHaveValue("");
    expect(new URLSearchParams(router.state.location.searchStr).has("q")).toBe(
      false,
    );
  });

  it("discards queued searches on Back and Forward within Project evidence", async () => {
    const { router } = await openPage(`${page}&q=earlier`);

    await content().findByRole("heading", { name: "No evidence matches" });
    await act(async () =>
      router.navigate({
        to: "/project-evidence",
        search: { project: "PLAT", q: "later" },
      }),
    );

    const search = content().getByRole("searchbox", {
      name: "Search evidence",
    });

    expect(search).toHaveValue("later");
    const navigated = vi.fn<() => void>();
    const unsubscribe = router.history.subscribe(navigated);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      for (const [direction, q] of [
        ["back", "earlier"],
        ["forward", "later"],
      ] as const) {
        fireEvent.change(search, { target: { value: "queued draft" } });
        await act(async () => {
          router.history[direction]();
        });
        expect(search).toHaveValue(q);

        await act(async () => vi.advanceTimersByTimeAsync(300));
        expect(router.state.location.search).toMatchObject({ q });
      }

      expect(navigated).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("keeps a link navigation when its destination is pending past the search debounce", async () => {
    const { router } = await openPage(page);
    const issue = await content().findByRole("link", { name: streamIssue });

    const search = content().getByRole("searchbox", {
      name: "Search evidence",
    });

    const route = router.routesById["/_shell/issues/$issueKey"];
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    const { promise: pending, resolve: started } =
      Promise.withResolvers<void>();

    const navigated = vi.fn<() => void>();
    const unsubscribe = router.history.subscribe(navigated);

    route.options.loader = async () => {
      started();
      await held;
    };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      fireEvent.change(search, { target: { value: "queued draft" } });
      fireEvent.click(issue);
      await pending;
      expect(search).toBeVisible();
      expect(router.history.location.pathname).toBe("/issues/PLAT-31");

      await act(async () => vi.advanceTimersByTimeAsync(300));

      expect(navigated).toHaveBeenCalledTimes(1);
      expect(router.history.location.pathname).toBe("/issues/PLAT-31");
    } finally {
      release();
      delete route.options.loader;
      unsubscribe();
      vi.useRealTimers();
    }

    await screen.findByRole("heading", {
      name: "Stream issue changes to the web app over server-sent events",
    });
  });

  it("shares the remembered project with Issues and links back with the completed gap filter", async () => {
    const user = userEvent.setup();
    const { router } = await openPage(page);

    await content().findByRole("link", { name: streamIssue });

    const gap = content().getByRole("link", {
      name: "1 completed issue has no evidence",
    });

    await user.click(gap);
    await content().findByRole("button", { name: "Remove No evidence filter" });
    expect(router.state.location.search).toMatchObject({
      project: "PLAT",
      view: "done",
      type: "issue",
      hasEvidence: false,
    });
    expect(
      content().getByRole("button", { name: "Done", pressed: true }),
    ).toBeVisible();

    await user.selectOptions(
      content().getByRole("combobox", { name: "Project" }),
      "MOB",
    );
    await user.click(
      within(screen.getByRole("list", { name: "Work" })).getByRole("link", {
        name: "Project evidence",
      }),
    );
    await expect(
      content().findByRole("link", { name: /^MOB-2 /u }),
    ).resolves.toBeVisible();
    await user.selectOptions(
      content().getByRole("combobox", { name: "Project" }),
      "PLAT",
    );
    await user.click(
      within(screen.getByRole("list", { name: "Work" })).getByRole("link", {
        name: "Issues",
      }),
    );
    await expect(
      content().findByRole("combobox", { name: "Project" }),
    ).resolves.toHaveValue("PLAT");
  });

  it("links to exactly the completed issues without evidence and shows the Type filter", async () => {
    const user = userEvent.setup();
    const { router } = await openPage("/project-evidence?project=MOB");

    await user.click(
      await content().findByRole("link", {
        name: "1 completed issue has no evidence",
      }),
    );
    await expect(
      content().findByRole("link", { name: /MOB-7/u }),
    ).resolves.toBeVisible();
    expect(rowKeys().toSorted()).toStrictEqual(["MOB-7"]);
    await user.click(content().getByRole("button", { name: /^Filters\s*2$/u }));

    const type = content().getByRole("combobox", { name: "Type" });

    expect(type).toHaveDisplayValue("Issues");
    await user.selectOptions(type, "");
    await content().findByRole("link", { name: /MOB-13/u });
    expect(router.state.location.search).not.toHaveProperty("type");
    expect(
      content().getByRole("button", { name: /^Filters\s*1$/u }),
    ).toBeVisible();
  });

  it("reloads Project evidence from page one after adding evidence without live updates", async () => {
    const cursors = readOneEvidenceRowPerPage();

    // RenderApp's idle transport delivers no live events.
    const { router } = await openPage(`${page}&groupBy=none`);
    const user = userEvent.setup();

    await user.click(
      await content().findByRole("button", { name: "Show more" }),
    );
    await content().findByRole("link", { name: /^PLAT-3 /u });
    expect(cursors).toStrictEqual([null, expect.any(String)]);
    await user.click(
      content().getByRole("link", {
        name: "1 completed issue has no evidence",
      }),
    );

    const completedIssue = { name: /Page every list with an opaque cursor/u };

    await user.click(await content().findByRole("link", completedIssue));
    await user.click(
      await content().findByRole("button", { name: "Add evidence" }),
    );
    const form = within(content().getByRole("form", { name: "Add evidence" }));
    const title = "Cursor paging verification";

    await user.click(form.getByRole("textbox", { name: "What does it show?" }));
    await user.paste(title);
    await user.click(form.getByRole("textbox", { name: "Notes" }));
    await user.paste("The list continued correctly.");
    await user.click(form.getByRole("button", { name: "Add evidence" }));
    await content().findByRole("article", { name: title });

    await act(async () => {
      router.history.back();
    });
    await content().findByRole("heading", { name: "No issues match" });
    await waitFor(() => {
      expect(
        content().queryByRole("link", completedIssue),
      ).not.toBeInTheDocument();
    });

    await act(async () => {
      router.history.back();
    });
    await content().findByRole("link", completedIssue);
    expect(
      content().getByRole("status", { name: "Evidence totals" }),
    ).toHaveTextContent("5 issues with evidence · 5 items");
    expect(
      content().queryByRole("link", {
        name: /completed issues? (has|have) no evidence/u,
      }),
    ).not.toBeInTheDocument();
    expect(content().getByRole("button", { name: "Show more" })).toBeEnabled();
    expect(cursors).toStrictEqual([null, expect.any(String), null]);
  });

  it("drops a completed issue from Open on return without live updates", async () => {
    const cursors = readOneEvidenceRowPerPage();
    const { router } = await openPage(`${page}&groupBy=none&state=open`);
    const user = userEvent.setup();

    await user.click(await content().findByRole("link", { name: streamIssue }));

    const properties = within(
      await screen.findByRole("complementary", { name: "Properties" }),
    );

    await user.click(properties.getByRole("button", { name: "Edit state" }));
    await user.selectOptions(
      properties.getByRole("combobox", { name: "State" }),
      "Done",
    );
    await properties.findByRole("button", { name: "Edit state" });
    expect(properties.queryByRole("button", { name: "Save state" })).toBeNull();

    await act(async () => {
      router.history.back();
    });
    await content().findByRole("link", { name: /^PLAT-3 /u });
    expect(content().queryByRole("link", { name: streamIssue })).toBeNull();
    expect(cursors).toStrictEqual([null, null]);
  });

  it("clears every Issues filter together after following the gap link", async () => {
    const user = userEvent.setup();
    const { router } = await openPage("/project-evidence?project=MOB");
    const reads: URLSearchParams[] = [];

    const completedReads = () =>
      reads.filter((params) => params.get("stateType") === "completed");

    server.use(
      http.get("*/api/v1/issues", ({ request }) => {
        reads.push(new URL(request.url).searchParams);
      }),
    );

    await user.click(
      await content().findByRole("link", {
        name: "1 completed issue has no evidence",
      }),
    );
    await user.click(
      await content().findByRole("button", { name: /^Filters\s*2$/u }),
    );
    await act(async () =>
      router.navigate({
        to: "/issues",
        search: (previous) => ({
          ...previous,
          priority: 2,
          assignee: ["me"],
          owner: ["none"],
          label: labels.bug.id,
          q: "cache",
        }),
      }),
    );
    await waitFor(() => {
      expect(completedReads().at(-1)?.get("q")).toBe("cache");
    });
    const beforeClear = completedReads().length;

    await user.click(content().getByRole("button", { name: "Clear filters" }));

    await content().findByRole("link", {
      name: /Cache the last lists for reading offline/u,
    });
    expect(
      content().queryByRole("button", { name: "Remove No evidence filter" }),
    ).not.toBeInTheDocument();
    expect(content().getByRole("button", { name: "Filters" })).toBeVisible();
    expect(
      content().getByRole("searchbox", { name: "Search issues" }),
    ).toHaveValue("");
    const urlSearch = new URLSearchParams(router.state.location.searchStr);

    expect(Object.fromEntries(urlSearch)).toStrictEqual({
      project: "MOB",
      view: "done",
    });
    expect(
      completedReads()
        .slice(beforeClear)
        .map((query) => Object.fromEntries(query)),
    ).toStrictEqual([
      {
        project: "MOB",
        stateType: "completed",
        order: "priority",
        limit: "200",
      },
    ]);
  });

  it("shows a removable Has evidence chip for the true URL filter", async () => {
    const user = userEvent.setup();
    const { router } = await openPage("/issues?project=PLAT&hasEvidence=true");

    await user.click(
      await content().findByRole("button", {
        name: "Remove Has evidence filter",
      }),
    );
    await waitFor(() => {
      expect(router.state.location.search).not.toHaveProperty("hasEvidence");
    });
  });

  it("counts several completed issues without evidence", async () => {
    await changeAnswer<ProjectEvidence>(
      "/projects/PLAT/evidence",
      ({ summary }) => ({
        summary: { ...summary, completedWithoutEvidence: 2 },
      }),
    );
    await openPage(page);

    await expect(
      content().findByRole("link", {
        name: "2 completed issues have no evidence",
      }),
    ).resolves.toBeVisible();
  });

  it("has an accessible empty project state", async () => {
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          summary: {
            issuesWithEvidence: 0,
            entries: 0,
            completedWithoutEvidence: 0,
          },
          groups: [],
          items: [],
          nextCursor: null,
        } satisfies ProjectEvidence),
      ),
    );
    const { container } = await openPage(page);

    await content().findByRole("heading", { name: "No evidence yet" });
    expect(
      content().queryByRole("link", {
        name: /completed issues? (has|have) no evidence/u,
      }),
    ).not.toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("has an accessible no-projects state with an empty directory", async () => {
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    const { container } = await openPage("/project-evidence");

    await content().findByRole("heading", { name: "No projects yet" });
    expect(
      content().queryByRole("combobox", { name: "Project" }),
    ).not.toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
