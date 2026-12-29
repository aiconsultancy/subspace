import { describe, expect, it } from "vitest";

import { cyclesByProject } from "@/mocks/fixtures/cycles.ts";
import { onLive, setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

const path = "/projects/PLAT/cycle-settings";

const body = {
  enabled: true,
  version: 1,
  lengthWeeks: 8,
  startDay: "sunday",
  cyclesAhead: 4,
  carryOver: false,
};

describe("cycle settings", () => {
  it.each([
    { lengthWeeks: 0 },
    { lengthWeeks: 1.5 },
    { lengthWeeks: 9 },
    { startDay: "2026-02-31" },
    { startDay: "monday " },
    { cyclesAhead: 0 },
    { cyclesAhead: 5 },
    { carryOver: "false" },
    { enabled: 1 },
    { version: 0 },
  ])(
    "rejects invalid values %j without changing the project",
    async (patch) => {
      expect((await send("PUT", path, { ...body, ...patch })).status).toBe(400);
      expect((await call("/projects/PLAT")).body).toMatchObject({ version: 1 });
    },
  );

  it("checks visibility, archive state and lead rights before exposing conflicts", async () => {
    expect(
      (await send("PUT", "/projects/LEG/cycle-settings", body)).status,
    ).toBe(409);
    setPersona("viewer");
    expect(
      (await send("PUT", "/projects/MOB/cycle-settings", body)).status,
    ).toBe(404);
    setPersona("contributor");
    expect((await send("PUT", path, { ...body, version: 4 })).status).toBe(403);
    expect(
      (await send("PUT", "/projects/MOB/cycle-settings", body)).status,
    ).toBe(200);
  });

  it("returns schedule changes and keeps the version stable on a no-op", async () => {
    const method = "PUT";
    await expect(call(path, { method, body })).resolves.toMatchObject({
      status: 200,
      body: { project: { version: 2 } },
    });
    await expect(call(path, { method, body })).resolves.toMatchObject({
      status: 409,
      body: { currentVersion: 2 },
    });
    await expect(
      call(path, { method, body: { ...body, version: 2 } }),
    ).resolves.toMatchObject({
      body: {
        project: { version: 2 },
        changes: { cyclesCreated: 0, cyclesRemoved: 0, cyclesRedated: 0 },
      },
    });
    await expect(
      call(path, {
        method,
        body: { ...body, version: 2, lengthWeeks: 1, cyclesAhead: 1 },
      }),
    ).resolves.toMatchObject({
      body: {
        project: { version: 3 },
        changes: { cyclesRemoved: 3, cyclesRedated: 1 },
      },
    });
  });

  it("releases the open issues once when cycles are turned off", async () => {
    const method = "PUT";
    const settings = "/projects/WEB/cycle-settings";
    const off = { ...body, enabled: false };

    // Five open issues in the current cycle, and the three in the next one.
    await expect(call(settings, { method, body: off })).resolves.toMatchObject({
      body: { changes: { cyclesRemoved: 1, issuesReleased: 8 } },
    });
    await expect(call("/issues/WEB-3")).resolves.toMatchObject({
      body: { cycle: null },
    });
    await expect(call("/issues/WEB-5")).resolves.toMatchObject({
      body: { cycle: { number: 2 } },
    });
    await expect(
      call(settings, { method, body: { ...off, version: 2 } }),
    ).resolves.toMatchObject({ body: { changes: { issuesReleased: 0 } } });
  });

  it("tells the history and the open pages about each released issue", async () => {
    const events: { event: string; data: unknown }[] = [];

    onLive((event) => {
      events.push(event);
    });

    const before = await call<{ version: number }>("/issues/WEB-3");

    await call("/projects/WEB/cycle-settings", {
      method: "PUT",
      body: { ...body, enabled: false },
    });

    await expect(call("/issues/WEB-3")).resolves.toMatchObject({
      body: { version: before.body.version + 1 },
    });
    await expect(call("/issues/WEB-3/activity")).resolves.toMatchObject({
      body: {
        items: expect.arrayContaining([
          expect.objectContaining({
            kind: "issue.changed",
            data: {
              fields: ["cycleId"],
              previousCycleId: cyclesByProject["WEB"]?.[1]?.id,
              cycleId: null,
            },
          }),
        ]),
      },
    });

    const changes = events.filter(({ event }) => event === "issueChanged");

    expect(changes).toHaveLength(8);
    expect(changes).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({ identifier: "WEB-3" }),
      }),
    );
  });
});
