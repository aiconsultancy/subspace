import { notifyManager } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { get, json, request, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import {
  changeInitiativeRole,
  laterMessage,
  openProjectRole,
  openRole,
  stepRole,
} from "@/test/person-access.ts";

const membership = "*/api/v1/initiatives/:id/members/:userId";
const projectMembership = "*/api/v1/projects/:id/members/:userId";
const projects = "*/api/v1/projects";
const { payments, platform } = initiativeIds;
const { noor } = people;
const change = { name: "Change" };
const done = { name: "Done" };

type Opened = Awaited<ReturnType<typeof openProjectRole>>;

/** Everything on screen is read again, as after a change by someone else. */
async function readAgain({ services }: Pick<Opened, "services">) {
  await act(async () => services.queryClient.invalidateQueries());
}

/** From the next read, Platform API's roles can only be removed. */
async function loseRights(opened: Opened) {
  const list = await json<{ items: { id: string }[] }>(
    await get("/projects?includeArchived=true"),
  );

  const items = list.items.map((item) => ({
    ...item,
    access: { canManageMembers: false },
  }));

  server.use(
    http.get(projects, () => HttpResponse.json({ items, nextCursor: null })),
  );
  await readAgain(opened);
  await opened.drawer.findByRole("option", {
    name: "Platform API (PLAT) — removal only",
  });
}

/** Saves the next role, whose answer is lost once `lose` is called. */
function loseAnswer() {
  const { promise: held, resolve: lose } = Promise.withResolvers<void>();
  server.use(
    http.put(
      membership,
      async ({ request: sent, params }) => {
        const path = `/initiatives/${String(params["id"])}/members/${String(params["userId"])}`;
        await send("PUT", path, await sent.json());
        await held;

        return HttpResponse.error();
      },
      { once: true },
    ),
  );

  return lose;
}

describe("a role that changes while a choice waits in a person's panel", () => {
  it("is asked about by the names in the list now", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    await user.selectOptions(role, "Viewer from Platform launch");
    await user.selectOptions(
      drawer.getByRole("combobox", { name: "Platform launch" }),
      "Contributor",
    );
    const parent = drawer.getByRole("group", { name: /in Platform launch/u });
    await user.click(within(parent).getByRole("button", change));
    await expect(
      drawer.findByRole("group", {
        name: "Change Noor Haddad’s role in Payments from “Contributor” to “Contributor from Platform launch”?",
      }),
    ).resolves.toBeVisible();
  });

  it("is named where no role may be given", async () => {
    const opened = await openProjectRole();
    const { drawer, project, role } = opened;
    await loseRights(opened);
    stepRole(role, "");
    const roster = `/projects/${project.value}/members`;
    const { version } = await json<{ version: number }>(await get(roster));
    await send("PUT", `${roster}/${noor.id}`, { role: "viewer", version });
    await readAgain(opened);
    await expect(
      drawer.findByText(
        "Change Noor Haddad’s direct role in Platform API from “Viewer” to “Use initiative access”?",
      ),
    ).resolves.toBeVisible();
  });

  it("says why when the right to give it is lost", async () => {
    const opened = await openProjectRole();
    const { user, drawer, project, role } = opened;
    const roster = `/projects/${project.value}/members`;
    const { version } = await json<{ version: number }>(await get(roster));
    await request(`${roster}/${noor.id}?version=${version}`, {
      method: "DELETE",
    });
    await readAgain(opened);
    await waitFor(() => {
      expect(role).toHaveValue("");
    });
    await user.selectOptions(role, "Viewer");
    await loseRights(opened);
    failNext({ status: 403, path: "/members/", method: "PUT" });
    await user.click(drawer.getByRole("button", change));
    await expect(drawer.findByRole("alert")).resolves.toBeVisible();
    expect(role).toHaveDisplayValue("Viewer");
  });

  it("has nothing left to try when it is the one chosen", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    await changeInitiativeRole(payments, noor.id, "viewer");
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await waitFor(() => {
      expect(drawer.queryByRole("button", change)).toBeNull();
    });
    expect(role).toHaveValue("viewer");
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("may be another when it cannot be read again", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    await changeInitiativeRole(payments, noor.id, "viewer");
    server.use(
      http.get(`*/api/v1/initiatives/${payments}/members`, () =>
        HttpResponse.json({}, { status: 500 }),
      ),
    );
    await user.selectOptions(role, "Viewer from Platform launch");
    await user.click(drawer.getByRole("button", change));
    await drawer.findByText(/^Someone else changed this initiative/u);
    await expect(
      drawer.findByText(/^Showing what was last read/u),
    ).resolves.toBeVisible();
  });

  it("is read without taking focus from the list", async () => {
    const opened = await openProjectRole();
    const { project, role } = opened;
    const roster = `*/api/v1/projects/${project.value}/members`;
    const { started, release } = holdRefusal(roster, 403);
    role.focus();
    act(() => {
      void opened.services.queryClient.invalidateQueries();
    });
    await started;
    // The page is told of a read a moment after it starts.
    const { promise: told, resolve } = Promise.withResolvers<void>();
    notifyManager.schedule(resolve);
    await act(async () => told);
    expect(role).toBeEnabled();
    expect(role).toHaveFocus();
    release();
  });
});

