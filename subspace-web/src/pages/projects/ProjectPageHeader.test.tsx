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
  ["Issues", "/issues?project=PLAT", "Issues"],
  ["Decisions", "/decisions?project=PLAT", "Decisions"],
  ["Documents", "/documents?project=PLAT", "Documents"],
  ["Evidence", "/project-evidence?project=PLAT", "Project evidence"],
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
  it(
    "lead through the project's pages and mark the one that is open",
    { timeout: 15_000 },
    async () => {
      const user = userEvent.setup();
      const { container, router } = await renderApp("/projects/plat");

      for (const [label, href, title] of pages) {
        const nav = within(
          await screen.findByRole("navigation", { name: "Platform API pages" }),
        );

        await user.click(nav.getByRole("link", { name: label }));
        await screen.findByRole("heading", { level: 1, name: title });
        expect(router.state.location.href).toBe(href);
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
    },
  );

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
      ["Decisions", "/decisions?project=LEG"],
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
        ["Decisions", "/decisions?project=PLAT"],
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
    "stay on %s when the project did not load, but not when it is gone",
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
      });
    },
  );

  it("follow the page's project picker and go when it shows every project", async () => {
    const user = userEvent.setup();

    await renderApp("/decisions?project=PLAT");
    await links();
    await user.selectOptions(screen.getByLabelText("Project"), "MOB");
    await expect(links("Mobile app pages")).resolves.toContainEqual([
      "Issues",
      "/issues?project=MOB",
    ]);
    await user.selectOptions(screen.getByLabelText("Project"), "");
    await waitFor(() => {
      expect(
        screen.queryByRole("navigation", { name: "Mobile app pages" }),
      ).toBeNull();
    });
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
