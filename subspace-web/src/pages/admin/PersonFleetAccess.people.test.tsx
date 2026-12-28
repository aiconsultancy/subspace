import { screen, within } from "@testing-library/react";
import { http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { get, json } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { openFleetRole } from "@/test/person-fleets.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const grantPath = "*/api/v1/fleets/:fleetId/access/:subject";
const noOptions = { officerCode: false, pairing: false, providers: false };

describe("fleet roles of two people", () => {
  it("are both saved when the first is not answered yet", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();

    onTestFinished(() => {
      release();
    });
    server.use(
      http.put(grantPath, async () => {
        await held;
      }),
    );

    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, confirm } = opened;
    await user.selectOptions(role, "Observer");
    await confirm();
    await user.click(drawer.getByRole("button", { name: "Done" }));
    await user.click(
      await screen.findByRole("button", {
        name: "Change access for Noor Haddad",
      }),
    );

    const noor = within(
      await screen.findByRole("dialog", { name: /Noor Haddad/u }),
    );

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
