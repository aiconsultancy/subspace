import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

async function roster(
  api: "accessContract" | "organisation" = "accessContract",
) {
  const user = userEvent.setup();

  const { container } = await renderApp("/admin/people", {
    persona: "project-admin",
    api,
  });

  const project = await screen.findByRole("combobox", {
    name: "Filter by project",
  });

  await user.selectOptions(
    project,
    await screen.findByRole("option", { name: "Platform API (PLAT)" }),
  );

  return { user, container };
}

function pagePeople() {
  const project = projects.find((item) => item.key === "PLAT");

  if (!project) throw new Error("Missing PLAT fixture");
  server.use(
    http.get("*/api/v1/users", ({ request }) => {
      const query = new URL(request.url).searchParams;

      if (query.get("view") !== "initiativeAccess" || query.has("membership"))
        return;
      const offset = Number(query.get("cursor"));
      const person = offset === 10 ? people.tom : people.noor;

      return HttpResponse.json({
        items: [
          {
            ...person,
            initiativeMemberships: [],
            ownedInitiativeIds: [],
            projectMemberships: [{ projectId: project.id, role: "viewer" }],
          },
        ],
        nextCursor: offset === 10 ? null : String(offset + 1),
      });
    }),
  );
}

function archivedPlacement(initiativeId: string | null) {
  const project = projects.find((item) => item.key === "PLAT");

  if (!project) throw new Error("Missing PLAT fixture");
  server.use(
    http.get("*/api/v1/projects", () =>
      HttpResponse.json({
        items: [
          {
            ...project,
            initiativeId,
            archived: true,
            access: { canManageMembers: false },
          },
        ],
        nextCursor: null,
      }),
    ),
  );
}

describe("project access in People", () => {
  it("shows direct, inherited and overlapping roles", async () => {
    const { container } = await roster();
    expect(
      screen.getByRole("row", {
        name: /Noor Haddad.*Contributor.*Direct project role.*After removal.*Viewer via Platform launch/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("row", {
        name: /Tom Okafor.*Viewer.*After removal.*No membership/u,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("row", {
        name: /Rui Barros.*Contributor via Platform launch/u,
      }),
    ).toBeVisible();
    expect(screen.queryByRole("row", { name: /Ines Duarte/u })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("opens on the selected project and refreshes access after removing a direct grant", async () => {
    const { user } = await roster();
    await user.click(
      screen.getByRole("button", { name: "Change access for Noor Haddad" }),
    );

    const drawer = within(
      await screen.findByRole("dialog", { name: /Noor Haddad/u }),
    );

    const role = await drawer.findByRole("combobox", {
      name: "Direct project role",
    });

    expect(role).toHaveValue("contributor");
    await user.selectOptions(role, "");
    await user.click(drawer.getByRole("button", { name: "Change" }));
    await drawer.findByText("Direct access removed from Platform API.");
    await user.click(drawer.getByRole("button", { name: "Done" }));

    const row = await screen.findByRole("row", {
      name: /Noor Haddad.*Viewer via Platform launch/u,
    });

    expect(row).not.toHaveTextContent("Direct project role");
  });

  it("keeps organisation access separate from saved grants", async () => {
    await roster("organisation");
    expect(
      screen.getByRole("row", { name: /Ines Duarte.*Organisation access/u }),
    ).toBeVisible();
    expect(
      screen.getByRole("row", {
        name: /Tom Okafor.*Organisation access.*Viewer/u,
      }),
    ).toBeVisible();
  });

  it("continues after the shared page cap and includes the final grant once", async () => {
    pagePeople();
    const { user } = await roster();
    await user.click(screen.getByRole("button", { name: "Load more people" }));

    const finalRow = await screen.findByRole("row", {
      name: /Tom Okafor.*Viewer/u,
    });

    expect(finalRow).toBeVisible();
    expect(screen.getAllByRole("row", { name: /Noor Haddad/u })).toHaveLength(
      1,
    );
    expect(
      screen.queryByRole("button", { name: "Load more people" }),
    ).toBeNull();
  });

  it("allows removal of saved grants on archived unplaced projects", async () => {
    archivedPlacement(null);
    const user = userEvent.setup();
    await renderApp("/admin/people", { persona: "project-admin" });

    const selector = await screen.findByRole("combobox", {
      name: "Filter by project",
    });

    await user.selectOptions(
      selector,
      await screen.findByRole("option", { name: /Platform API.*Archived/u }),
    );

    const row = await screen.findByRole("row", {
      name: /Tom Okafor.*No scoped membership.*Viewer/u,
    });

    await user.click(
      within(row).getByRole("button", { name: "Change access for Tom Okafor" }),
    );

    const role = await screen.findByRole("combobox", {
      name: "Direct project role",
    });

    expect(
      within(role).queryByRole("option", { name: "Contributor" }),
    ).toBeNull();
    await user.selectOptions(role, "");
    await user.click(screen.getByRole("button", { name: "Change" }));
    await within(screen.getByRole("dialog")).findByText(
      "Direct access removed from Platform API.",
    );
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("row", { name: /Tom Okafor/u })).toBeNull();
  });

  it("does not treat an unavailable initiative as an unplaced project", async () => {
    archivedPlacement("unavailable");
    const user = userEvent.setup();
    await renderApp("/admin/people", { persona: "project-admin" });

    const selector = await screen.findByRole("combobox", {
      name: "Filter by project",
    });

    await user.selectOptions(
      selector,
      await screen.findByRole("option", { name: /Platform API.*Archived/u }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "initiative chain is unavailable",
    );
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("does not offer the roster to a non-administrator", async () => {
    await renderApp("/admin/people", { persona: "viewer" });
    await screen.findByRole("heading", { name: "You can’t see this page" });
    expect(
      screen.queryByRole("combobox", { name: "Filter by project" }),
    ).toBeNull();
  });
});
