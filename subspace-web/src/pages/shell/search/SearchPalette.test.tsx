import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { launchGuideId } from "@/mocks/fixtures/documents.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch } from "@/test/search.ts";

function groupNames() {
  return within(screen.getByRole("listbox", { name: "Search results" }))
    .getAllByRole("group")
    .map((group) => group.getAttribute("aria-label"));
}

describe("Global search", () => {
  it("distinguishes identical titles and still shows older results without context", async () => {
    const title = "Publish release notes";
    const projectKey = "PLAT";

    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: {
            items: [
              {
                id: "1",
                identifier: "PLAT-1",
                title,
                projectKey,
                type: "tracker",
                stateName: "In review",
                stateType: "started",
              },
              {
                id: "2",
                identifier: "PLAT-2",
                title,
                projectKey,
                type: "issue",
                stateName: "Done",
                stateType: "completed",
              },
              { id: "3", identifier: "PLAT-3", title, projectKey },
            ],
            hasMore: false,
          },
          decisions: {
            items: [
              {
                id: "4",
                identifier: "D-00004-PLAT",
                title,
                projectKey,
                status: "accepted",
                decidedOn: "2026-10-12",
              },
              { id: "5", identifier: "D-00005-PLAT", title, projectKey },
            ],
            hasMore: false,
          },
          projects: { items: [], hasMore: false },
        }),
      ),
    );

    const user = userEvent.setup();

    await renderApp("/issues/mine");
    await user.click(
      await screen.findByRole("button", { name: "Search workspace" }),
    );
    await user.type(
      await screen.findByRole("combobox", { name: /Search issues/u }),
      "Publish",
    );

    await expect(
      screen.findByRole("option", {
        name: /^Publish release notes\s*Tracker · In review\s*PLAT-1$/u,
      }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*Issue · Done\s*PLAT-2$/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", { name: /^Publish release notes\s*PLAT-3$/u }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*Accepted · 12 Oct 2026\s*D-00004-PLAT$/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("option", {
        name: /^Publish release notes\s*D-00005-PLAT$/u,
      }),
    ).toBeVisible();
  });

  it("shows a document beside the other results, without a key", async () => {
    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({
          issues: { items: [], hasMore: false },
          decisions: { items: [], hasMore: false },
          projects: {
            items: [
              { id: "1", key: "NAV", name: "Navigation", archived: false },
            ],
            hasMore: false,
          },
          documents: {
            items: [{ id: "2", title: "Navigation checklist" }],
            hasMore: false,
          },
        }),
      ),
    );

    const user = userEvent.setup();

    await renderApp("/issues/mine");
    await user.click(
      await screen.findByRole("button", { name: "Search workspace" }),
    );
    await user.type(
      await screen.findByRole("combobox", { name: /Search issues/u }),
      "Navigation",
    );

    await expect(
      screen.findByRole("option", { name: /Navigation.*NAV/u }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("option", { name: "Navigation checklist" }),
    ).toBeVisible();
  });

  it("groups documents between issues and decisions, and opens one", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/issues/mine");

    await user.click(
      await screen.findByRole("button", { name: "Search workspace" }),
    );
    await user.type(
      await screen.findByRole("combobox", { name: /Search issues/u }),
      "token",
    );

    await screen.findByRole("option", { name: /^Launch guide/u });
    expect(groupNames()).toStrictEqual(["Issues", "Documents", "Decisions"]);
    expect(
      within(screen.getByRole("group", { name: "Documents" }))
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toStrictEqual([
      "Launch guide for teams that move to the new platform“…the day - Tell every team a week before it moves. Session tokens from the old service stop working on the day. - Send integrators the rate limits, once the guide…”",
      "Release checklist“…office proxy (PLAT-31) - [ ] Tell integrators when their tokens start to expire (PLAT-12) - [ ] Publish the rate limits (PLAT-24)”",
    ]);

    await user.click(screen.getByRole("button", { name: "Documents" }));
    await waitFor(() => {
      expect(groupNames()).toStrictEqual(["Documents"]);
    });
    await expect(screen.findByText("2 results")).resolves.toBeVisible();
    await user.click(screen.getByRole("option", { name: /^Launch guide/u }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/documents/${launchGuideId}`,
      );
    });

    // A document opened from search is among the recent searches.
    await user.click(
      await screen.findByRole("button", { name: "Search workspace" }),
    );
    await expect(
      screen.findByRole("option", { name: /^Launch guide/u }),
    ).resolves.toBeVisible();
  });

  it.each([
    ["a page", "inbox", "1 result"],
    ["a typed key", "PLAT-999", "1 result"],
    ["nothing", "unmatched", "0 results"],
  ])("counts %s when no record matches", async (_, text, count) => {
    const empty = { items: [], hasMore: false };

    server.use(
      http.get("*/api/v1/search", () =>
        HttpResponse.json({ issues: empty, decisions: empty, projects: empty }),
      ),
    );
    await renderApp("/issues/mine");

    const { user, input } = await openSearch();

    await user.type(input, text);
    await expect(screen.findByText(count)).resolves.toBeVisible();
  });
});
