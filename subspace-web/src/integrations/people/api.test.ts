import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { createTestServices, signInAs } from "@/test/services.ts";
import { server } from "@/test/msw-server.ts";

import {
  fetchPendingAccess,
  fetchUserBatch,
  pendingAccessPageSize,
} from "./api.ts";

import type { Page } from "@/lib/api/pages.ts";

describe("fetchPendingAccess", () => {
  it("reads the people in no initiative", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");

    const pending = await fetchPendingAccess(services.api, people.ada.id);

    expect(pending.people.map(({ displayName }) => displayName)).toStrictEqual([
      "Mei Lin",
      "Tom Okafor",
    ]);
    expect(pending.more).toBe(false);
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
    ).resolves.toStrictEqual({ people: others, more: true });
  });
});

describe("fetchUserBatch", () => {
  it("reads past the first page, so no one is cut off at 200", async () => {
    const services = createTestServices();
    const cursors: (string | null)[] = [];

    const pages = new Map<string | null, Page<{ readonly id: string }>>([
      [null, { items: [{ id: "first" }], nextCursor: "200" }],
      ["200", { items: [{ id: "second" }], nextCursor: null }],
    ]);

    server.use(
      http.get("*/api/v1/users", ({ request }) => {
        const cursor = new URL(request.url).searchParams.get("cursor");

        cursors.push(cursor);

        return HttpResponse.json(pages.get(cursor));
      }),
    );
    await signInAs(services, "admin");

    const { items } = await fetchUserBatch(services.api, {});

    expect(items.map((user) => user.id)).toStrictEqual(["first", "second"]);
    expect(cursors).toStrictEqual([null, "200"]);
  });
});
