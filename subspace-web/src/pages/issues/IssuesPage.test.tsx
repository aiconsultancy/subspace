import { screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, delay, http } from "msw";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { groupNames, rowKeys } from "@/test/issues.ts";
import { server } from "@/test/msw-server.ts";
import { directoryOfProjectOnlyMember } from "@/test/project-only-member.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

/** Answers every issue list read with a 503 and a reference while `outage.on` is set. */
function briefOutage(outage: { on: boolean }) {
  server.use(
    http.get("*/api/v1/issues", () => {
      if (!outage.on) return;

      return HttpResponse.json(
        { title: "Unavailable", status: 503, correlationId: "ref-example-1" },
        {
          status: 503,
          headers: { "content-type": "application/problem+json" },
        },
      );
    }),
  );
}

async function projectIssues(path: string, persona: Persona = "admin") {
  const rendered = await renderApp(path, { persona });

  await screen.findByRole("heading", { level: 1, name: "Issues" });

  return rendered;
}

describe("project issues", () => {
  it("lists every issue in the project by its workflow states", async () => {
    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");

    expect(
      screen.getByText("Every issue in Platform API, grouped by state."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("combobox", { name: "Project" }),
    ).toHaveDisplayValue("PLAT · Platform API");
    // Sub-issues sit under their tracker, so a state with only sub-issues has no group.
    expect(groupNames()).toStrictEqual([
      "In progress",
      "Todo",
      "Backlog",
      "Triage",
      "Cancelled",
      "Duplicate",
    ]);
    expect(rowKeys()).toContain("PLAT-14");
  });

  it("passes an accessibility check", async () => {
    const { container } = await projectIssues("/issues?project=PLAT");

    await screen.findByText("Live updates for the web app");

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("narrows to a view through the URL", async () => {
    const user = userEvent.setup();
    const { router } = await projectIssues("/issues?project=PLAT");

    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: "Backlog" }));

    await waitFor(() => {
      expect(router.state.location.search).toHaveProperty("view", "backlog");
    });
    await waitFor(() => {
      expect(rowKeys()).not.toContain("PLAT-1");
    });
    expect(rowKeys()).toContain("PLAT-20");
  });

  it("switches project and remembers it for next time", async () => {
    const user = userEvent.setup();
    const { router } = await projectIssues("/issues?project=PLAT");

    await screen.findByText("Live updates for the web app");
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      "MOB",
    );

    await screen.findByText("Offline mode");
    expect(router.state.location.search).toHaveProperty("project", "MOB");
    expect(globalThis.localStorage.getItem("subspace.issues.project")).toBe(
      "MOB",
    );
  });

  it("opens the last project chosen when the URL names none", async () => {
    globalThis.localStorage.setItem("subspace.issues.project", "MOB");

    await projectIssues("/issues");

    await expect(
      screen.findByText("Offline mode"),
    ).resolves.toBeInTheDocument();
  });

  it("matches any selected assignee and names the parent of a matching child", async () => {
    const user = userEvent.setup();

    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: /^Filters/u }));
    await user.click(screen.getByRole("button", { name: /^Assignee/u }));
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Rui Barros" }),
    );
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Perseus (agent)" }),
    );
    await user.keyboard("{Escape}");

    expect(
      (
        await screen.findAllByTitle(
          "Sub-issue of PLAT-7: Issue tracker API, version 1",
        )
      ).length,
    ).toBeGreaterThan(0);
    expect(rowKeys()).toStrictEqual(
      expect.arrayContaining(["PLAT-9", "PLAT-10"]),
    );
    expect(rowKeys()).not.toContain("PLAT-8");
    expect(
      screen.getByRole("button", { name: "Assignee 2 selected" }),
    ).toBeVisible();
  });

  it("filters by multiple owners and clears each selection", async () => {
    const user = userEvent.setup();

    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: /^Filters/u }));

    const owner = screen.getByRole("button", { name: /^Owner/u });
    await user.click(owner);

    const menu = screen.getByRole("menu");

    const mine = within(menu).getByRole("menuitemcheckbox", {
      name: "Owned by me",
    });

    await user.click(mine);
    await waitFor(() => {
      expect(rowKeys()).not.toContain("PLAT-4");
    });
    expect(rowKeys()).toContain("PLAT-1");

    const rui = await within(menu).findByRole("menuitemcheckbox", {
      name: "Rui Barros",
    });

    expect(
      within(menu).queryByRole("menuitemcheckbox", { name: /agent/u }),
    ).not.toBeInTheDocument();

    await user.click(rui);
    await waitFor(() => {
      expect(rowKeys()).toStrictEqual(
        expect.arrayContaining(["PLAT-4", "PLAT-1"]),
      );
    });
    expect(screen.getByRole("button", { name: /^Filters/u })).toHaveTextContent(
      "1",
    );

    await user.click(mine);
    await user.click(rui);
    await user.click(
      within(menu).getByRole("menuitemcheckbox", { name: "No owner" }),
    );
    await waitFor(() => {
      expect(rowKeys()).toStrictEqual(["PLAT-14"]);
    });

    await user.click(
      within(menu).getByRole("menuitem", { name: "Clear selection" }),
    );
    expect(owner).toHaveAccessibleName("Owner Anyone");
  });

  it("keeps all selected owners when switching project", async () => {
    const user = userEvent.setup();
    const listReads: { project: string | null; owner: string[] }[] = [];

    server.use(
      http.get("*/api/v1/issues", ({ request }) => {
        const url = new URL(request.url);

        listReads.push({
          project: url.searchParams.get("project"),
          owner: url.searchParams.getAll("owner"),
        });
      }),
    );

    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: /^Filters/u }));

    const owner = screen.getByRole("button", { name: /^Owner/u });
    await user.click(owner);
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Noor Haddad" }),
    );
    await user.click(
      await screen.findByRole("menuitemcheckbox", { name: "Rui Barros" }),
    );
    await user.keyboard("{Escape}");

    await user.selectOptions(
      screen.getByRole("combobox", { name: "Project" }),
      "MOB · Mobile app",
    );
    await user.click(owner);
    await expect(
      screen.findByRole("menuitemcheckbox", {
        name: "Noor Haddad",
        checked: true,
      }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("menuitemcheckbox", {
        name: "Rui Barros",
        checked: true,
      }),
    ).resolves.toBeVisible();
    expect(screen.getByRole("button", { name: /^Filters/u })).toHaveTextContent(
      "1",
    );

    await waitFor(() => {
      expect(listReads).toContainEqual({
        project: "MOB",
        owner: [
          "00000000-0000-4000-8000-000000000002",
          "00000000-0000-4000-8000-000000000003",
        ],
      });
    });
  });

  it("offers the project's people and agents to a member of the project alone", async () => {
    const user = userEvent.setup();

    directoryOfProjectOnlyMember();
    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: /^Filters/u }));
    await user.click(screen.getByRole("button", { name: /^Assignee/u }));

    await expect(
      screen.findByRole("menuitemcheckbox", { name: "Rui Barros" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("menuitemcheckbox", { name: "Perseus (agent)" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Ines Duarte" }),
    ).not.toBeInTheDocument();
  });

  it("says when a project isn't available, archived ones included", async () => {
    await projectIssues("/issues?project=LEG");

    await expect(
      screen.findByRole("heading", { name: "Project not found" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "New issue" }),
    ).not.toBeInTheDocument();
  });

  it("tells viewers they can only read", async () => {
    await projectIssues("/issues?project=PLAT", "viewer");

    await expect(
      screen.findByText(/You can view Platform API/u),
    ).resolves.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "New issue" }),
    ).not.toBeInTheDocument();
  });

  it("says when nothing matches the search, and when a view is empty", async () => {
    const user = userEvent.setup();

    await projectIssues("/issues?project=PLAT");
    await screen.findByText("Live updates for the web app");
    await user.type(
      screen.getByRole("searchbox", { name: "Search issues" }),
      "zzzz-no-match{Enter}",
    );

    await expect(
      screen.findByRole("heading", { level: 3, name: "No issues match" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.getByText("Try other words or clear the filters."),
    ).toBeInTheDocument();
  });

  it("says a project has no issues yet", async () => {
    server.use(
      http.get("*/api/v1/issues", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await projectIssues("/issues?project=PLAT&view=active");

    await expect(
      screen.findByRole("heading", { level: 3, name: "Nothing here" }),
    ).resolves.toBeInTheDocument();
    expect(screen.getByText("No active issues.")).toBeInTheDocument();
  });

  it("says when there are no projects yet", async () => {
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await projectIssues("/issues");

    await expect(
      screen.findByRole("heading", { level: 2, name: "No projects yet" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.getByText(
        "Projects appear here when an administrator adds one to your initiative.",
      ),
    ).toBeInTheDocument();
  });

  it("shows the skeleton while the rows load", async () => {
    server.use(
      http.get("*/api/v1/issues", async () => {
        await delay("infinite");

        return HttpResponse.json({});
      }),
    );
    await projectIssues("/issues?project=PLAT");
    // The directory has loaded: the skeleton now stands for the rows.
    await screen.findByRole("combobox", { name: "Project" });

    expect(screen.getByText("Loading issues")).toBeInTheDocument();
  });

  it("shows the problem with its reference when the rows can't load, and tries again", async () => {
    const user = userEvent.setup();
    const outage = { on: true };

    briefOutage(outage);
    const { container } = await projectIssues("/issues?project=PLAT");

    await expect(
      screen.findByRole("heading", { name: "This project did not load" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.getByText(
        "Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("ref-example-1")).toBeInTheDocument();
    await expect(axe(container)).resolves.toHaveNoViolations();

    outage.on = false;
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByText("Live updates for the web app"),
    ).resolves.toBeInTheDocument();
  });
});
