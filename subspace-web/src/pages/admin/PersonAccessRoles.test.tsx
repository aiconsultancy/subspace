import { act, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { http } from "msw";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { server } from "@/test/msw-server.ts";
import {
  changeInitiativeRole,
  openPersonAccess,
  stepRole,
} from "@/test/person-access.ts";

const membership = "*/api/v1/initiatives/:id/members/:userId";
const projectMembership = "*/api/v1/projects/:id/members/:userId";
const { payments } = initiativeIds;
const change = { name: "Change" };
const done = { name: "Done" };

/** Records the changes to roles, and lets the mock API answer. */
function recordRoles() {
  const write = vi.fn<(method: string) => void>();

  for (const path of [membership, projectMembership])
    server.use(
      http.all(path, ({ request }) => {
        write(request.method);
      }),
    );

  return write;
}

/** The panel, with the person's role in an initiative read. */
async function openRole(name: string, initiative: string) {
  const opened = await openPersonAccess(name);
  const role = await opened.drawer.findByRole("combobox", { name: initiative });

  return { ...opened, role };
}

/** The panel, with Noor's direct role on Platform API read. */
async function openProjectRole() {
  const opened = await openPersonAccess("Noor Haddad", {
    persona: "project-admin",
  });

  const { user, drawer } = opened;

  const project = await drawer.findByRole<HTMLSelectElement>("combobox", {
    name: "Project",
  });

  const option = { name: "Platform API (PLAT)" };
  await user.selectOptions(project, await drawer.findByRole("option", option));

  const role = await drawer.findByRole("combobox", {
    name: "Direct project role",
  });

  return { ...opened, project, role };
}

describe("an initiative role chosen in a person's panel", () => {
  it("is not saved until it is confirmed, by key or by pointer", async () => {
    const write = recordRoles();
    const opened = await openRole("Noor Haddad", "Payments");
    const { container, user, drawer, role } = opened;
    stepRole(role, "viewer");
    await user.selectOptions(role, "Viewer from Platform launch");
    await expect(axe(container)).resolves.toHaveNoViolations();
    expect(
      drawer.getByText(
        "Change Noor Haddad’s role in Payments from “Contributor” to “Viewer from Platform launch”?",
      ),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await user.click(drawer.getByRole("button", change));
    await drawer.findByText(
      "Noor Haddad is now a viewer in Payments, from Platform launch.",
    );
    expect(write).toHaveBeenCalledExactlyOnceWith("DELETE");
  });

  it("keeps focus on the list once it is saved, with nothing left to ask", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    stepRole(role, "viewer");
    await user.click(drawer.getByRole("button", change));
    await drawer.findByText("Noor Haddad is now a viewer in Payments.");
    await waitFor(() => {
      expect(role).toHaveFocus();
    });
    expect(drawer.queryByRole("button", change)).toBeNull();
    // What was said of this change goes with the next one.
    stepRole(role, "contributor");
    expect(drawer.queryByText(/^Noor Haddad is now/u)).toBeNull();
  });

  it("goes back to the saved role on Cancel", async () => {
    const write = recordRoles();
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    stepRole(role, "viewer");
    await user.click(drawer.getByRole("button", { name: "Cancel" }));
    expect(role).toHaveValue("contributor");
    expect(role).toHaveFocus();
    // Stepping there and back leaves nothing to ask either.
    stepRole(role, "viewer");
    stepRole(role, "contributor");
    expect(drawer.queryByRole("button", change)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it("asks before the panel closes on one that is not confirmed", async () => {
    const write = recordRoles();
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    stepRole(role, "viewer");
    await user.click(drawer.getByRole("button", done));
    expect(
      drawer.getByText(/^Discard changes that are not confirmed\?/u),
    ).toBeVisible();
    await user.click(drawer.getByRole("button", { name: "Keep editing" }));
    await user.click(drawer.getByRole("button", { name: "Cancel" }));
    // Nothing is left to ask about.
    await user.click(drawer.getByRole("button", done));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("is dropped by Discard where leaving comes back to the open panel", async () => {
    const write = recordRoles();
    const { user, router, drawer, project } = await openProjectRole();
    const list = { name: "Payments" };
    const search = { project: project.value };
    stepRole(await drawer.findByRole("combobox", list), "viewer");
    // The page's filter is part of its address, so this is the same page.
    act(() => {
      void router.navigate({ to: "/admin/people", search });
    });
    await user.click(await drawer.findByRole("button", { name: "Discard" }));
    await waitFor(() => {
      expect(router.state.location.search).toMatchObject(search);
    });
    await waitFor(() => {
      expect(drawer.getByRole("combobox", list)).toHaveValue("contributor");
    });
    expect(drawer.queryByRole("button", change)).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });
});

describe("an initiative role that is refused", () => {
  it("stays, with the reason, until it is dropped", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    failNext({ status: 500, path: "/members/", method: "PUT" });
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "Something went wrong.",
    );
    expect(role).toHaveValue("viewer");
    // The row says why, so nothing else does.
    expect(screen.queryByText(/was not changed\./u)).toBeNull();
    await user.click(drawer.getByRole("button", { name: "Cancel" }));
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("asks again from the role someone else set, and is not sent by itself", async () => {
    const opened = await openRole("Noor Haddad", "Payments");
    const { user, drawer, role } = opened;
    await changeInitiativeRole(payments, people.noor.id, "viewer");
    const write = recordRoles();
    await user.selectOptions(role, "Viewer from Platform launch");
    await user.click(drawer.getByRole("button", change));
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this initiative’s access",
    );
    await drawer.findByText(
      "Change Noor Haddad’s role in Payments from “Viewer” to “Viewer from Platform launch”?",
    );
    expect(write).toHaveBeenCalledTimes(1);
    await user.click(drawer.getByRole("button", change));
    await expect(
      drawer.findByText(
        "Noor Haddad is now a viewer in Payments, from Platform launch.",
      ),
    ).resolves.toBeVisible();
  });
});

describe("a project role chosen in a person's panel", () => {
  it("is not saved until it is confirmed", async () => {
    const write = recordRoles();
    const { user, drawer, role } = await openProjectRole();
    stepRole(role, "");
    stepRole(role, "viewer");
    await user.click(drawer.getByRole("button", done));
    await user.click(drawer.getByRole("button", { name: "Keep editing" }));
    expect(
      drawer.getByText(
        "Change Noor Haddad’s direct role in Platform API from “Contributor” to “Viewer”?",
      ),
    ).toBeVisible();
    expect(write).not.toHaveBeenCalled();
    await user.click(drawer.getByRole("button", change));
    await drawer.findByText("Project access updated for Platform API.");
    expect(write).toHaveBeenCalledExactlyOnceWith("PUT");
    await waitFor(() => {
      expect(role).toHaveFocus();
    });
  });

  it("stays, with the reason, when it is refused", async () => {
    const { user, drawer, role } = await openProjectRole();
    failNext({ status: 500, path: "/members/", method: "PUT" });
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await drawer.findByText(/^Something went wrong\./u);
    expect(role).toHaveValue("viewer");
  });

  it("does not ask the question of one project about another", async () => {
    const { user, drawer, project } = await openProjectRole();
    const list = { name: "Direct project role" };
    await user.selectOptions(project, "Customer portal (WEB)");
    await drawer.findByRole("combobox", list);
    await user.selectOptions(project, "Mobile app (MOB)");
    stepRole(await drawer.findByRole("combobox", list), "viewer");
    expect(drawer.getByRole("button", change)).toBeVisible();
    await user.selectOptions(project, "Customer portal (WEB)");
    expect(drawer.getByRole("combobox", list)).toHaveValue("");
    expect(drawer.queryByRole("button", change)).toBeNull();
  });
});

describe("a role refused once a person's panel is closed", () => {
  it("says why on the page: an initiative", async () => {
    const { started, release } = holdRefusal(membership, 403, "put");
    const opened = await openRole("Rui Barros", "Mobile client");
    const { user, drawer, role } = opened;
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await started;
    await user.click(drawer.getByRole("button", done));
    // Still sliding away, its row is too brief to read.
    release();
    await expect(
      screen.findByText(
        "Rui Barros’s role in Mobile client was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("says why on the page: a project", async () => {
    const { started, release } = holdRefusal(projectMembership, 403, "put");
    const { user, drawer, role } = await openProjectRole();
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await started;
    await user.click(drawer.getByRole("button", done));
    release();
    await expect(
      screen.findByText(
        "Noor Haddad’s direct role in Platform API was not changed. Refused.",
      ),
    ).resolves.toBeInTheDocument();
  });

  it("says why on the page the reader went to meanwhile", async () => {
    const { started, release } = holdRefusal(membership, 403, "put");
    const opened = await openRole("Rui Barros", "Research");
    const { user, router, drawer, role } = opened;
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await started;
    await act(async () => router.navigate({ to: "/admin/fleet-access" }));
    release();
    await expect(
      screen.findByText(/^Rui Barros’s role in Research was not changed/u),
    ).resolves.toBeInTheDocument();
  });

  it("says nothing to whoever signs in next", async () => {
    const { started, release } = holdRefusal(membership, 403, "put");
    const opened = await openRole("Rui Barros", "Platform launch");
    const { user, services, drawer, role } = opened;
    const cache = services.queryClient.getMutationCache();
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await started;
    const save = cache.getAll().at(-1);
    await user.click(drawer.getByRole("button", done));
    await act(async () => services.auth.signOut());
    release();
    await waitFor(() => {
      expect(save?.state.status).toBe("error");
    });
    // Messages show in order, so this one would come after it.
    act(() => {
      toast("The next message");
    });
    await screen.findByText("The next message");
    expect(
      screen.queryByText(/^Rui Barros’s role in Platform launch was not/u),
    ).toBeNull();
  });
});
