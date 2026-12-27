import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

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
