import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { resetAdminMock } from "@/mocks/handlers/admin.ts";
import { adminPeople } from "@/mocks/fixtures/admin.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import {
  changeMember,
  fetchInitiatives,
  fetchPeople,
  fetchRoster,
} from "./api.ts";

async function signedIn() {
  const services = createTestServices();

  await signInAs(services, "admin");

  return services.api;
}

/** A roster that changes under every second page until `settleOn` reads. */
function conflictingRoster(counter: { firstPages: number; settleOn: number }) {
  return http.get("*/api/v1/initiatives/:id/members", ({ request }) => {
    const cursor = new URL(request.url).searchParams.get("cursor");

    if (cursor !== null)
      return HttpResponse.json(
        {
          type: "about:blank",
          title: "Conflict",
          status: 409,
          detail: "Changed.",
          currentVersion: counter.firstPages + 1,
        },
        {
          status: 409,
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
  beforeEach(() => {
    resetAdminMock();
  });

  it("reads every initiative", async () => {
    const api = await signedIn();

    await expect(fetchInitiatives(api)).resolves.toHaveLength(4);
  });

  it("reads people with their access, leaving out agents", async () => {
    const api = await signedIn();
    const rows = await fetchPeople(api, true);

    expect(rows.map((row) => row.kind)).not.toContain("agent");
    expect(rows.find((row) => row.id === adminPeople.jonas.id)).toMatchObject({
      ownedInitiativeIds: expect.arrayContaining([initiativeIds.mobile]),
    });
  });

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
    ).rejects.toMatchObject({ kind: "versionConflict" });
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
