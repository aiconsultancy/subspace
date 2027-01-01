import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { rowKeys } from "@/test/issues.ts";
import { directoryOfProjectOnlyMember } from "@/test/project-only-member.ts";
import { renderApp } from "@/test/render.tsx";

import type { ApiMode, Persona } from "@/mocks/state.ts";

/** Fails every issue list read (the tab counts read `/issues/groups`) while `outage.on` is set. */
function failLists(outage: { on: boolean }) {
  server.use(
    http.get("*/api/v1/issues", () => {
      if (!outage.on) return;

      return HttpResponse.json(
        { title: "Server error", status: 500 },
        {
          status: 500,
          headers: { "content-type": "application/problem+json" },
        },
      );
    }),
  );
}

/** The projects each people list read names, "" for the organisation's. */
function recordPeopleReads() {
  const reads: string[] = [];

  server.use(
    http.get("*/api/v1/users", ({ request }) => {
      const query = new URL(request.url).searchParams;

      const named = [
        ...query.getAll("project"),
        ...query.getAll("projectKeys"),
      ];

      reads.push(...(named.length > 0 ? named : [""]));
    }),
  );

  return reads;
}

async function myIssues(
  path = "/issues/mine",
  persona: Persona = "admin",
  api: ApiMode = "accessContract",
) {
  const rendered = await renderApp(path, { persona, api });

  await screen.findByRole("heading", { level: 1, name: "My issues" });

  return rendered;
}

async function rowsShown() {
  await screen.findByText("Refresh open lists when a watched project changes");
}

