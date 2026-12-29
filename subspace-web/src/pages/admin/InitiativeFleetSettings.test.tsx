import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { addLocalFleet, localFleet } from "@/test/local-fleet.ts";
import { get, json } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const local = { name: "Local fleet" };
const training = { name: "Training fleet" };

/** Gives every initiative these fleets, until others are saved. */
async function assign(initial: readonly string[]) {
  const list = await json<{ items: object[] }>(await get("/initiatives"));
  let fleetIds = initial;

  server.use(
    http.get("*/api/v1/initiatives", () =>
      HttpResponse.json({
        ...list,
        items: list.items.map((item) => ({ ...item, fleetIds })),
      }),
    ),
    http.put<never, { fleetIds: string[] }>(
      "*/api/v1/initiatives/:id/fleets",
      async ({ request }) => {
        ({ fleetIds } = await request.json());

        return HttpResponse.json({});
      },
    ),
  );
}

async function openFleets() {
  await renderApp(`/initiatives/${initiativeIds.payments}#initiative-settings`);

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
    await assign([]);
    const fleets = await openFleets();
    await fleets.findByText("No fleets are available.");
    expect(fleets.queryByRole("checkbox")).toBeNull();
  });

  it("keeps one that is assigned until its removal is saved", async () => {
    await addLocalFleet();
    await assign([exampleFleet.id, localFleet.id]);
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
});
