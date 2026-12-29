import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { assert, describe, expect, it } from "vitest";

import {
  exampleFleet,
  listedFleets,
  trainingFleet,
} from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { mockInitiativeDetail } from "@/mocks/handlers/admin.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

describe("initiative settings on reconnect", () => {
  it("requires reviewing a fleet draft when reconnect finds a newer version", async () => {
    const user = userEvent.setup();
    const id = initiativeIds.payments;
    const path = `/initiatives/${id}`;
    const before = mockInitiativeDetail(id);
    assert.isDefined(before);
    let detail = before;
    const puts: unknown[] = [];
    server.use(
      http.get(`*/api/v1${path}`, () => HttpResponse.json(detail)),
      http.put<never, { fleetIds: string[]; version: number }>(
        `*/api/v1${path}/fleets`,
        async ({ request }) => {
          const body = await request.json();
          puts.push(body);
          detail = {
            ...detail,
            fleetIds: body.fleetIds,
            version: detail.version + 1,
          };

          return HttpResponse.json(detail);
        },
      ),
    );

    const { live, services } = await renderLive(`${path}#initiative-settings`);

    const fleet = await screen.findByRole("checkbox", {
      name: "Training fleet",
    });

    await waitFor(() => expect(fleet).toBeEnabled());
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));
    await user.click(fleet);
    await user.click(screen.getByRole("checkbox", { name: "Example fleet" }));
    const save = screen.getByRole("button", { name: "Save fleets" });
    expect(save).toBeEnabled();

    detail = {
      ...detail,
      fleetIds: [exampleFleet.id, "00000000-0000-4000-8000-000000000099"],
      version: before.version + 1,
    };
    act(() => live.reconnect());

    const review = await screen.findByRole("button", {
      name: "Review latest version",
    });

    const current = within(
      screen.getByRole("list", { name: "Currently assigned fleets" }),
    );

    expect(
      current.getAllByRole("listitem").map((item) => item.textContent),
    ).toStrictEqual(["Example fleet", "Unavailable fleet"]);
    expect(save).toBeDisabled();
    expect(puts).toStrictEqual([]);
    await user.click(review);
    await user.click(save);
    await waitFor(() =>
      expect(puts).toStrictEqual([
        {
          fleetIds: [trainingFleet.id, exampleFleet.id],
          version: before.version + 1,
        },
      ]),
    );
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

    const newFleet = {
      ...trainingFleet,
      id: "00000000-0000-4000-8000-000000000098",
      name: "Survey fleet",
    };

    const platformProject = projects.find(({ key }) => key === "PLAT");
    assert.isDefined(platformProject);
    server.use(
      http.get("*/api/v1/fleets", () =>
        HttpResponse.json({
          items: [...listedFleets(), newFleet],
          nextCursor: null,
        }),
      ),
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
    await screen.findByRole("checkbox", { name: "Survey fleet" });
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
