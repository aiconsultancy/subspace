import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { addLocalFleet, localFleet } from "@/test/local-fleet.ts";
import { mockInitiativeDetail } from "@/mocks/handlers/admin.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const local = { name: "Local fleet" };
const training = { name: "Training fleet" };
const path = `/initiatives/${initiativeIds.payments}`;

/** Gives Payments these fleets, until others are saved. */
function assign(initial: readonly string[], failRefresh = false) {
  const saved = mockInitiativeDetail(initiativeIds.payments);
  assert.isDefined(saved);

  let detail = { ...saved, fleetIds: initial };

  function change(fleetIds: readonly string[]) {
    detail = { ...detail, fleetIds, version: detail.version + 1 };
  }

  server.use(
    http.get(`*/api/v1${path}`, () =>
      failRefresh && detail.version > saved.version
        ? HttpResponse.json({ detail: "Read failed." }, { status: 503 })
        : HttpResponse.json(detail),
    ),
    http.put<never, { fleetIds: string[]; version: number }>(
      `*/api/v1${path}/fleets`,
      async ({ request }) => {
        const { fleetIds, version } = await request.json();

        if (version !== detail.version)
          return HttpResponse.json(
            { currentVersion: detail.version },
            { status: 409 },
          );

        change(fleetIds);

        return HttpResponse.json(detail);
      },
    ),
  );
}

async function openFleets() {
  await renderApp(`${path}#initiative-settings`);

  return within(await screen.findByRole("group", { name: "Assigned fleets" }));
}

describe("the fleets assigned to an initiative", () => {
  it("offers no fleet that was never set up", async () => {
    await addLocalFleet();
    const fleets = await openFleets();
    await fleets.findByRole("checkbox", training);
    expect(fleets.getAllByRole("checkbox")).toHaveLength(2);
    expect(fleets.queryByRole("checkbox", local)).toBeNull();
  });

  it("says so when there is none to offer", async () => {
    await addLocalFleet({ alone: true });
    assign([]);
    const fleets = await openFleets();
    await fleets.findByText("No fleets are available.");
    expect(fleets.queryByRole("checkbox")).toBeNull();
  });

  it("keeps one that is assigned until its removal is saved", async () => {
    await addLocalFleet();
    assign([exampleFleet.id, localFleet.id]);
    const user = userEvent.setup();
    const fleets = await openFleets();
    const save = fleets.getByRole("button", { name: "Save fleets" });

    await waitFor(() => {
      expect(fleets.getByRole("checkbox", local)).toBeEnabled();
    });
    await user.click(fleets.getByRole("checkbox", training));
    await user.click(save);

    // Nothing waits to be saved once the saved fleets are read back.
    await waitFor(() => {
      expect(fleets.getByRole("checkbox", local)).toBeEnabled();
    });
    expect(save).toBeDisabled();
    expect(fleets.getByRole("checkbox", training)).toBeChecked();
    expect(fleets.getByRole("checkbox", local)).toBeChecked();

    await user.click(fleets.getByRole("checkbox", local));
    expect(fleets.getByRole("checkbox", local)).not.toBeChecked();
    await user.click(save);
    await waitFor(() => {
      expect(fleets.queryByRole("checkbox", local)).toBeNull();
    });
    expect(fleets.getByRole("checkbox", training)).toBeChecked();
  });

  it("keeps the saved fleet assignment when the detail refresh fails", async () => {
    assign([], true);
    const user = userEvent.setup();
    const fleets = await openFleets();
    const trainingFleet = await fleets.findByRole("checkbox", training);
    const save = fleets.getByRole("button", { name: "Save fleets" });

    await waitFor(() => expect(trainingFleet).toBeEnabled());
    await user.click(trainingFleet);
    await user.click(save);

    await expect(
      screen.findByText(/Showing what was last read/u),
    ).resolves.toBeVisible();
    expect(
      fleets.getByRole("checkbox", { name: "Training fleet (primary)" }),
    ).toBeChecked();
    expect(save).toBeDisabled();
  });
});
