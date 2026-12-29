import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it } from "vitest";

import { trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import {
  applyMockInitiativeEdit,
  mockInitiativeDetail,
} from "@/mocks/handlers/admin.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

describe("initiative settings on reconnect", () => {
  it("requires reviewing a fleet draft when reconnect finds a newer version", async () => {
    const user = userEvent.setup();
    const id = initiativeIds.payments;
    const path = `/initiatives/${id}`;
    let puts = 0;
    server.use(
      http.put(`*/api/v1${path}/fleets`, () => {
        puts += 1;
      }),
    );

    const { live, services } = await renderLive(`${path}#initiative-settings`);

    const fleet = await screen.findByRole("checkbox", {
      name: "Training fleet",
    });

    await waitFor(() => expect(fleet).toBeEnabled());
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));
    await user.click(fleet);
    const save = screen.getByRole("button", { name: "Save fleets" });
    expect(save).toBeEnabled();

    applyMockInitiativeEdit(id, { description: "Updated elsewhere." });
    act(() => live.reconnect());

    const review = await screen.findByRole("button", {
      name: "Review latest version",
    });

    expect(fleet).toBeChecked();
    expect(save).toBeDisabled();
    await user.click(review);
    expect(save).toBeEnabled();
    expect(puts).toBe(0);
  });

  it("refreshes fleets, the repository catalogue and project rows on reconnect", async () => {
    const id = initiativeIds.platform;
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
    const projectRows = within(await screen.findByRole("table"));
    await projectRows.findByRole("link", { name: "Platform API" });
    fleetIds = [trainingFleet.id];
    const platformProject = projects.find(({ key }) => key === "PLAT");
    assert.isDefined(platformProject);
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({
          items: [
            { ...platformProject, name: "Platform services" },
            ...projects.filter(({ key }) => key !== "PLAT"),
          ],
          nextCursor: null,
        }),
      ),
    );

    const before = mockInitiativeDetail(id);
    assert.isDefined(before);

    const saved = await services.api.client.PUT(
      "/api/v1/initiatives/{id}/repositories",
      {
        params: { path: { id } },
        body: {
          version: before.version,
          repository: "example/tools",
          fleetCheckoutEnabled: true,
        },
      },
    );

    expect(saved.response.status).toBe(200);
    act(() => live.reconnect());
    await expect(
      screen.findByRole("checkbox", { name: "Training fleet (primary)" }),
    ).resolves.toBeChecked();
    await expect(
      projectRows.findByRole("link", { name: "Platform services" }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("checkbox", {
        name: "Fleet checkout for example/tools",
      }),
    ).resolves.toBeChecked();
  });
});
