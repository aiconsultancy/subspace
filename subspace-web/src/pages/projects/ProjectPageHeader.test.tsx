import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Project } from "@/integrations/projects/types.ts";

const pages = [
  ["Overview", "/projects/PLAT", "Platform API"],
  ["Issues", "/projects/PLAT/issues", "Issues"],
  ["Decisions", "/projects/PLAT/decisions", "Decisions"],
  ["Documents", "/projects/PLAT/documents", "Documents"],
  ["Evidence", "/projects/PLAT/evidence", "Project evidence"],
  ["Settings", "/projects/PLAT/settings", "Project settings"],
] as const;

const hub = () =>
  screen.queryByRole("navigation", { name: "Platform API pages" });

const fail = (status: number) => () =>
  HttpResponse.json({ detail: "Failed." }, { status });

async function links(name = "Platform API pages") {
  const nav = await screen.findByRole("navigation", { name });

  return within(nav)
    .getAllByRole("link")
    .map((link) => [link.textContent, link.getAttribute("href")]);
}

describe("a project's tabs", () => {
  it("lead through the project's pages and mark the one that is open", async () => {
    const user = userEvent.setup();
    const { container, router } = await renderApp("/projects/plat");

    for (const [label, href, title] of pages) {
      const nav = within(
        await screen.findByRole("navigation", { name: "Platform API pages" }),
      );

      await user.click(nav.getByRole("link", { name: label }));
      await screen.findByRole("heading", { level: 1, name: title });
      expect(router.state.location.href).toBe(href);
      expect(
        within(screen.getByRole("list", { name: "Work" })).getByRole("link", {
          current: "page",
        }),
      ).toHaveTextContent("Projects");
      expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
      await expect(links()).resolves.toStrictEqual(
        pages.map(([tab, to]) => [tab, to]),
      );
      expect(
        within(screen.getByRole("navigation", { name: "Platform API pages" }))
          .getAllByRole("link", { current: "page" })
          .map((link) => link.textContent),
      ).toStrictEqual([label]);
    }

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("reserves the tab row until an archived project loads", async () => {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    server.use(
      http.get("*/api/v1/projects", async () => {
        await promise;
      }),
    );

    try {
      await renderApp("/projects/LEG/decisions");
      const nav = await screen.findByRole("navigation", { name: "LEG pages" });

      expect(within(nav).getAllByRole("listitem")).toHaveLength(pages.length);
      expect(within(nav).queryByRole("link")).toBeNull();
    } finally {
      resolve(undefined);
    }

    await expect(links("Legacy importer pages")).resolves.toStrictEqual([
      ["Overview", "/projects/LEG"],
      ["Decisions", "/projects/LEG/decisions"],
      ["Settings", "/projects/LEG/settings"],
    ]);
  });

  it("hides tabs for a project missing from the directory", async () => {
    await renderApp("/projects/GONE/issues");

    await screen.findByRole("heading", { name: "Project not found" });
    expect(screen.queryByRole("navigation", { name: "GONE pages" })).toBeNull();
  });

  it("keeps the available tabs on a deep link to an archived project", async () => {
    await renderApp("/projects/LEG/issues");

    await expect(links("Legacy importer pages")).resolves.toStrictEqual([
      ["Overview", "/projects/LEG"],
      ["Decisions", "/projects/LEG/decisions"],
      ["Settings", "/projects/LEG/settings"],
    ]);
  });

  it.each([
    ["/projects/PLAT/issues", "Search issues"],
    ["/projects/PLAT/decisions", "Search decisions"],
    ["/projects/PLAT/documents", "Search documents"],
    ["/projects/PLAT/evidence", "Search evidence"],
  ])(
    "ignores conflicting project filters on %s and removes them when searching",
    async (path, name) => {
      const { router } = await renderApp(path + "?project=MOB");
      const box = await screen.findByRole("searchbox", { name });
      await userEvent.type(box, "live{Enter}");
      await waitFor(() => {
        expect(router.state.location.search.q).toBe("live");
      });
      expect(router.state.location.pathname).toBe(path);
      expect(router.state.location.search.project).toBeUndefined();
      expect(hub()).toBeVisible();
    },
  );

  it.each(["issues", "decisions", "documents", "evidence"])(
    "rejects a blank project key on the %s tab",
    async (tab) => {
      await renderApp(`/projects/%20/${tab}?project=MOB`);

      await expect(
        screen.findByRole("heading", { name: "Page not found" }),
      ).resolves.toBeVisible();
    },
  );

  it("keeps the Issues link from Evidence inside the project", async () => {
    const { router } = await renderApp("/projects/PLAT/evidence");
    await userEvent.click(
      await screen.findByRole("link", {
        name: "1 completed issue has no evidence",
      }),
    );
    await screen.findByRole("button", { name: "Remove No evidence filter" });
    expect(router.state.location.pathname).toBe("/projects/PLAT/issues");
    expect(router.state.location.search).toMatchObject({
      view: "done",
      type: "issue",
      hasEvidence: false,
    });
    expect(hub()).toBeVisible();
  });

  it("offer a viewer the same pages, settings included", async () => {
    await renderApp("/projects/PLAT", { persona: "viewer" });

    await expect(links()).resolves.toStrictEqual(
      pages.map(([label, href]) => [label, href]),
    );
  });

  it("leave out the pages an archived project cannot open", async () => {
    await renderApp("/projects/LEG");

    await expect(links("Legacy importer pages")).resolves.toStrictEqual([
      ["Overview", "/projects/LEG"],
      ["Decisions", "/projects/LEG/decisions"],
      ["Settings", "/projects/LEG/settings"],
    ]);
  });

  it("drop those pages when the project is archived elsewhere", async () => {
    const { live } = await renderLive("/projects/PLAT");

    await expect(links()).resolves.toHaveLength(pages.length);
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const { version } = (await call<Project>("/projects/PLAT")).body;

    await send("POST", "/projects/PLAT/archive", { version });
    act(() => {
      live.change("PLAT", "fixture", "PLAT-1");
    });
    await waitFor(async () => {
      await expect(links()).resolves.toStrictEqual([
        ["Overview", "/projects/PLAT"],
        ["Decisions", "/projects/PLAT/decisions"],
        ["Settings", "/projects/PLAT/settings"],
      ]);
    });
  });

  it.each(["/projects/PLAT", "/projects/PLAT/settings"])(
    "show on %s although the list of projects did not load",
    async (path) => {
      server.use(http.get("*/api/v1/projects", fail(503)));
      await renderApp(path);

      await expect(links()).resolves.toHaveLength(pages.length);
    },
  );

  it.each(["/projects/PLAT", "/projects/PLAT/settings"])(
    "keep the project name on %s when loading failed, but hide it when gone",
    async (path) => {
      server.use(http.get("*/api/v1/projects/PLAT", fail(503)));

      const { services } = await renderApp(path);
      const retry = await screen.findByRole("button", { name: "Try again" });

      await expect(links()).resolves.toHaveLength(pages.length);
      await waitFor(() => {
        expect(services.queryClient.isFetching()).toBe(0);
      });
      server.use(http.get("*/api/v1/projects/PLAT", fail(404)));
      await userEvent.click(retry);
      await waitFor(() => {
        expect(hub()).toBeNull();
        expect(
          screen.queryByRole("navigation", { name: "PLAT pages" }),
        ).toBeNull();
      });
    },
  );

  it.each([
    ["/issues", "Issues"],
    ["/decisions", "Decisions"],
    ["/documents", "Documents"],
    ["/project-evidence", "Project evidence"],
  ])("keep %s standalone when a project is chosen", async (path, title) => {
    const { router } = await renderApp(`${path}?project=PLAT`);
    const picker = await screen.findByRole("combobox", { name: "Project" });

    expect(picker).toHaveValue("PLAT");
    await userEvent.type(
      await screen.findByRole("searchbox", {
        name: /^Search (issues|decisions|documents|evidence)$/u,
      }),
      "live{Enter}",
    );
    await waitFor(() => {
      expect(router.state.location.search.q).toBe("live");
    });
    expect(router.state.location.search.project).toBe("PLAT");
    expect(hub()).toBeNull();
    await userEvent.selectOptions(picker, "MOB");
    await waitFor(() => {
      expect(router.state.location.search.project).toBe("MOB");
      expect(picker).toHaveValue("MOB");
    });
    const work = within(screen.getByRole("list", { name: "Work" }));
    expect(work.getByRole("link", { current: "page" })).toHaveTextContent(
      title,
    );
    expect(
      screen.queryByRole("navigation", { name: "Mobile app pages" }),
    ).toBeNull();
  });

  it.each(["/issues?project=all", "/trackers?project=PLAT"])(
    "stay away from %s",
    async (path) => {
      await renderApp(path);
      await screen.findByRole("button", { name: /^New (?:issue|tracker)$/u });
      expect(hub()).toBeNull();
    },
  );
});
