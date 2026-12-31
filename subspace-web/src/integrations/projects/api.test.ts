import { http } from "msw";
import { describe, expect, it } from "vitest";

import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { progressReader } from "./api.ts";

describe("project progress", () => {
  it("rejects every waiting project when one progress batch fails", async () => {
    const services = createTestServices();
    await signInAs(services);
    let reads = 0;
    server.use(
      http.get("*/api/v1/issues/project-progress", () => {
        reads += 1;

        return problem(500, "Failed.");
      }),
    );
    const read = progressReader(services.api);
    const results = await Promise.allSettled([read("PLAT"), read("MOB")]);
    expect(results).toMatchObject([
      { status: "rejected", reason: { status: 500 } },
      { status: "rejected", reason: { status: 500 } },
    ]);
    expect(reads).toBe(1);
  });
});
