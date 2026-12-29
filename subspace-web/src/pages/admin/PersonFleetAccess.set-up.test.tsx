import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { addLocalFleet } from "@/test/local-fleet.ts";
import { openPersonAccess } from "@/test/person-access.ts";

describe("a fleet that was never set up, in a person's panel", () => {
  it("is not listed", async () => {
    await addLocalFleet();
    const { drawer } = await openPersonAccess("Noor Haddad");
    await drawer.findByRole("combobox", { name: "Example fleet" });
    expect(drawer.queryByRole("group", { name: "Local fleet" })).toBeNull();
  });

  it("leaves no empty section where it is the only fleet", async () => {
    await addLocalFleet({ alone: true });
    const { drawer } = await openPersonAccess("Noor Haddad");
    await drawer.findByRole("combobox", { name: "Mobile client" });
    await waitFor(() => {
      expect(drawer.queryByRole("region", { name: "Fleet access" })).toBeNull();
    });
  });
});
