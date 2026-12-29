import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { setPersona } from "@/mocks/state.ts";
import { get, send } from "@/test/mock-requests.ts";

const ship = `/fleets/${exampleFleet.id}/ships/beacon`;
const diff = `${ship}/crew/lynx/diff`;

describe("crew checkout routes", () => {
  it("authorises observers and rejects people without a fleet role", async () => {
    setPersona("viewer");
    expect((await get(`${ship}/checkouts`)).status).toBe(200);
    expect((await get(`${diff}?project=portal&mode=branch`)).status).toBe(200);

    setPersona("admin");
    expect(
      (
        await send("PUT", `/fleets/${exampleFleet.id}/access/all`, {
          version: 1,
          role: null,
          pairing: false,
          providers: false,
        })
      ).status,
    ).toBe(200);
    setPersona("viewer");
    expect((await get(`${ship}/checkouts`)).status).toBe(403);
    expect((await get(`${diff}/file?project=portal&mode=branch`)).status).toBe(
      403,
    );
  });

  it("takes the Stargate registration ID instead of the captain's IRC nick", async () => {
    expect(
      (await get(`/fleets/${exampleFleet.id}/ships/example-perseus/checkouts`))
        .status,
    ).toBe(404);
  });

  it("requires a readable checkout, comparison mode and current page cursor", async () => {
    expect((await get(`${diff}?mode=branch`)).status).toBe(404);
    expect((await get(`${diff}?project=portal&mode=other`)).status).toBe(400);
    expect(
      (await get(`${diff}?project=portal&mode=branch&page=old`)).status,
    ).toBe(409);
    expect(
      (
        await get(
          `${diff}/file?project=portal&mode=branch&path=src%2Fbilling%2Fplan-changes.ts&at=old&page=plan-changes-tail`,
        )
      ).status,
    ).toBe(409);
  });
});
