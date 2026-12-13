import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

/** Fails the issue counts of the Mobile app project only. */
function failMobileCounts({ request }: { request: Request }) {
  if (new URL(request.url).searchParams.get("project") !== "MOB")
    return undefined;

  return HttpResponse.json({ detail: "Failed." }, { status: 500 });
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

  it("shows a dash for a row whose counts did not load", async () => {
    server.use(http.get("*/api/v1/issues/groups", failMobileCounts));
    await renderApp("/projects");

    await expect(
      screen.findByRole("progressbar", { name: "Platform API issues done" }),
    ).resolves.toBeVisible();

    const row = screen.getByRole("link", { name: "Mobile app" }).closest("tr");

    await waitFor(() => {
      expect(row?.lastElementChild).toHaveTextContent("—");
    });
    expect(
      screen.queryByRole("progressbar", { name: "Mobile app issues done" }),
    ).toBeNull();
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
