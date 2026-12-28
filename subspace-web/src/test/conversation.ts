/** Queries and set-ups the Activity panel's tests share. */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { renderApp } from "./render.tsx";

import type { Persona } from "@/mocks/state.ts";

/** PLAT-31's page, once its comments have loaded, and its Activity panel. */
export async function activity(persona: Persona = "admin") {
  const user = userEvent.setup();
  const rendered = await renderApp("/issues/PLAT-31", { persona });

  await screen.findByText("Comments");

  const panel = screen.getByRole("region", { name: "Activity" });

  return { user, panel, ...rendered };
}

/** The comment article whose text includes `text`. */
export function article(panel: HTMLElement, text: string) {
  const found = within(panel)
    .getAllByRole("article")
    .find((item) => item.textContent.includes(text));

  if (!found) throw new Error(`No comment with “${text}”`);

  return found;
}

/** The form a field belongs to. */
export function formOf(field: HTMLElement) {
  const form = field.closest("form");

  if (!form) throw new Error("The field is not in a form");

  return form;
}
