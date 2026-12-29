import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { onLive, setPersona } from "@/mocks/state.ts";
import { call, get, send } from "@/test/mock-requests.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const base = `/fleets/${exampleFleet.id}/access`;
const none = { role: null, pairing: false, providers: false };
const direct = { version: 1, role: "admiral", pairing: false, providers: true };

describe("mock fleet access", () => {
  it("paginates the organisation's fleet directory", async () => {
    const result = await call<{ items: { id: string }[]; nextCursor: string }>(
      "/fleets?limit=1",
    );

    expect(result.body.items).toMatchObject([{ id: exampleFleet.id }]);
    expect(result.body.nextCursor).toBe("1");
    const invalid = await get("/fleets?limit=201");
    expect(invalid.status).toBe(400);
  });

  it("sends each initiative with its first fleet, as the directory lists it", async () => {
    const directory = await call<{ items: { id: string }[] }>("/fleets");

    const { body } = await call<{
      items: { fleetId: string; fleet: unknown; fleetIds: string[] }[];
    }>("/me/initiatives");

    expect(body.items.map(({ fleetId }) => fleetId)).toStrictEqual(
      body.items.map(({ fleetIds }) => fleetIds[0]),
    );
    expect(body.items.map(({ fleet }) => fleet)).toStrictEqual(
      body.items.map(({ fleetId }) =>
        directory.body.items.find(({ id }) => id === fleetId),
      ),
    );
  });

  it.each([
    ["admin", ["fleetAdmin", "fleetAdmin"]],
    ["contributor", ["fleetAdmin"]],
    ["viewer", ["observer"]],
  ] as const)("lists the %s's own fleets and roles", async (persona, roles) => {
    setPersona(persona);

    const { body } = await call<{ items: { role: string }[] }>("/me/fleets");
    expect(body.items.map(({ role }) => role)).toStrictEqual(roles);
  });

  it("tells the reader of a change to their own access only, as the API", async () => {
    const events: string[] = [];

    onLive((event) => {
      events.push(event.event);
    });

    await send("PUT", `${base}/${people.noor.id}`, direct);
    expect(events).toStrictEqual([]);
    await send("PUT", `${base}/all`, { ...none, version: 2 });
    expect(events).toStrictEqual(["accessChanged"]);
  });

  it("returns only effective access to an observer and refuses their writes", async () => {
    setPersona("viewer");
    const result = await call<FleetAccess>(base);
    expect(result.body).toMatchObject({
      role: "observer",
      canManage: false,
      grants: [],
      people: [],
    });
    const write = await send("PUT", `${base}/${people.noor.id}`, direct);
    expect(write.status).toBe(403);
    const missing = await get("/fleets/unregistered/access");
    expect(missing.status).toBe(404);
  });

  it("preserves omitted OfficerCode on eligible updates and clears it on downgrade", async () => {
    const path = `${base}/${people.rui.id}`;

    const update = await call<FleetAccess>(path, {
      method: "PUT",
      body: direct,
    });

    expect(update.body.grants).toContainEqual(
      expect.objectContaining({ subject: people.rui.id, officerCode: true }),
    );

    const observer = {
      ...direct,
      role: "observer",
      providers: false,
      version: 2,
    };

    const invalid = await send("PUT", path, { ...observer, officerCode: true });
    expect(invalid.status).toBe(400);

    const result = await call<FleetAccess>(path, {
      method: "PUT",
      body: observer,
    });

    expect(result.body.grants).toContainEqual(
      expect.objectContaining({ subject: people.rui.id, officerCode: false }),
    );
  });

  it("rejects ineligible grants and detects a stale version", async () => {
    const group = await send("PUT", `${base}/all`, direct);
    expect(group.status).toBe(400);
    const agent = await send("PUT", `${base}/${people.lynx.id}`, direct);
    expect(agent.status).toBe(404);
    const path = `${base}/${people.noor.id}`;
    const valid = await send("PUT", path, direct);
    expect(valid.status).toBe(200);
    const conflict = await call(path, { method: "PUT", body: direct });
    expect(conflict).toMatchObject({
      status: 409,
      body: { currentVersion: 2 },
    });
  });
});
