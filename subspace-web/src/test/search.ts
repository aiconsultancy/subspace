/** Helpers for tests that use workspace search. */
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";

import { renderApp } from "./render.tsx";

import type { UserEvent } from "@testing-library/user-event";

/**
 * Loads the files of the app, of the page at `path` and of search. That can
 * take a busy machine longer than one test has, so call it in a `beforeAll`
 * with a limit of its own.
 */
export async function loadSearch(path: string) {
  await renderApp(path);
  await userEvent.click(
    await screen.findByRole(
      "button",
      { name: "Search workspace" },
      { timeout: 50_000 },
    ),
  );
  await vi.dynamicImportSettled();
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
}

/** Opens the palette from the top bar. */
export async function openSearch() {
  const user = userEvent.setup();

  await user.click(
    await screen.findByRole("button", { name: "Search workspace" }),
  );

  const input = await screen.findByRole("combobox", { name: /Search issues/u });

  return { user, input };
}

/** The names of a group's results, or none when the group is not shown. */
export function searchRows(name: string) {
  const group = screen.queryByRole("group", { name });

  return group === null
    ? []
    : within(group)
        .getAllByRole("option")
        .map((row) => row.textContent);
}

function results() {
  return within(screen.getByRole("listbox", { name: "Search results" }));
}

/** The names of the groups shown, in order. */
export function searchGroups() {
  return results()
    .getAllByRole("group")
    .map((group) => group.getAttribute("aria-label"));
}

/** The row that Enter opens. */
export function chosenRow() {
  return results().getByRole("option", { selected: true });
}

function linkPaths(container: HTMLElement) {
  return within(container)
    .queryAllByRole("link", { hidden: true })
    .map((link) => new URL((link as HTMLAnchorElement).href).pathname);
}

/** The static destinations linked from the menu, its logo and the Admin tabs. */
export async function linkedPages(user: UserEvent) {
  const rail = document.querySelector<HTMLElement>("#app-rail");

  if (rail === null) throw new Error("No main menu");

  const logo = within(rail).getByRole("link", { name: "Subspace" });

  const paths = [
    new URL((logo as HTMLAnchorElement).href).pathname,
    ...linkPaths(within(rail).getByRole("list", { name: "Work" })),
  ];

  // The menu's lower part loads after the rest. Admin comes with it, if at all.
  const directory = await within(rail).findByRole("link", {
    name: "Manage initiatives",
  });

  paths.push(new URL((directory as HTMLAnchorElement).href).pathname);

  const admin = within(rail).queryByRole("link", { name: /^Admin/u });

  if (admin === null) return new Set(paths);

  await user.click(admin);

  const tabs = await screen.findByRole("navigation", { name: "Admin" });

  paths.push(...linkPaths(tabs));
  // The fleet pages are linked from each other.
  await user.click(within(tabs).getByRole("link", { name: "Fleets" }));
  await screen.findByRole("heading", { level: 1, name: /^Fleet/u });

  const fleets = screen.queryByRole("navigation", { name: "Fleets" });

  if (fleets !== null) paths.push(...linkPaths(fleets));

  return new Set(paths);
}
