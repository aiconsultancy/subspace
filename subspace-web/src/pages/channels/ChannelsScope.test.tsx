import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { readableInitiatives } from "@/mocks/handlers/admin.ts";
import {
  channelPath,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

const scopeKey = `subspace.initiative.${people.ada.id}`;

function addArchivedGrandchild() {
  server.use(
    http.get("*/api/v1/initiatives", ({ request }) => {
      const items = readableInitiatives();
      const payments = items.find(({ id }) => id === initiativeIds.payments);

      const includeArchived =
        new URL(request.url).searchParams.get("includeArchived") === "true";

      if (!includeArchived || !payments)
        return HttpResponse.json({ items, nextCursor: null });

      const archived = {
        ...payments,
        id: "00000000-0000-4000-8000-000000000105",
        name: "Payment reporting",
        parentId: payments.id,
        archived: true,
        path: [
          ...payments.path,
          { id: payments.id, name: payments.name, archived: false },
        ],
        effectiveFleetIds: [trainingFleet.id],
      };

      return HttpResponse.json({
        items: [...items, archived],
        nextCursor: null,
      });
    }),
  );
}

describe("initiative scope in Channels", () => {
  it("includes every channel of a fleet linked only through an archived grandchild", async () => {
    localStorage.setItem(scopeKey, initiativeIds.platform);
    addArchivedGrandchild();
    const { container } = await openChannels("/channels/comms");

    const training = within(
      await main().findByRole("region", { name: "Training fleet" }),
    );

    for (const name of [/^starbase\b/u, /^command\b/u, /^Skiff\b/u])
      expect(training.getByRole("link", { name })).toBeVisible();
    expect(main().getByRole("region", { name: "Example fleet" })).toBeVisible();
    await screen.findByRole("button", { name: "Platform launch" });
    expect(
      screen.queryByRole("button", { name: "Payment reporting" }),
    ).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("uses a legacy Channels bookmark only before a scope is saved", async () => {
    const { router } = await openChannels(
      `/channels?initiative=${initiativeIds.mobile}`,
    );

    await main().findByRole("region", { name: "Training fleet" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/channels/${trainingFleet.id}/starbase`,
      );
    });
    expect(router.state.location.search).toMatchObject({
      initiative: initiativeIds.mobile,
    });
    expect(main().queryByRole("region", { name: "Example fleet" })).toBeNull();
    expect(localStorage.getItem(scopeKey)).toBeNull();

    await userEvent.click(
      await screen.findByRole("button", { name: "All initiatives" }),
    );
    await main().findByRole("region", { name: "Example fleet" });
    expect(router.state.location.search).toMatchObject({
      initiative: initiativeIds.mobile,
    });
  });

  it("opens a cold channel link outside the saved scope without changing it", async () => {
    localStorage.setItem(scopeKey, initiativeIds.mobile);
    await openChannels(
      `${channelPath(ships.beacon)}?initiative=${initiativeIds.platform}`,
    );
    await findHeadline("Rotate agent API tokens every 30 days");
    await main().findByText("Outside Mobile client.");
    expect(
      main().getByRole("region", { name: "Training fleet" }),
    ).toBeVisible();
    expect(main().queryByRole("region", { name: "Example fleet" })).toBeNull();
    expect(localStorage.getItem(scopeKey)).toBe(initiativeIds.mobile);
  });
});
