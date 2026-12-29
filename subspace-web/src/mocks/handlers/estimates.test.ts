import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

const path = "/projects/PLAT/estimate-scale";
const update = { version: 1, scale: "exponential" };

describe("estimate scale changes", () => {
  it("rounds ties upwards, preserves stored estimates when disabled and rejects a stale version", async () => {
    await expect(
      call(`${path}/preview?scale=exponential`),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        issuesWithEstimate: 1,
        mappings: [{ from: 3, to: 4, issues: 1 }],
      },
    });
    await expect(
      call(path, { method: "PUT", body: update }),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        changes: { issuesMapped: 1 },
        project: { version: 2, estimateScale: "exponential" },
      },
    });
    expect(
      (await send("PUT", path, { version: 1, scale: "linear" })).status,
    ).toBe(409);
    expect(
      (await send("PUT", path, { version: 2, scale: "notUsed" })).status,
    ).toBe(200);
    await expect(call("/issues/PLAT-9")).resolves.toMatchObject({
      body: { estimate: 4 },
    });
  });

  it("refuses unknown scales, archived projects and unauthorised writers", async () => {
    expect((await call(`${path}/preview?scale=unknown`)).status).toBe(400);
    expect(
      (await send("PUT", path.replace("PLAT", "LEG"), update)).status,
    ).toBe(409);
    setPersona("viewer");
    expect((await send("PUT", path, update)).status).toBe(403);
  });
});