describe("my issues", () => {
  it("opens on the issues assigned to me, grouped by state, with counts", async () => {
    const { container } = await myIssues();

    await rowsShown();

    const tabs = screen.getByRole("group", { name: "Which issues" });

    expect(
      within(tabs).getByRole("button", { name: /^Assigned to me/u }),
    ).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => {
      expect(
        within(tabs).getByRole("button", { name: /^Assigned to me/u }),
      ).toHaveTextContent(/\d/u);
    });
    expect(rowKeys()).toStrictEqual(
      expect.arrayContaining(["PLAT-7", "PLAT-4", "MOB-3"]),
    );
    expect(
      screen.getByText(/^In progress/u, { selector: "summary" }),
    ).toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("switches tab through the URL", async () => {
    const user = userEvent.setup();
    const { router } = await myIssues();

    await rowsShown();
    await user.click(screen.getByRole("button", { name: /^I own/u }));

    await waitFor(() => {
      expect(router.state.location.search).toHaveProperty("tab", "owned");
    });
    await screen.findByText("Live updates for the web app");
  });

  it("searches as you type and says when nothing matches", async () => {
    const user = userEvent.setup();

    await myIssues();
    await rowsShown();
    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      "queue",
    );

    await waitFor(() => {
      expect(rowKeys()).toStrictEqual(["MOB-3"]);
    });

    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      " nothing like this{Enter}",
    );

    await expect(
      screen.findByRole("heading", { name: "No issues match" }),
    ).resolves.toBeInTheDocument();
  });

  it("applies and clears local filters without changing the address", async () => {
    const user = userEvent.setup();

    const { router } = await myIssues("/issues/mine?tab=assigned");
    await rowsShown();

    const toggle = screen.getByRole("button", { name: /^Filters/u });

    await user.click(toggle);
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Priority" }),
      "Urgent",
    );

    expect(toggle).toHaveTextContent("Filters1");
    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      "queue{Enter}",
    );
    await waitFor(() => {
      expect(rowKeys()).not.toContain("PLAT-7");
    });
    expect(router.state.location.searchStr).toBe("?tab=assigned");

    await user.click(screen.getByRole("button", { name: "Clear filters" }));

    expect(toggle).toHaveTextContent(/^Filters$/u);
    expect(
      screen.getByRole("searchbox", { name: "Search issues" }),
    ).toHaveValue("");
    expect(router.state.location.searchStr).toBe("?tab=assigned");
  });

  it("filters by owner, except on I own, where the tab says who", async () => {
    const user = userEvent.setup();

    await myIssues("/issues/mine?tab=assigned");
    await rowsShown();

    const toggle = screen.getByRole("button", { name: /^Filters/u });

    await user.click(toggle);
    await user.click(screen.getByRole("button", { name: /^Owner/u }));
    await user.click(
      screen.getByRole("menuitemcheckbox", { name: "Owned by me" }),
    );
    await user.click(
      screen.getByRole("menuitemcheckbox", { name: "No owner" }),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(rowKeys()).not.toContain("PLAT-4");
    });
    expect(toggle).toHaveTextContent("Filters1");

    await user.click(screen.getByRole("button", { name: /^I own/u }));

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /^Owner/u }),
      ).not.toBeInTheDocument();
    });
    expect(toggle).toHaveTextContent(/^Filters$/u);
    expect(
      screen.queryByRole("button", { name: /^Assignee/u }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Following/u }));
    expect(
      screen.getByRole("button", { name: "Owner 2 selected" }),
    ).toBeVisible();
    expect(toggle).toHaveTextContent("Filters1");
  });

  it("asks for the owners of current projects alone with scoped access", async () => {
    const user = userEvent.setup();
    const reads = recordPeopleReads();

    await myIssues("/issues/mine?tab=assigned");
    await rowsShown();
    await user.click(screen.getByRole("button", { name: /^Filters/u }));
    await user.click(screen.getByRole("button", { name: /^Owner/u }));
    await screen.findByRole("menuitemcheckbox", { name: "Rui Barros" });

    expect(reads).toContain("PLAT");
    expect(reads).not.toContain("LEG");
  });

  it("asks once for the owners with organisation-wide access", async () => {
    const user = userEvent.setup();
    const reads = recordPeopleReads();

    await myIssues("/issues/mine?tab=assigned", "admin", "organisation");
    await rowsShown();
    await user.click(screen.getByRole("button", { name: /^Filters/u }));
    await user.click(screen.getByRole("button", { name: /^Owner/u }));
    await screen.findByRole("menuitemcheckbox", { name: "Rui Barros" });

    // Other parts of the page read the organisation's list too.
    expect(reads.filter((project) => project !== "")).toStrictEqual([]);
  });

  it("offers the people of every project the person reads as owners", async () => {
    const user = userEvent.setup();

    directoryOfProjectOnlyMember();
    await myIssues("/issues/mine?tab=assigned");
    await rowsShown();
    await user.click(screen.getByRole("button", { name: /^Filters/u }));

    await user.click(screen.getByRole("button", { name: /^Owner/u }));

    await expect(
      screen.findByRole("menuitemcheckbox", { name: "Rui Barros" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Ada Kim" }),
    ).not.toBeInTheDocument();
  });

  it("hides sub-issues and remembers the choice", async () => {
    const user = userEvent.setup();

    await myIssues("/issues/mine?tab=owned");
    await screen.findByText("Show the live status in the rail");
    expect(screen.getAllByText("Sub-issue of PLAT-1:")).not.toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Hide sub-issues" }));

    expect(
      screen.queryByText("Show the live status in the rail"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText(/matching sub-issues are hidden$/u),
    ).toBeInTheDocument();
    expect(globalThis.localStorage.getItem("subspace.issues.subIssues")).toBe(
      "hidden",
    );
  });

  it("tells viewers they can only read, and offers no New issue", async () => {
    await myIssues("/issues/mine", "viewer");

    await expect(
      screen.findByText(/You can view/u),
    ).resolves.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "New issue" }),
    ).not.toBeInTheDocument();
  });

  it("opens on the first tab with issues and shows who is missing", async () => {
    const { router } = await myIssues("/issues/mine", "viewer");

    const tabs = screen.getByRole("group", { name: "Which issues" });

    await waitFor(() => {
      expect(
        within(tabs).getByRole("button", { name: /^Following/u }),
      ).toHaveAttribute("aria-pressed", "true");
    });
    await screen.findByText("Search across issues and decisions");
    expect(router.state.location.search).not.toHaveProperty("tab");
    expect(
      within(tabs).getByRole("button", { name: /^Assigned to me/u }),
    ).toHaveTextContent("Assigned to me0");
    expect(
      screen.getAllByRole("img", { name: "Assignee: Unassigned" }),
    ).not.toHaveLength(0);
  });

  it("opens Assigned to me without numbers when the counts fail", async () => {
    server.use(
      http.get("*/api/v1/issues/groups", () =>
        HttpResponse.json(
          { title: "Server error", status: 500 },
          {
            status: 500,
            headers: { "content-type": "application/problem+json" },
          },
        ),
      ),
    );
    await myIssues();
    await rowsShown();

    const tabs = screen.getByRole("group", { name: "Which issues" });

    expect(
      within(tabs).getByRole("button", { name: "Assigned to me" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      within(tabs).getByRole("button", { name: "I own" }),
    ).toBeInTheDocument();
  });

  it("shows the problem when the list can't load, and tries again", async () => {
    const user = userEvent.setup();

    const outage = { on: true };

    failLists(outage);
    await renderApp("/issues/mine?tab=assigned");

    const retry = await screen.findByRole("button", { name: "Try again" });

    outage.on = false;
    await user.click(retry);

    await expect(
      screen.findByText("Refresh open lists when a watched project changes"),
    ).resolves.toBeInTheDocument();
  });

  it("shows the skeleton while loading", async () => {
    await renderApp("/issues/mine?tab=assigned");

    await expect(
      screen.findByText("Loading your issues"),
    ).resolves.toBeInTheDocument();
  });
});
