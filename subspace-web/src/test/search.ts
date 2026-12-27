/** Helpers for tests that use workspace search. */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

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

/** The names of the groups shown, in order. */
export function searchGroups() {
  return within(screen.getByRole("listbox"))
    .getAllByRole("group")
    .map((group) => group.getAttribute("aria-label"));
}
