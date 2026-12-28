/** Using a project's page tree in tests, as a person does. */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { renderApp } from "./render.tsx";

import type { UserEvent } from "@testing-library/user-event";
import type { Persona } from "@/mocks/state.ts";

/** Opens the Documents page, by default the Customer portal's for an administrator, once the tree shows. */
export async function openPages({
  persona = "admin",
  project = "WEB",
  search = "",
}: {
  readonly persona?: Persona;
  readonly project?: string;
  /** The rest of the address, such as `&q=refunds`. */
  readonly search?: string;
} = {}) {
  const app = await renderApp(`/documents?project=${project}${search}`, {
    persona,
  });

  await screen.findByRole("list", { name: "Documents" });

  return { ...app, user: userEvent.setup() };
}

/** The titles on screen in a list of pages, from top to bottom, child pages included. */
export function pageTitles(list = "Documents") {
  return within(screen.getByRole("list", { name: list }))
    .getAllByRole("link")
    .map((link) => link.textContent);
}

/** Shows the child pages of each page in turn. */
export async function showChildPages(
  user: UserEvent,
  ...titles: readonly string[]
) {
  for (const title of titles) {
    const name = `Child pages of ${title}`;

    // Each page shows only once the one above it is open.
    // oxlint-disable-next-line eslint/no-await-in-loop
    await user.click(await screen.findByRole("button", { name }));
    // oxlint-disable-next-line eslint/no-await-in-loop
    await screen.findByRole("list", { name });
  }
}

/** Opens a page's menu. */
export async function openMenu(user: UserEvent, title: string) {
  await user.click(
    await screen.findByRole("button", { name: `Actions for ${title}` }),
  );

  return screen.findByRole("menu");
}

/** Picks an item from a page's menu. */
export async function pick(user: UserEvent, title: string, item: string) {
  const menu = await openMenu(user, title);

  await user.click(within(menu).getByRole("menuitem", { name: item }));
}