describe("a project role that was refused", () => {
  it("says that the project is gone", async () => {
    const { user, drawer, role } = await openProjectRole();
    holdRefusal(projectMembership, 404, "put").release();
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      /^This project isn’t available\./u,
    );
  });

  it("is not told again once another project is chosen", async () => {
    const { user, drawer, project, role } = await openProjectRole();
    failNext({ status: 403, path: "/members/", method: "PUT" });
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await drawer.findByRole("alert");
    await user.selectOptions(project, "Choose a project");
    expect(role).not.toBeInTheDocument();
    await laterMessage();
    expect(
      screen.queryByText(/^Noor Haddad’s direct role .*was not/u),
    ).toBeNull();
  });

  it.each([
    ["back to the open panel", "/admin/people"],
    ["to another page", "/admin/fleet-access"],
  ] as const)(
    "is not told again where Discard leads %s",
    async (_place, to) => {
      const { user, router, drawer, project, role } = await openProjectRole();
      const search = { project: project.value };
      failNext({ status: 403, path: "/members/", method: "PUT" });
      await user.selectOptions(role, "Viewer");
      await user.click(drawer.getByRole("button", change));
      await drawer.findByRole("alert");
      act(() => {
        void router.navigate({ to, search });
      });
      await user.click(await drawer.findByRole("button", { name: "Discard" }));
      await waitFor(() => {
        expect(role).not.toBeInTheDocument();
      });
      await laterMessage();
      expect(screen.queryByText(/was not changed\./u)).toBeNull();
    },
  );
});

describe("closing a person's panel", () => {
  it("stops asking once the last choice is confirmed in its row", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, router, drawer, role } = opened;
    const question = /^Discard changes that are not confirmed\?/u;
    stepRole(role, "viewer");
    act(() => {
      void router.navigate({ to: "/admin/fleet-access" });
    });
    await drawer.findByText(question);
    await user.click(drawer.getByRole("button", change));
    await drawer.findByRole("button", done);
    expect(drawer.queryByText(question)).toBeNull();
    // The way out that it held back is not taken later either.
    expect(router.state.location.pathname).toBe("/admin/people");
    await user.click(drawer.getByRole("button", done));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("tells of a refusal while it slides away", async () => {
    // As in a browser, the panel stays until its animation ends.
    const style = document.createElement("style");
    style.textContent =
      "[role=dialog][data-state=closed] { animation-name: slide }";
    document.head.append(style);
    onTestFinished(() => {
      style.remove();
    });

    const { started, release } = holdRefusal(membership, 403, "put");
    const { user, drawer, role } = await openRole("Rui Barros", "Payments");
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await started;
    await user.click(drawer.getByRole("button", done));
    release();
    await expect(
      screen.findByText(
        "Rui Barros’s role in Payments was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
    expect(role).toBeInTheDocument();
  });

  it("tells of a refusal whose row Discard replaced", async () => {
    const { started, release } = holdRefusal(membership, 403, "put");
    const opened = await openProjectRole();
    const { user, router, drawer, project } = opened;
    const name = { name: "Payments" };
    await user.selectOptions(
      await drawer.findByRole("combobox", name),
      "Viewer",
    );
    await user.click(drawer.getByRole("button", change));
    await started;
    stepRole(drawer.getByRole("combobox", { name: "Research" }), "viewer");
    act(() => {
      const search = { project: project.value };
      void router.navigate({ to: "/admin/people", search });
    });
    await user.click(await drawer.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(drawer.queryByRole("group", { name: /^Change/u })).toBeNull();
    });
    release();
    await expect(
      screen.findByText(
        "Noor Haddad’s role in Payments was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("does not call a role unchanged when only the answer was lost", async () => {
    const lose = loseAnswer();
    const opened = await openRole("Noor Haddad", "Platform launch");
    const { user, drawer, role } = opened;
    await user.selectOptions(role, "Contributor");
    await user.click(drawer.getByRole("button", change));
    await waitFor(async () => {
      const roster = `/initiatives/${platform}/members`;
      await expect(
        get(roster).then(async (read) => read.text()),
      ).resolves.toMatch(new RegExp(`${noor.id}[^}]*contributor`, "u"));
    });
    await user.click(drawer.getByRole("button", done));
    lose();
    await expect(
      screen.findByText(
        /^The change to Noor Haddad’s role in Platform launch could not be confirmed\./u,
      ),
    ).resolves.toBeInTheDocument();
    // People is read again, to show what was saved.
    await waitFor(() => {
      expect(
        screen.getByRole("list", { name: "Access for Noor Haddad" }),
      ).toHaveTextContent("Platform launch · Contributor");
    });
  });
});
