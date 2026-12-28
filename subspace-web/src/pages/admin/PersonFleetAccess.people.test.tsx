import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { holdWrites } from "@/test/held-refusal.ts";
import { get, json } from "@/test/mock-requests.ts";
import { reopenPersonAccess } from "@/test/person-access.ts";
import { openFleetRole } from "@/test/person-fleets.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const grantPath = "*/api/v1/fleets/:fleetId/access/:subject";
const noOptions = { officerCode: false, pairing: false, providers: false };

describe("fleet roles of two people", () => {
  it("are both saved when the first is not answered yet", async () => {
    const release = holdWrites(grantPath);
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, confirm } = opened;
    await user.selectOptions(role, "Observer");
    await confirm();
    await user.click(drawer.getByRole("button", { name: "Done" }));

    const noor = await reopenPersonAccess(user, "Noor Haddad");

    await user.selectOptions(
      await noor.findByRole("combobox", { name: "Example fleet" }),
      "Admiral",
    );
    await user.click(noor.getByRole("button", { name: "Change" }));
    release();
    await noor.findByText("Saved as “Admiral”.");

    const { grants } = await json<FleetAccess>(
      await get(`/api/v1/fleets/${exampleFleet.id}/access`),
    );

    expect(grants).toStrictEqual(
      expect.arrayContaining([
        { ...noOptions, subject: people.rui.id, role: "observer" },
        { ...noOptions, subject: people.noor.id, role: "admiral" },
      ]),
    );
  });
});

describe("a fleet role on its way", () => {
  it("keeps its row off when the panel is opened again", async () => {
    const release = holdWrites(grantPath);
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, confirm } = opened;
    await user.selectOptions(role, "Observer");
    await confirm();
    await user.click(drawer.getByRole("button", { name: "Done" }));

    const again = await reopenPersonAccess(user, "Rui Barros");

    const second = await again.findByRole("combobox", {
      name: "Example fleet",
    });

    expect(second).toBeDisabled();
    release();
    await waitFor(() => {
      expect(second).toBeEnabled();
    });
    expect(second).toHaveValue("observer");
  });

  it("keeps its row off on Fleet access, too", async () => {
    const release = holdWrites(grantPath);
    const opened = await openFleetRole("Noor Haddad");
    const { user, drawer, role, confirm } = opened;
    await user.selectOptions(role, "Admiral");
    await confirm();
    await user.click(drawer.getByRole("link", { name: "Fleet access" }));

    const second = await screen.findByRole("combobox", { name: "Role" });

    expect(second).toBeDisabled();
    release();
    await waitFor(() => {
      expect(second).toBeEnabled();
    });
  });
});
