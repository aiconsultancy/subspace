import { screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { addLocalFleet, localFleet } from "@/test/local-fleet.ts";
import { renderApp } from "@/test/render.tsx";

describe("the fleets that Fleet access offers", () => {
  it("offers a fleet that was never set up only at its own address", async () => {
    await addLocalFleet();
    const { router } = await renderApp("/admin/fleet-access");
    await screen.findByRole("heading", { name: "Fleet grants" });

    const fleet = screen.getByRole("combobox", { name: "Fleet" });
    const local = { name: "Local fleet" };

    expect(fleet).toHaveValue(exampleFleet.id);
    expect(within(fleet).queryByRole("option", local)).toBeNull();

    await router.navigate({
      to: "/admin/fleet-access",
      search: { fleet: localFleet.id },
    });
    await within(fleet).findByRole("option", local);
    expect(fleet).toHaveValue(localFleet.id);
  });
});
