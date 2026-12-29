import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it } from "vitest";

import { trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { mockInitiativeDetail } from "@/mocks/handlers/admin.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

describe("initiative settings on reconnect", () => {
  it("refreshes fleet assignments and the repository catalogue on reconnect", async () => {
    const id = initiativeIds.payments;
    const path = `/initiatives/${id}`;
    let fleetIds: string[] = [];
    server.use(
      http.get(`*/api/v1${path}`, () =>
        HttpResponse.json({ ...mockInitiativeDetail(id), fleetIds }),
      ),
    );

    const { live, services } = await renderLive(`${path}#initiative-settings`);

    const fleet = await screen.findByRole("checkbox", {
      name: "Training fleet",
    });

    await waitFor(() => expect(fleet).toBeEnabled());
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));
    expect(fleet).not.toBeChecked();
    fleetIds = [trainingFleet.id];

    const before = mockInitiativeDetail(id);
    assert.isDefined(before);

    const saved = await call(`${path}/repositories`, {
      method: "PUT",
      body: {
        version: before.version,
        repository: "example/tools",
        fleetCheckoutEnabled: true,
      },
    });

    expect(saved.status).toBe(200);
    act(() => live.reconnect());
    await expect(
      screen.findByRole("checkbox", { name: "Training fleet (primary)" }),
    ).resolves.toBeChecked();
    await expect(
      screen.findByRole("checkbox", {
        name: "Fleet checkout for example/tools",
      }),
    ).resolves.toBeChecked();
  });
});
