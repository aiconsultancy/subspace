import { act, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { delay, http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const closed = "You can’t see this page";

/** The rail's Work links, once the shell is up. */
async function work() {
  return within(await screen.findByRole("list", { name: "Work" }));
}

/** Takes the contributor's only fleet role away, without an event to the page. */
async function removeRole() {
  await send("PUT", `/fleets/${exampleFleet.id}/access/all`, {
    version: 1,
    role: null,
    pairing: false,
    providers: false,
  });
  await send("PUT", `/fleets/${exampleFleet.id}/access/${people.rui.id}`, {
    version: 2,
    role: null,
    pairing: false,
    providers: false,
  });
}

/** The stream reconnects once, for the projects the page watches. */
async function settled(live: { readonly watched: () => readonly string[] }) {
  await waitFor(() => {
    expect(live.watched()).not.toHaveLength(0);
  });
}

describe("who sees Channels", () => {
  it("shows the request badge without loading briefings outside Channels", async () => {
    const reads = countRequests(
      server.events,
      `/api/v1/fleets/${exampleFleet.id}/channel-statuses`,
    );

    await renderApp("/issues/mine", { persona: "contributor" });
    const rail = await work();
    await rail.findByRole("link", { name: /^Channels\s*2\s*requests$/u });
    expect(reads()).toBe(0);
  });

  it("keeps a newer channel count when returning to an earlier cached badge", async () => {
    server.use(
      http.get("*/api/v1/me/channel-request-counts", () =>
        HttpResponse.json({
          items: [{ fleetId: exampleFleet.id, count: 3 }],
        }),
      ),
    );

    const { router } = await renderApp("/issues/mine", {
      persona: "contributor",
    });

    const rail = await work();
    await rail.findByRole("link", { name: /^Channels\s*3\s*requests$/u });
    await act(async () => router.navigate({ to: "/channels/comms" }));
    await rail.findByRole("link", { name: /^Channels\s*2\s*requests$/u });
    await act(async () => router.navigate({ to: "/issues/mine" }));
    expect(
      rail.getByRole("link", { name: /^Channels\s*2\s*requests$/u }),
    ).toBeVisible();
  });

  it("shows a fleet's administrator that fleet and its requests only", async () => {
    await renderApp("/channels/comms", { persona: "contributor" });

    const rail = await work();
    await expect(
      rail.findByRole("link", { name: /^Channels\s*2\s*requests$/u }),
    ).resolves.toHaveAttribute("aria-current", "page");

    await expect(
      screen.findByRole("region", { name: "Example fleet" }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("region", { name: "Training fleet" })).toBeNull();
  });

  it("offers no way into a fleet the person only observes", async () => {
    await renderApp(`/channels/${trainingFleet.id}/starbase`, {
      persona: "contributor",
    });

    await expect(
      screen.findByRole("heading", { name: "Channel unavailable" }),
    ).resolves.toBeVisible();
  });

  it("keeps chat closed to a fleet observer who can still open Crew diffs", async () => {
    const { container } = await renderApp(
      `/channels/${exampleFleet.id}/starbase`,
      {
        persona: "viewer",
      },
    );

    await screen.findByRole("heading", { name: closed });
    const rail = await work();
    await rail.findByRole("link", { name: /^Inbox/u });
    await expect(
      rail.findByRole("link", { name: "Channels" }),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows neither the page nor the rail item before the roles are known", async () => {
    server.use(
      http.get("*/api/v1/me/fleets", async () => {
        await delay("infinite");
      }),
    );
    await renderApp("/channels/comms");

    await screen.findByText("Loading channels");
    const rail = await work();
    await rail.findByRole("link", { name: /^Inbox/u });
    expect(rail.queryByRole("link", { name: /^Channels/u })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Channels" })).toBeNull();
  });

  it("closes the open page when the person loses the role", async () => {
    const { live } = await renderLive("/channels/comms", {
      persona: "contributor",
    });

    const rail = await work();
    await rail.findByRole("link", { name: /^Channels/u });
    await settled(live);

    await removeRole();
    live.accessChanged();

    await expect(
      screen.findByRole("heading", { name: closed }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(rail.queryByRole("link", { name: /^Channels/u })).toBeNull();
    });
  });

  it("takes the rail item away within a minute when no event says the role is lost", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    try {
      await renderLive("/issues/mine", { persona: "contributor" });

      const rail = await work();
      await rail.findByRole("link", { name: /^Channels/u });
      await removeRole();
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      await waitFor(() => {
        expect(rail.queryByRole("link", { name: /^Channels/u })).toBeNull();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a fleet's statuses once for the page and the rail when a decision changes", async () => {
    const reads = countRequests(
      server.events,
      `/api/v1/fleets/${exampleFleet.id}/channel-statuses`,
    );

    const { live } = await renderLive("/channels/comms");
    const rail = await work();
    await rail.findByRole("link", { name: /^Channels\s*7/u });
    await settled(live);
    const before = reads();

    live.decisionChanged();
    await waitFor(() => {
      expect(reads()).toBe(before + 1);
    });
  });
});
