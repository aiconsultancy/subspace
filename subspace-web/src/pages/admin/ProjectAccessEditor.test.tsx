import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { get, json } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

const rosterPath = "*/api/v1/projects/:id/members";

async function openRoleEditor(archived: boolean) {
  const user = userEvent.setup();
  const me = await json<Me>(await get("/me"));
  const project = await json<Project>(await get("/projects/PLAT"));

  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...me,
        features: [...me.features, "projectMembershipRoles"],
      }),
    ),
    http.get("*/api/v1/projects", () =>
      HttpResponse.json({
        items: [
          { ...project, archived, access: { canManageMembers: !archived } },
        ],
        nextCursor: null,
      }),
    ),
  );

  await renderApp("/admin/people");

  const table = await screen.findByRole("table");
  await user.click(
    within(table).getByRole("button", {
      name: "Change access for Noor Haddad",
    }),
  );

  const drawer = within(
    await screen.findByRole("dialog", { name: /Noor Haddad/u }),
  );

  const editor = within(
    await drawer.findByRole("region", { name: "Project access" }),
  );

  await user.selectOptions(
    await editor.findByRole("combobox", { name: "Project" }),
    project.id,
  );

  return {
    user,
    role: await editor.findByRole("combobox", { name: "Direct project role" }),
  };
}

describe("project access", () => {
  it("sets a direct role using the selected roster's version", async () => {
    const put = vi.fn<(body: unknown) => void>();

    server.use(
      http.get(rosterPath, () =>
        HttpResponse.json({ items: [], version: 4, nextCursor: null }),
      ),
      http.put(rosterPath + "/:userId", async ({ request, params }) => {
        put(await request.json());

        return HttpResponse.json({
          projectId: params["id"],
          version: 5,
          member: null,
        });
      }),
    );

    const { user, role } = await openRoleEditor(false);
    await user.selectOptions(role, "viewer");
    await user.click(screen.getByRole("button", { name: "Change" }));

    expect(put).toHaveBeenCalledWith({ version: 4, role: "viewer" });
  });

  it("removes a direct role from an archived project using the selected roster's version", async () => {
    const remove = vi.fn<(version: string | null) => void>();

    server.use(
      http.get(rosterPath, () =>
        HttpResponse.json({
          items: [{ userId: people.noor.id, role: "contributor" }],
          version: 4,
          nextCursor: null,
        }),
      ),
      http.delete(rosterPath + "/:userId", ({ request, params }) => {
        remove(new URL(request.url).searchParams.get("version"));

        return HttpResponse.json({
          projectId: params["id"],
          version: 5,
          member: null,
        });
      }),
    );

    const { user, role } = await openRoleEditor(true);

    expect(within(role).queryByRole("option", { name: "Viewer" })).toBeNull();

    await user.selectOptions(role, "");
    await user.click(screen.getByRole("button", { name: "Change" }));

    expect(remove).toHaveBeenCalledWith("4");
  });
});
