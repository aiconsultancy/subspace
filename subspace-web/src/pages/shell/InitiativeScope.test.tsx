import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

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

describe("the initiative work filter", () => {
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

  it("keeps an unavailable saved initiative closed until reset", async () => {
    localStorage.setItem(`subspace.initiative.${people.ada.id}`, "missing");
    await renderApp("/projects");
    await screen.findByRole("button", {
      name: "Initiative unavailable. Retry",
    });
    expect(screen.queryByRole("link", { name: "Platform API" })).toBeNull();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "All initiatives" }));
    await screen.findByRole("link", { name: "Platform API" });
  });
});
