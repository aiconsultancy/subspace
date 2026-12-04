import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { groupNames, loaded, rowKeys } from "@/pages/issues/test-helpers.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

async function projectIssues(path: string, persona: Persona = "admin") {
  const rendered = await renderApp(path, { persona });

  await screen.findByRole("heading", { level: 1, name: "Issues" });

  return rendered;
}

describe("project issues", () => {
  it("lists every issue in the project by its workflow states", async () => {
    await projectIssues("/issues?project=PLAT");
    await loaded("Live updates for the web app");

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

    await loaded("Live updates for the web app");

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("narrows to a view through the URL", async () => {
    const user = userEvent.setup();
    const { router } = await projectIssues("/issues?project=PLAT");

    await loaded("Live updates for the web app");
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

    await loaded("Live updates for the web app");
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

    await expect(loaded("Offline mode")).resolves.toBeInTheDocument();
  });

  it("filters by assignee", async () => {
    const user = userEvent.setup();

    await projectIssues("/issues?project=PLAT");
    await loaded("Live updates for the web app");
    await user.click(screen.getByRole("button", { name: /^Filters/u }));
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Assignee" }),
      "Unassigned",
    );

    await waitFor(() => {
      expect(rowKeys()).not.toContain("PLAT-4");
    });
    expect(rowKeys()).toContain("PLAT-14");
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
});
