import { notifyManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeAll, describe, expect, it } from "vitest";

import { crewReads } from "@/integrations/fleets/read-keys.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { loadSearch, openSearch, searchRows } from "@/test/search.ts";

import type { QueryClient } from "@tanstack/react-query";

const probe = (captain: string) =>
  `*/api/v1/fleets/${exampleFleet.id}/ships/${captain}/checkouts`;

const unavailable = (captain = ":captain") =>
  http.get(probe(captain), () => problem(503, "Crew changes are unavailable."));

const channelsLink = () =>
  within(screen.getByRole("list", { name: "Work" })).queryByRole("link", {
    name: "Channels",
  });

async function refreshProbe(queryClient: QueryClient) {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: [...crewReads, "fleet"] });
    const { promise, resolve } = Promise.withResolvers<void>();

    notifyManager.schedule(resolve);
    await promise;
  });
}

describe("Channels for observers", () => {
  beforeAll(async () => loadSearch("/channels"), 60_000);

  it("offers Channels only after a successful probe and retains it through an outage", async () => {
    server.use(unavailable());
    const { services } = await renderApp("/channels", { persona: "viewer" });

    await screen.findByRole("heading", { name: "You can’t see this page" });
    expect(channelsLink()).toBeNull();
    const { user } = await openSearch();

    expect(searchRows("Go to")).not.toContain("Channels");

    server.use(
      http.get(probe("anvil"), () =>
        HttpResponse.json({ items: [], partial: false }),
      ),
    );
    await refreshProbe(services.queryClient);
    await screen.findByRole("option", { name: "Channels" });

    server.use(unavailable());
    await refreshProbe(services.queryClient);
    expect(screen.getByRole("option", { name: "Channels" })).toBeVisible();
    await user.keyboard("{Escape}");
    await expect(
      screen.findByRole("button", { name: "Beacon" }),
    ).resolves.toBeVisible();
    expect(channelsLink()).toBeVisible();
  });

  it("finds another readable ship when the first ship is unavailable", async () => {
    server.use(unavailable("anvil"));
    await renderApp("/channels", { persona: "viewer" });

    await expect(
      screen.findByRole("button", { name: "Beacon" }),
    ).resolves.toBeVisible();
    expect(channelsLink()).toBeVisible();
    await openSearch();
    await expect(
      screen.findByRole("option", { name: "Channels" }),
    ).resolves.toBeVisible();
  });

  it("withdraws a confirmed fleet on a refusal and keeps it hidden through an outage", async () => {
    const { services } = await renderApp("/channels", { persona: "viewer" });

    await screen.findByRole("button", { name: "Beacon" });
    expect(channelsLink()).toBeVisible();

    server.use(
      http.get(probe("anvil"), () =>
        problem(403, "This account cannot access the fleet service."),
      ),
    );
    await refreshProbe(services.queryClient);
    await screen.findByRole("heading", { name: "You can’t see this page" });
    expect(channelsLink()).toBeNull();

    server.use(unavailable());
    await refreshProbe(services.queryClient);
    expect(channelsLink()).toBeNull();
    expect(screen.queryByRole("button", { name: "Beacon" })).toBeNull();
  });
});
