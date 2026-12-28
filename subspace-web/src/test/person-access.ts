/** Steps the tests of roles in a person's access panel share. */
import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

import { get, json, request, send } from "./mock-requests.ts";
import { renderApp } from "./render.tsx";

import type { RenderAppOptions } from "./render.tsx";
import type { UserEvent } from "@testing-library/user-event";

/** One step through a closed list with an arrow key, as a browser reports it. */
export function stepRole(role: HTMLElement, value: string) {
  role.focus();
  fireEvent.keyDown(role, { key: "ArrowUp" });
  fireEvent.change(role, { target: { value } });
}

/** Someone else sets or, with null, removes a role: a new version. */
export async function changeInitiativeRole(
  initiativeId: string,
  userId: string,
  role: string | null,
) {
  const path = `/initiatives/${initiativeId}/members`;
  const { version } = await json<{ version: number }>(await get(path));

  if (role === null)
    await request(`${path}/${userId}?version=${version}`, { method: "DELETE" });
  else await send("PUT", `${path}/${userId}`, { role, version });
}

/** Messages show in order: once this one shows, so has any that was due. */
export async function laterMessage() {
  act(() => {
    toast("The next message");
  });
  await screen.findByText("The next message");
}

/** The access panel of a person on People. */
export async function openPersonAccess(
  name: string,
  options: RenderAppOptions = {},
) {
  const user = userEvent.setup();
  const app = await renderApp("/admin/people", options);

  return { ...app, user, drawer: await reopenPersonAccess(user, name) };
}

/** The access panel of someone, once the last one is closed. */
export async function reopenPersonAccess(user: UserEvent, name: string) {
  await user.click(
    await screen.findByRole("button", { name: `Change access for ${name}` }),
  );

  return within(
    await screen.findByRole("dialog", { name: new RegExp(name, "u") }),
  );
}

/** The panel, with the person's role in an initiative read. */
export async function openRole(name: string, initiative: string) {
  const opened = await openPersonAccess(name);
  const role = await opened.drawer.findByRole("combobox", { name: initiative });

  return { ...opened, role };
}

/** The panel, with Noor's direct role on Platform API read. */
export async function openProjectRole() {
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
