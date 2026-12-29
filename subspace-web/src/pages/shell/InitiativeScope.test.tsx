import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { readableInitiatives } from "@/mocks/handlers/admin.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const scopeKey = `subspace.initiative.${people.ada.id}`;

function pagedProjects() {
  server.use(
    http.get("*/api/v1/projects", ({ request }) => {
      const next = new URL(request.url).searchParams.has("cursor");

      const items = projects
        .filter(({ key }) => (key === "WEB") === next)
        .map((project) =>
          project.key === "WEB"
            ? { ...project, initiativeId: initiativeIds.payments }
            : project,
        );

      return HttpResponse.json({ items, nextCursor: next ? null : "more" });
    }),
  );
}

function archiveResearch() {
  server.use(
    http.get("*/api/v1/initiatives", () =>
      HttpResponse.json({
        items: readableInitiatives().map((item) =>
          item.id === initiativeIds.research
            ? { ...item, archived: true }
            : item,
        ),
        nextCursor: null,
      }),
    ),
  );
}

function recordIssueReads() {
  const requests: string[] = [];

  const record = ({ request }: { readonly request: Request }) => {
    requests.push(request.url);

    return HttpResponse.json({ items: [], nextCursor: null, totalCount: 0 });
  };

  server.use(
    http.get("*/api/v1/issues", record),
    http.get("*/api/v1/issues/groups", record),
  );

  return requests;
}

describe("the initiative work filter", () => {
  it.each(["/admin/people", "/decisions/D-00042-PLAT"])(
    "keeps the project context of %s when switching initiative",
    async (path) => {
      const { router } = await renderApp(`${path}?project=PLAT`);
      const user = userEvent.setup();

      const mobile = await screen.findByRole("button", {
        name: "Mobile client",
      });

      expect(router.state.location.search).toMatchObject({ project: "PLAT" });
      await user.click(mobile);
      await waitFor(() =>
        expect(mobile).toHaveAttribute("aria-pressed", "true"),
      );
      expect(router.state.location.pathname).toBe(path);
      expect(router.state.location.search).toMatchObject({ project: "PLAT" });
    },
  );

  it("includes descendant projects on a later page and scopes the issue picker", async () => {
    pagedProjects();
    const user = userEvent.setup();
    const { container } = await renderApp("/projects");
    await user.click(
      await screen.findByRole("button", { name: "Platform launch" }),
    );
    await screen.findByRole("link", { name: "Customer portal" });
    expect(screen.queryByRole("link", { name: "Mobile app" })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(screen.getByRole("link", { name: "Issues" }));
    const picker = await screen.findByRole("combobox", { name: "Project" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((item) => item.textContent),
    ).toStrictEqual([
      "All projects",
      "PLAT · Platform API",
      "WEB · Customer portal",
    ]);
    await user.click(screen.getByRole("button", { name: "Payments" }));
    await screen.findByRole("option", { name: "WEB · Customer portal" });
    expect(
      screen.queryByRole("option", { name: "PLAT · Platform API" }),
    ).toBeNull();
  });

  it.each(["missing", initiativeIds.research])(
    "returns to All for an unavailable saved initiative (%s)",
    async (saved) => {
      localStorage.setItem(scopeKey, saved);
      archiveResearch();
      await renderApp("/projects");
      await screen.findByRole("link", { name: "Platform API" });
      await expect(
        screen.findByRole("button", { name: "All initiatives" }),
      ).resolves.toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByRole("button", { name: "Research" })).toBeNull();
      await waitFor(() => {
        expect(localStorage.getItem(scopeKey)).toBe("all");
      });
    },
  );

  it("opens the selected initiative overview when it has no projects", async () => {
    const user = userEvent.setup();
    await renderApp("/projects");
    await user.click(await screen.findByRole("button", { name: "Research" }));
    await screen.findByRole("heading", { name: "No projects yet" });
    const overview = screen.getByRole("link", { name: "Open overview" });
    expect(overview).toHaveAttribute(
      "href",
      `/initiatives/${initiativeIds.research}`,
    );
    await user.click(overview);
    await screen.findByRole("heading", { name: "Research", level: 1 });
    expect(screen.getByRole("button", { name: "Research" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it.each([
    ["/issues", "Issues"],
    ["/issues/mine", "My issues"],
    ["/trackers", "Trackers"],
  ] as const)(
    "clears a saved project when returning to All initiatives at %s",
    async (path, label) => {
      localStorage.setItem(scopeKey, initiativeIds.mobile);
      const user = userEvent.setup();
      const { router } = await renderApp(path);
      const picker = await screen.findByRole("combobox", { name: "Project" });
      await user.selectOptions(picker, "MOB");
      await waitFor(() =>
        expect(router.state.location.search).toMatchObject({ project: "MOB" }),
      );
      await user.click(
        await screen.findByRole("button", { name: "All initiatives" }),
      );
      await screen.findByRole("option", { name: "PLAT · Platform API" });
      await waitFor(() =>
        expect(screen.getByRole("combobox", { name: "Project" })).toHaveValue(
          "all",
        ),
      );
      await user.click(screen.getByRole("link", { name: "Projects" }));
      await screen.findByRole("heading", { name: "Projects", level: 1 });
      await user.click(screen.getByRole("link", { name: label }));
      await expect(
        screen.findByRole("combobox", { name: "Project" }),
      ).resolves.toHaveValue("all");
    },
  );

  it.each(["/issues", "/issues/mine", "/trackers"])(
    "keeps All projects empty within a projectless scope at %s",
    async (path) => {
      localStorage.setItem(scopeKey, initiativeIds.research);
      const requests = recordIssueReads();

      await renderApp(`${path}?project=all`);
      await screen.findByRole("heading", { name: "No projects yet" });
      expect(requests).toStrictEqual([]);
    },
  );

  it.each([
    "/issues",
    "/issues/mine",
    "/trackers",
    "/documents",
    "/project-evidence",
    "/decisions",
  ])(
    "opens a linked project at %s without changing the saved scope",
    async (path) => {
      localStorage.setItem(scopeKey, initiativeIds.mobile);
      const user = userEvent.setup();
      const { router } = await renderApp(`${path}?project=PLAT`);
      await screen.findByRole("button", { name: "Switch to Platform launch" });
      const picker = await screen.findByRole("combobox", { name: "Project" });
      expect(picker).toHaveValue("PLAT");
      expect(router.state.location.search).toMatchObject({ project: "PLAT" });
      expect(localStorage.getItem(scopeKey)).toBe(initiativeIds.mobile);
      await user.click(screen.getByRole("button", { name: "Platform launch" }));
      await user.click(screen.getByRole("button", { name: "Mobile client" }));
      await waitFor(() => {
        expect(
          screen.queryByRole("option", { name: /Platform API/u }),
        ).toBeNull();
        expect(router.state.location.search).not.toMatchObject({
          project: "PLAT",
        });
      });
    },
  );
});
