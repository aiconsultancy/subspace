import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { relateToWholeProject } from "@/test/issues.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Persona } from "@/mocks/state.ts";

const title = "Stream issue changes to the web app over server-sent events";

async function issuePage(key = "PLAT-31", persona: Persona = "admin") {
  const rendered = await renderApp(`/issues/${key}`, { persona });

  await screen.findByRole("heading", { level: 1, name: key });

  return rendered;
}

describe("the issue page", () => {
  it("shows the issue with its trail, state, parts and properties", async () => {
    await issuePage();
    await screen.findByText(title);

    const trail = screen.getByRole("navigation", { name: "Breadcrumb" });

    expect(
      within(trail)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toStrictEqual(
      expect.arrayContaining(["Issues", "PLAT · Platform API", "PLAT-1"]),
    );
    expect(
      within(screen.getByRole("list", { name: "State" })).getByText(
        "In progress",
      ),
    ).toHaveAttribute("aria-current", "step");
    expect(
      screen.getByRole("heading", { level: 3, name: /^To-dos/u }),
    ).toHaveTextContent("To-dos 2 of 4 done");
    expect(
      within(
        screen.getByRole("complementary", { name: "Properties" }),
      ).getByRole("link", { name: "PLAT-1" }),
    ).toHaveAttribute("title", "Live updates for the web app");
  });

  it("passes an accessibility check", async () => {
    const { container } = await issuePage();

    await screen.findByText(title);
    await screen.findByText("Comments");

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows a tracker's progress, hint and sub-issues, without a pencil on State", async () => {
    await issuePage("PLAT-1");
    await screen.findByText("Live updates for the web app");

    expect(
      screen.getByText("A tracker’s state follows its sub-issues."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 3, name: /^Sub-issues/u }),
    ).toHaveTextContent(/1 of 6 done/u);
    expect(
      screen.queryByRole("button", { name: "Edit state" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Edit priority" }),
    ).toBeInTheDocument();
  });

  it("says when the issue isn't available, without a retry", async () => {
    await issuePage("PLAT-999");

    await expect(
      screen.findByRole("heading", { name: "Issue not found" }),
    ).resolves.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
  });

  it("shows the skeleton while the issue loads", async () => {
    await renderApp("/issues/PLAT-31");

    await expect(
      screen.findByText("Loading the issue"),
    ).resolves.toBeInTheDocument();
  });

  it("lets viewers read and follow, but not change anything", async () => {
    await issuePage("PLAT-31", "viewer");
    await screen.findByText(title);

    expect(screen.getByText("You can view Platform API.")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Edit" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /^Edit /u }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", {
        name: "Send a keepalive every 15 seconds",
      }),
    ).toBeDisabled();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Follow" })).toBeEnabled();
    });
  });

  it("shows the relations and Follow from the issue, without reading them again", async () => {
    const relations = countRequests(
      server.events,
      "/api/v1/issues/PLAT-31/relations",
    );

    const subscribers = countRequests(
      server.events,
      "/api/v1/issues/PLAT-31/subscribers",
    );

    await issuePage();
    await screen.findByText(title);

    const panel = screen.getByRole("region", { name: "Relations" });

    expect(
      within(panel)
        .getAllByRole("heading", { level: 4 })
        .map((heading) => heading.textContent),
    ).toStrictEqual(["Blocked by", "Blocks", "Related to"]);
    expect(within(panel).getAllByRole("link")).toHaveLength(3);
    expect(
      screen.getByRole("button", { name: "Stop following" }),
    ).toBeEnabled();
    expect(relations()).toBe(0);
    expect(subscribers()).toBe(0);
  });

  it("reads the relations after the issue's first page from its cursor", async () => {
    relateToWholeProject("PLAT-31");

    const relations = countRequests(
      server.events,
      "/api/v1/issues/PLAT-31/relations",
    );

    await issuePage();
    await screen.findByText(title);

    const panel = screen.getByRole("region", { name: "Relations" });

    await expect(
      within(panel).findByRole("link", { name: /PLAT-9/u }),
    ).resolves.toBeVisible();
    expect(within(panel).getAllByRole("link")).toHaveLength(23);
    expect(relations()).toBe(1);
    expect(
      within(panel).queryByRole("button", { name: "Load more relations" }),
    ).not.toBeInTheDocument();
  });

  it("follows and stops following", async () => {
    const user = userEvent.setup();

    await issuePage();
    await screen.findByText(title);

    await user.click(
      await screen.findByRole("button", { name: "Stop following" }),
    );

    await expect(
      screen.findByText("Follow to see it under My issues."),
    ).resolves.toBeInTheDocument();
  });

  it("says why following failed", async () => {
    const user = userEvent.setup();

    await issuePage();
    await screen.findByText(title);
    failNext({ status: 403, path: "/subscription", method: "PUT" });
    await user.click(
      await screen.findByRole("button", { name: "Stop following" }),
    );

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "You do not have permission to do that.",
    );
  });

  it("clears that notice once a change is saved", async () => {
    const user = userEvent.setup();

    await issuePage();
    await screen.findByText(title);
    failNext({ status: 403, path: "/subscription", method: "PUT" });
    await user.click(
      await screen.findByRole("button", { name: "Stop following" }),
    );
    await screen.findByText("You do not have permission to do that.");

    const panel = screen.getByRole("complementary", { name: "Properties" });

    await user.click(
      within(panel).getByRole("button", { name: "Edit priority" }),
    );
    await user.selectOptions(
      within(panel).getByRole("combobox", { name: "Priority" }),
      "Low",
    );

    await waitFor(() => {
      expect(
        screen.queryByText("You do not have permission to do that."),
      ).not.toBeInTheDocument();
    });
  });

  it("shows an archived issue as read only", async () => {
    await issuePage("PLAT-41");
    await screen.findByText("Prototype a long-polling fallback");

    expect(screen.getByRole("note")).toHaveTextContent(
      "This issue is archived. It can be read but not changed.",
    );
    expect(
      screen.queryByRole("button", { name: /^Edit/u }),
    ).not.toBeInTheDocument();
    expect(
      within(
        screen.getByRole("complementary", { name: "Properties" }),
      ).getByText("Archived"),
    ).toBeInTheDocument();
    await expect(
      screen.findByText("Viewers can read comments but not add them."),
    ).resolves.toBeInTheDocument();
  });

  it("offers Try again when the issue did not load", async () => {
    const user = userEvent.setup();

    failNext({ status: 503, path: "/issues/PLAT-31", method: "GET" });
    failNext({ status: 503, path: "/issues/PLAT-31", method: "GET" });
    failNext({ status: 503, path: "/issues/PLAT-31", method: "GET" });
    await issuePage();

    const retry = await screen.findByRole(
      "button",
      { name: "Try again" },
      { timeout: 10_000 },
    );

    expect(screen.getByText("This issue did not load")).toBeInTheDocument();
    await user.click(retry);
    await expect(screen.findByText(title)).resolves.toBeInTheDocument();
  });

  it("ticks a to-do, and reverts it with a note on a conflict", async () => {
    const user = userEvent.setup();

    await issuePage();
    await screen.findByText(title);

    const box = screen.getByRole("checkbox", { name: "Write the runbook" });

    await user.click(box);
    await waitFor(() => {
      expect(box).toBeChecked();
    });

    failNext({ status: 409, path: "/todos", method: "PATCH" });
    await user.click(box);

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this to-do. Try again when the list refreshes.",
    );
    expect(box).toBeChecked();
  });
});
