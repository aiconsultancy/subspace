import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

/** Fails the issue counts of Mobile app, and empties those of Customer portal. */
function withoutSomeCounts({ request }: { request: Request }) {
  switch (new URL(request.url).searchParams.get("project")) {
    case "MOB": {
      return problem(500, "Failed.");
    }

    case "WEB": {
      return HttpResponse.json({ groups: [] });
    }

    default: {
      return undefined;
    }
  }
}

/** A project's row in the projects table. */
async function projectRow(name: RegExp) {
  return within(await screen.findByRole("row", { name }));
}

describe("the projects list", () => {
  it("lists every live project for an administrator", async () => {
    await renderApp("/projects");

    await expect(
      screen.findByRole("link", { name: "Platform API" }),
    ).resolves.toBeVisible();

    expect(
      screen.getByRole("heading", { level: 1, name: "Projects" }),
    ).toBeVisible();
    expect(
      screen.getByText("Projects in the initiatives you belong to."),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Legacy importer" })).toBeNull();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("shows each project's columns and progress", async () => {
    const { container } = await renderApp("/projects");

    await expect(
      screen.findByRole("progressbar", { name: "Platform API issues done" }),
    ).resolves.toHaveAttribute("aria-valuetext", "3 of 21 done");

    const table = screen.getByRole("region", { name: "Projects" });

    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((cell) => cell.textContent),
    ).toStrictEqual([
      "Project",
      "Initiative",
      "Status",
      "Health",
      "Priority",
      "Lead",
      "Start",
      "Target",
      "Issues",
    ]);

    expect(
      within(table).getByRole("row", { name: /^Platform API PLAT/u }),
    ).toHaveTextContent(/Platform launch\s*Started\s*On track/u);
    await waitFor(() => {
      expect(document.title).toBe("Projects · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("tells a viewer whose projects they see", async () => {
    await renderApp("/projects", { persona: "viewer" });

    await expect(screen.findByRole("note")).resolves.toHaveTextContent(
      "You see the projects of Platform launch, the initiative you are assigned to.",
    );
    expect(screen.getByRole("link", { name: "Platform API" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Mobile app" })).toBeNull();
  });

  it("speaks of the organisation in organisation mode", async () => {
    await renderApp("/projects", {
      persona: "contributor",
      api: "organisation",
    });

    await expect(
      screen.findByText("Projects across the organisation."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("tells a project with no issues from one whose counts did not load", async () => {
    server.use(http.get("*/api/v1/issues/groups", withoutSomeCounts));
    await renderApp("/projects");

    const failed = await projectRow(/^Mobile app/u);
    const empty = await projectRow(/^Customer portal/u);

    await expect(
      failed.findByRole("cell", { name: "Issues unavailable" }),
    ).resolves.toBeVisible();
    await expect(
      empty.findByRole("cell", { name: "No issues" }),
    ).resolves.toBeVisible();
    expect(failed.queryByRole("progressbar")).toBeNull();
  });

  it("says when a project's initiative cannot be named", async () => {
    server.use(
      http.get("*/api/v1/initiatives", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await renderApp("/projects");

    const row = await projectRow(/^Mobile app/u);

    expect(
      row.getByRole("cell", { name: "Initiative unavailable" }),
    ).toBeVisible();
  });

  it("says when the projects did not load, and tries again", async () => {
    const user = userEvent.setup();

    server.use(
      ...Array.from({ length: 3 }, () =>
        http.get("*/api/v1/projects", () => problem(503, "Try again."), {
          once: true,
        }),
      ),
    );

    await renderApp("/projects");

    await expect(
      screen.findByRole("heading", { name: "This initiative did not load" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByText(
        "Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: "Platform API" }),
    ).resolves.toBeVisible();
  });

  it("shows a skeleton while the projects load", async () => {
    server.use(
      http.get("*/api/v1/projects", async () => {
        await delay("infinite");

        return HttpResponse.json({});
      }),
    );
    await renderApp("/projects");

    await expect(
      screen.findByText("Loading projects"),
    ).resolves.toBeInTheDocument();
  });
});
