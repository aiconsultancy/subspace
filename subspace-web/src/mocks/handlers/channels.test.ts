import { describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, get } from "@/test/mock-requests.ts";

import type { ChannelStatus } from "@/integrations/channels/types.ts";

interface History extends ChannelStatus {
  readonly history: readonly { readonly revision: number }[];
  readonly nextBefore: number | null;
}

const statuses = `/fleets/${exampleFleet.id}/channel-statuses`;
const status = `/fleets/${exampleFleet.id}/channel-status`;

function references(items: readonly ChannelStatus[], shipId: string | null) {
  return items
    .find((item) => item.shipId === shipId)
    ?.actions.map(({ reference }) => reference);
}

describe("mock channel statuses", () => {
  it("lists Starbase first, with every ship's requests of the reader", async () => {
    const { body } = await call<{ items: ChannelStatus[] }>(statuses);

    expect(body.items.map(({ shipId }) => shipId)).toStrictEqual([
      null,
      ships.beacon,
      ships.harbour,
      ships.compass,
      ships.anvil,
    ]);
    expect(references(body.items, null)).toStrictEqual([
      "D-00023-WEB",
      "marsh/tracker#43",
      "D-00042-PLAT",
    ]);
    expect(references(body.items, ships.beacon)).toStrictEqual([
      "D-00023-WEB",
      "D-00042-PLAT",
    ]);
  });

  it("shows another person only what is asked of them", async () => {
    setPersona("contributor");

    const { body } = await call<{ items: ChannelStatus[] }>(statuses);

    expect(references(body.items, ships.beacon)).toStrictEqual(["PLAT-12"]);
  });

  it("pages the history before the current revision", async () => {
    const first = await call<History>(`${status}?shipId=${ships.harbour}`);
    expect(first.body).toMatchObject({
      current: { revision: 24 },
      nextBefore: 4,
    });
    expect(first.body.history).toHaveLength(20);

    const next = await call<History>(
      `${status}?shipId=${ships.harbour}&before=4`,
    );

    expect(next.body.history.map(({ revision }) => revision)).toStrictEqual([
      3, 2, 1,
    ]);
    expect(next.body.nextBefore).toBeNull();
  });

  it("hides fleets the reader has no role on, and unknown ships", async () => {
    const unknownShip = await get(`${status}?shipId=${ships.skiff}`);
    expect(unknownShip.status).toBe(404);

    setPersona("contributor");

    const otherFleet = await get(
      `/fleets/${trainingFleet.id}/channel-statuses`,
    );

    expect(otherFleet.status).toBe(404);
  });
});
