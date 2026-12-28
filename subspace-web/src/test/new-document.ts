/** Using the New document drawer in tests, as a person does. */
import { screen, within } from "@testing-library/react";

import { documentTemplates } from "@/mocks/fixtures/document-templates.ts";
import { keepTemplate } from "@/mocks/handlers/document-templates-store.ts";

import type { FixtureTemplate } from "@/mocks/fixtures/document-templates.ts";
import type { UserEvent } from "@testing-library/user-event";

export const blank = "Blank document";

export async function openDrawer(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "New document" }));

  return within(await screen.findByRole("dialog", { name: "New document" }));
}

type Drawer = Awaited<ReturnType<typeof openDrawer>>;

export const startFrom = (drawer: Drawer) =>
  drawer.getByRole("group", { name: "Start from" });

/** The titles on offer, from top to bottom. */
export const offered = (drawer: Drawer) =>
  within(startFrom(drawer))
    .getAllByRole<HTMLInputElement>("radio")
    .map(({ labels }) => labels?.[0]?.textContent);

/** Picks a template and creates the document from it. */
export async function createFrom(
  user: UserEvent,
  drawer: Drawer,
  template: string,
  title: string,
) {
  await user.click(await drawer.findByRole("radio", { name: template }));
  await user.type(drawer.getByLabelText("Title"), `${title}{Enter}`);
}

/** What the drawer says of a copy, and nothing for a blank document. */
export const copyNote = (drawer: Drawer) =>
  drawer.queryByText(/You get an ordinary copy/u);

/** The new document's text, in its editor. */
export const writtenText = async () =>
  screen.findByRole("textbox", { name: "Markdown content" });

/** Changes a sample template, as someone else does meanwhile. */
export function changeTemplate(id: string, changes: Partial<FixtureTemplate>) {
  for (const template of documentTemplates)
    if (template.id === id) keepTemplate({ ...template, ...changes });
}
