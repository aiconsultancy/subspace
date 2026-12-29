import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { milestoneKeys } from "@/integrations/milestones/keys.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function failWith(status: number) {
  return () => HttpResponse.json({ detail: "Failed." }, { status });
}

/** Fails the first `times` requests, then lets the mock answer. */
function failingTimes(times: number, status: number) {
  let left = times;

  return () => {
    left -= 1;

    return left >= 0 ? failWith(status)() : undefined;
  };
}

describe("a project's overview", () => {
  it("stops showing a cached project once access to it is gone", async () => {
    const { services } = await renderApp("/projects/plat");

    await screen.findByRole("heading", { level: 2, name: "Platform API" });
    server.use(http.get("*/api/v1/projects/:project", failWith(403)));
    await services.queryClient.invalidateQueries();

    await expect(
      screen.findByRole("heading", { name: "Not allowed" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("heading", { level: 2, name: "Platform API" }),
    ).toBeNull();
  });

  it("shows the project, its status and the tab title", async () => {
    const { container } = await renderApp("/projects/plat");

    await expect(
      screen.findByRole("heading", { level: 2, name: "Platform API" }),
    ).resolves.toBeVisible();
    expect(
      within(screen.getByRole("list", { name: "Status" })).getByText("Started"),
    ).toHaveAttribute("aria-current", "step");
    await waitFor(() => {
      expect(document.title).toBe("Platform API · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows the project's description with its references", async () => {
    await renderApp("/projects/PLAT");

    const description = await screen.findByRole("region", {
      name: "Description",
    });

    expect(description).toHaveTextContent(/^The public API for issues/u);
    await expect(
      within(description).findByRole("link", { name: /PLAT-12/u }),
    ).resolves.toHaveAttribute("href", "/issues/PLAT-12");
  });

  it("opens an archived project with what it has", async () => {
    const { container } = await renderApp("/projects/LEG");

    await expect(
      screen.findByRole("heading", { level: 2, name: "Legacy importer" }),
    ).resolves.toBeVisible();
    expect(screen.getByRole("region", { name: "Description" })).toBeVisible();
    await expect(
      screen.findByText("No milestones yet."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("region", { name: "Trackers" })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows an archived project's properties", async () => {
    await renderApp("/projects/LEG");

    const aside = await screen.findByRole("complementary", {
      name: "Project properties",
    });

    expect(within(aside).getByText("No priority")).toBeVisible();
    expect(within(aside).getByText("No update")).toBeVisible();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("lists the milestones in date order, then those without a date", async () => {
    await renderApp("/projects/PLAT");

    const timeline = await screen.findByRole("region", { name: /^Timeline/u });

    await waitFor(() => {
      expect(
        within(timeline)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toHaveLength(6);
    });
    expect(within(timeline).getAllByRole("listitem")[2]).toHaveTextContent(
      /^M2Sessions end to end\s*Next\s*10 Dec 2026$/u,
    );
    expect(within(timeline).getAllByRole("listitem")[5]).toHaveTextContent(
      "HardeningNo date",
    );
  });

  it("shows the project's trackers with their progress", async () => {
    await renderApp("/projects/PLAT");

    const trackers = await screen.findByRole("region", { name: "Trackers" });

    expect(
      within(trackers)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toStrictEqual([
      "/issues/PLAT-20?project=PLAT",
      "/issues/PLAT-1?project=PLAT",
      "/issues/PLAT-7?project=PLAT",
    ]);
    expect(
      within(trackers).getAllByRole("progressbar", { name: "Sub-issues done" }),
    ).toHaveLength(3);
    await userEvent.setup().click(
      within(trackers).getByRole("link", {
        name: /Live updates for the web app/u,
      }),
    );

    const breadcrumb = await screen.findByRole("navigation", {
      name: "Breadcrumb",
    });

    expect(
      within(breadcrumb).getByRole("link", { name: "Issues" }),
    ).toHaveAttribute("href", "/projects/PLAT/issues");
  });

  it("shows the properties, issue progress and latest update", async () => {
    await renderApp("/projects/PLAT");

    const aside = await screen.findByRole("complementary", {
      name: "Project properties",
    });

    await expect(
      within(aside).findByText("3 of 21 done"),
    ).resolves.toBeVisible();
    await expect(
      within(aside).findByText(/Sessions now survive a restart/u),
    ).resolves.toBeVisible();
    expect(within(aside).getByText("Platform launch")).toBeVisible();
  });

  it("tells a viewer what they can do", async () => {
    await renderApp("/projects/PLAT", { persona: "viewer" });

    await expect(
      screen.findByText("You can view Platform API."),
    ).resolves.toBeVisible();
  });

  it("says when a project is not found", async () => {
    await renderApp("/projects/MOB", { persona: "viewer" });

    await expect(
      screen.findByRole("heading", { name: "Project not found" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "MOB" }),
    ).toBeVisible();
  });

  it("says which sections did not load", async () => {
    server.use(
      http.get("*/api/v1/projects/:project/milestones", failWith(500)),
      http.get("*/api/v1/projects/:project/updates", failWith(500)),
      http.get("*/api/v1/issues", failWith(500)),
    );
    await renderApp("/projects/PLAT");

    await expect(
      screen.findByText("The milestones did not load."),
    ).resolves.toBeVisible();
    await expect(
      screen.findByText("The latest update did not load."),
    ).resolves.toBeVisible();
    await expect(
      screen.findByText("The trackers did not load."),
    ).resolves.toBeVisible();
  });

  it("leaves the repositories to the project's settings", async () => {
    await renderApp("/projects/PLAT", { persona: "admin" });

    await screen.findByRole("region", { name: "Trackers" });
    expect(
      screen.queryByRole("region", { name: "GitHub repositories" }),
    ).toBeNull();
  });

  it("retries one section at a time", async () => {
    const user = userEvent.setup();

    server.use(
      http.get("*/api/v1/projects/:project/milestones", failingTimes(3, 500)),
      http.get("*/api/v1/issues", failingTimes(3, 500)),
    );
    await renderApp("/projects/PLAT", { persona: "admin" });

    await screen.findByText("The trackers did not load.");
    await user.click(
      await screen.findByRole("button", { name: "Retry milestones" }),
    );
    const timeline = screen.getByRole("region", { name: /^Timeline/u });
    await within(timeline).findByText("Hardening");
    expect(screen.getByText("The trackers did not load.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Retry trackers" }));
    const trackers = await screen.findByRole("region", { name: "Trackers" });
    await waitFor(() => {
      expect(within(trackers).getAllByRole("link")).toHaveLength(3);
    });
    expect(within(timeline).getByText("Hardening")).toBeVisible();
  });

  it.each([
    {
      subject: "milestones",
      heading: /^Timeline/u,
      loading: "Loading the timeline",
      path: "*/api/v1/projects/:project/milestones",
    },
    {
      subject: "trackers",
      heading: /^Trackers$/u,
      loading: "Loading trackers",
      path: "*/api/v1/issues",
    },
  ])(
    "keeps focus on the $subject heading throughout a keyboard retry",
    async ({ subject, heading, loading, path }) => {
      const user = userEvent.setup();
      const held = Promise.withResolvers<void>();

      onTestFinished(() => {
        held.resolve();
      });
      server.use(http.get(path, failWith(500)));
      await renderApp("/projects/PLAT");

      const retry = await screen.findByRole("button", {
        name: `Retry ${subject}`,
      });

      const panel = screen.getByRole("region", { name: heading });
      const title = within(panel).getByRole("heading", { name: heading });

      server.resetHandlers();
      server.use(http.get(path, () => held.promise));
      retry.focus();
      await user.keyboard("{Enter}");
      await within(panel).findByText(loading);
      expect(title).toHaveFocus();
      held.resolve();
      await within(panel).findByRole("list");
      expect(title).toHaveFocus();
    },
  );

  it("keeps the previous milestones visible during a failed refresh and retries in place", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/projects/PLAT");
    const timeline = await screen.findByRole("region", { name: /^Timeline/u });

    await within(timeline).findByText("Hardening");
    server.use(
      http.get("*/api/v1/projects/:project/milestones", failingTimes(3, 500)),
    );
    await act(async () => {
      await services.queryClient.invalidateQueries({
        queryKey: milestoneKeys.list("PLAT"),
      });
    });

    const retry = await within(timeline).findByRole("button", {
      name: "Retry milestones",
    });

    expect(within(timeline).getByText("Hardening")).toBeVisible();
    await user.click(retry);
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(within(timeline).getByText("Hardening")).toBeVisible();
  });

  it("says when the documents did not load, and tries again", async () => {
    const user = userEvent.setup();
    server.use(
      http.get(
        "*/api/v1/document-references/project/:project",
        failingTimes(3, 500),
      ),
    );
    await renderApp("/projects/PLAT");

    const panel = await screen.findByRole("region", { name: "Documents" });

    expect(panel).toHaveTextContent("The documents did not load.");
    await user.click(within(panel).getByRole("button", { name: "Try again" }));

    await expect(
      within(panel).findByRole("list", { name: "Documents" }),
    ).resolves.toBeVisible();
  });

  it("keeps the project on screen when a refresh fails, and says so", async () => {
    const { services } = await renderApp("/projects/PLAT");

    await screen.findByRole("heading", { level: 1 });
    server.use(http.get("*/api/v1/projects/:project", failingTimes(3, 503)));
    await services.queryClient.refetchQueries({ type: "active" });

    await expect(
      screen.findByText(
        "Showing what was last read: the latest could not be read. It will try again.",
      ),
    ).resolves.toBeVisible();
  });

  it("says when the project did not load, and tries again", async () => {
    const user = userEvent.setup();
    server.use(http.get("*/api/v1/projects/:project", failingTimes(3, 503)));
    await renderApp("/projects/PLAT");

    await expect(
      screen.findByText(
        "Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).resolves.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("heading", { level: 2, name: "Platform API" }),
    ).resolves.toBeVisible();
  });

  it("shows a skeleton while the project loads", async () => {
    server.use(
      http.get("*/api/v1/projects/:project", async () => {
        await delay("infinite");

        return HttpResponse.json({});
      }),
    );
    await renderApp("/projects/PLAT");

    await expect(
      screen.findByText("Loading the project"),
    ).resolves.toBeInTheDocument();
  });
});
