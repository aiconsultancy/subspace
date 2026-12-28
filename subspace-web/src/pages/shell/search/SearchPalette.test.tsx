import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch } from "@/test/search.ts";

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

  it("keeps the existing results when the response adds a documents group", async () => {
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
      screen.queryByRole("option", { name: /Navigation checklist/u }),
    ).not.toBeInTheDocument();
  });

  it("opens without asking again who awaits access", async () => {
    const { services } = await renderApp("/issues/mine");
    const asked = countRequests(server.events, "/api/v1/users");

    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    // As old as after half a minute, when a new reader would ask again.
    await services.queryClient.invalidateQueries({ refetchType: "none" });

    const before = asked();

    await openSearch();
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(asked()).toBe(before);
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
