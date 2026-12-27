import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { renderApp } from "@/test/render.tsx";

function projectSelect() {
  return screen.getByRole("combobox", { name: "Project" });
}

describe("moving between Issues and Trackers", () => {
  it.each([
    ["Issues", "Trackers", "/trackers"],
    ["Trackers", "Issues", "/issues"],
  ])(
    "on the way from %s to %s, a new project goes with the person",
    async (from, to, path) => {
      const { router } = await renderApp(`/${from.toLowerCase()}?project=MOB`);
      await screen.findByRole("heading", { level: 1, name: from });
      await screen.findByRole("option", { name: "PLAT · Platform API" });

      // Both events run before the next page can load, as on a slow connection.
      fireEvent.click(screen.getByRole("link", { name: to }));
      expect(router.state.location.pathname).toBe(path);
      expect(
        screen.getByRole("heading", { level: 1, name: from }),
      ).toBeInTheDocument();
      fireEvent.change(projectSelect(), { target: { value: "PLAT" } });

      await screen.findByRole("heading", { level: 1, name: to });
      expect(projectSelect()).toHaveDisplayValue("PLAT · Platform API");
      expect(router.state.location.pathname).toBe(path);
      expect(router.state.location.search).toMatchObject({ project: "PLAT" });
    },
  );
});
