/** The favourites in the main menu in tests, as a person sees them. */
import { screen, within } from "@testing-library/react";

import { call } from "./mock-requests.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

export const findFavourites = async () =>
  within(await screen.findByRole("list", { name: "Favourites" }));

/** What the menu says of each favourite, from top to bottom; empty without the section. */
export function shownFavourites() {
  const list = screen.queryByRole("list", { name: "Favourites" });

  return list === null
    ? []
    : within(list)
        .getAllByRole("link")
        .map((link) => link.textContent);
}

/** The titles that the API keeps, in their order. */
export async function savedFavourites() {
  const { body } = await call<{ readonly items: readonly DocumentListItem[] }>(
    "/me/document-favourites",
  );

  return body.items.map(({ title }) => title);
}
