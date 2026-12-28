import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf } from "@/test/channels.ts";
import { asks } from "@/test/fleet-requests.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { useFleetRequests } from "./use-fleet-requests.ts";

const nothingLeft = new Map<string, number>();

describe("useFleetRequests", () => {
  // The menu's entry reads them again too, but it can load after the page.
  it("reads the requests again after a live event without the menu", async () => {
    asks(exampleFleet.id, null, [requestOf({ id: "before" })]);
    asks(trainingFleet.id, null, []);

    const live = liveTestTransport();
    const services = createTestServices({ transport: live.transport });

    await signInAs(services);
    services.live.watch(["PLAT"]);
    services.live.start();

    const { result } = renderHook(() => useFleetRequests(nothingLeft), {
      wrapper: ({ children }) => (
        <AppProviders services={services}>{children}</AppProviders>
      ),
    });

    await waitFor(() => {
      expect([...result.current.requests.keys()]).toStrictEqual(["before"]);
      expect(live.watched()).toContain("PLAT");
    });

    asks(exampleFleet.id, null, [requestOf({ id: "after" })]);
    act(() => {
      live.decisionChanged();
    });

    await waitFor(() => {
      expect([...result.current.requests.keys()]).toStrictEqual(["after"]);
    });
    services.live.stop();
  });
});
