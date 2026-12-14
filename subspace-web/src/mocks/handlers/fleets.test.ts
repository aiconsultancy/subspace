import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, get, send } from "@/test/mock-requests.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

const base = `/fleets/${exampleFleet.id}/access`;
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
