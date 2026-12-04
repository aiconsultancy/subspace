import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { createTestServices, signInAs } from "@/test/services.ts";
import { server } from "@/test/msw-server.ts";

import { fetchPendingAccess, pendingAccessPageSize } from "./api.ts";

describe("fetchPendingAccess", () => {
  it("counts the people in no initiative", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");

    await expect(
      fetchPendingAccess(services.api, people.ada.id),
    ).resolves.toStrictEqual({ count: 2, more: false });
  });

  it("leaves out yourself and marks a full page as more", async () => {
    const services = createTestServices();
    const self = { id: "self" };

    const others = Array.from(
      { length: pendingAccessPageSize - 1 },
      (_, index) => ({
        id: `person-${index}`,
      }),
    );

    server.use(
      http.get("*/api/v1/users", () =>
        HttpResponse.json({ items: [self, ...others], nextCursor: "50" }),
      ),
    );
    await signInAs(services, "admin");

    await expect(
      fetchPendingAccess(services.api, "self"),
    ).resolves.toStrictEqual({ count: pendingAccessPageSize - 1, more: true });
  });
});
