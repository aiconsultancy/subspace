import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { changeMember, fetchRoster } from "./api.ts";

async function signedIn() {
  const services = createTestServices();

  await signInAs(services, "admin");

  return services.api;
}

/**
 * A roster that changes under every second page until `settleOn` reads. The
 * stale cursor gets the API's answer: the version is one of its filters.
 */
function conflictingRoster(counter: { firstPages: number; settleOn: number }) {
  return http.get("*/api/v1/initiatives/:id/members", ({ request }) => {
    const cursor = new URL(request.url).searchParams.get("cursor");

    if (cursor !== null)
      return HttpResponse.json(
        {
          type: "about:blank",
          title: "Bad Request",
          status: 400,
          detail: "The cursor is invalid for these filters.",
          errors: {},
        },
        {
          status: 400,
          headers: { "Content-Type": "application/problem+json" },
        },
      );

    counter.firstPages += 1;

    return HttpResponse.json({
      ownerId: people.ada.id,
      version: counter.firstPages,
      items: [
        { userId: people.rui.id, displayName: "Rui Barros", role: "viewer" },
      ],
      nextCursor: counter.firstPages < counter.settleOn ? "next" : null,
    });
  });
}

describe("the administration API", () => {
  it("reads a whole roster", async () => {
    const api = await signedIn();
    const roster = await fetchRoster(api, initiativeIds.platform);

    expect(roster).toMatchObject({
      initiativeId: initiativeIds.platform,
      ownerId: people.ada.id,
      version: 4,
    });
    expect(roster.members).toHaveLength(3);
  });

  it("starts again when the roster changes between pages", async () => {
    const api = await signedIn();
    const counter = { firstPages: 0, settleOn: 2 };

    server.use(conflictingRoster(counter));

    await expect(
      fetchRoster(api, initiativeIds.platform),
    ).resolves.toMatchObject({ version: 2 });
    expect(counter.firstPages).toBe(2);
  });

  it("gives up after starting again twice", async () => {
    const api = await signedIn();
    const counter = { firstPages: 0, settleOn: 10 };

    server.use(conflictingRoster(counter));

    await expect(
      fetchRoster(api, initiativeIds.platform),
    ).rejects.toMatchObject({ kind: "invalid" });
    expect(counter.firstPages).toBe(3);
  });

  it("sends the version with each change", async () => {
    const api = await signedIn();

    await expect(
      changeMember(api, {
        initiativeId: initiativeIds.platform,
        userId: people.mei.id,
        role: "viewer",
        version: 4,
      }),
    ).resolves.toMatchObject({ version: 5 });
    await expect(
      changeMember(api, {
        initiativeId: initiativeIds.platform,
        userId: people.mei.id,
        role: null,
        version: 4,
      }),
    ).rejects.toMatchObject({ kind: "versionConflict" });
  });
});
