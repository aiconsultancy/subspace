/** Steps the tests of roles in a person's access panel share. */
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { get, json, send } from "./mock-requests.ts";
import { renderApp } from "./render.tsx";

import type { RenderAppOptions } from "./render.tsx";

/** One step through a closed list with an arrow key, as a browser reports it. */
export function stepRole(role: HTMLElement, value: string) {
  role.focus();
  fireEvent.keyDown(role, { key: "ArrowUp" });
  fireEvent.change(role, { target: { value } });
}

/** Someone else sets a role on an initiative, which makes a new version. */
export async function changeInitiativeRole(
  initiativeId: string,
  userId: string,
  role: string,
) {
  const path = `/initiatives/${initiativeId}/members`;
  const { version } = await json<{ version: number }>(await get(path));

  await send("PUT", `${path}/${userId}`, { role, version });
}

/** The access panel of a person on People. */
export async function openPersonAccess(
  name: string,
  options: RenderAppOptions = {},
) {
  const user = userEvent.setup();
  const app = await renderApp("/admin/people", options);

  await user.click(
    await screen.findByRole("button", { name: `Change access for ${name}` }),
  );

  const drawer = within(
    await screen.findByRole("dialog", { name: new RegExp(name, "u") }),
  );

  return { ...app, user, drawer };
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
