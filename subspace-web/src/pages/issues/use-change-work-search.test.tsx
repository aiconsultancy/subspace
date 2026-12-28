import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

/**
 * Follows a menu link and chooses PLAT while the old page is still up. Both
 * events run before the next page can load, as on a slow connection.
 */
async function chooseProjectOnTheWay(from: string, path: string, to: string) {
  const app = await renderApp(`${path}?project=MOB`);
  await screen.findByRole("heading", { level: 1, name: from });
  await screen.findByRole("option", { name: "PLAT · Platform API" });

  const menu = within(screen.getByRole("navigation", { name: "Main menu" }));

  fireEvent.click(menu.getByRole("link", { name: to }));
  expect(app.router.state.location.pathname).not.toBe(path);
  expect(
    screen.getByRole("heading", { level: 1, name: from }),
  ).toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Project" }), {
    target: { value: "PLAT" },
  });

  return app;
}

describe("a project chosen while another page opens", () => {
  it.each([
    { from: "Issues", path: "/issues", to: "Trackers", shown: "Trackers" },
    { from: "Trackers", path: "/trackers", to: "Issues", shown: "Issues" },
    // Decisions has a search of its own, so the choice brings the person back.
    { from: "Issues", path: "/issues", to: "Decisions", shown: "Issues" },
  ])(
    "on the way from $from to $to, shows it on $shown",
    async ({ from, path, to, shown }) => {
      const { router } = await chooseProjectOnTheWay(from, path, to);

      await screen.findByRole("heading", { level: 1, name: shown });
      await waitFor(() => {
        expect(
          screen.getByRole("combobox", { name: "Project" }),
        ).toHaveDisplayValue("PLAT · Platform API");
      });
      expect(router.state.location).toMatchObject({
        pathname: `/${shown.toLowerCase()}`,
        search: { project: "PLAT" },
      });
    },
  );
});
