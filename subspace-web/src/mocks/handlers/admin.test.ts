import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { onLive, setApiMode, setPersona } from "@/mocks/state.ts";

interface Listed {
  items: { id: string; name: string; ownerId: string; version: number }[];
  nextCursor: string | null;
}

interface RosterBody {
  ownerId: string;
  version: number;
  items: { userId: string; role: string }[];
  nextCursor: string | null;
}

interface PeopleBody {
  items: {
    id: string;
    kind: string;
    initiativeMemberships: { initiativeId: string; role: string }[];
  }[];
}

const membersOf = (id: string) => `/api/v1/initiatives/${id}/members`;

describe("the administration mock", () => {
  it("lists every initiative, with owners, to an administrator", async () => {
    const { body } = await call("/api/v1/initiatives?limit=200");
    const listed = body as Listed;

    expect(listed.items.map((item) => item.name).toSorted()).toStrictEqual([
      "Mobile client",
      "Payments",
      "Platform launch",
      "Research",
    ]);
    expect(
      listed.items.find((item) => item.id === initiativeIds.payments),
    ).toMatchObject({ ownerId: people.jonas.id, version: 2 });
  });

  it("keeps a viewer to the initiatives they reach", async () => {
    setPersona("viewer");

    const { body } = await call("/api/v1/initiatives", {
      token: "mock-viewer",
    });

    expect(
      (body as Listed).items.map((item) => item.name).toSorted(),
    ).toStrictEqual(["Payments", "Platform launch"]);
  });

  it("serves the access view to administrators only, humans only", async () => {
    const { body } = await call(
      "/api/v1/users?view=initiativeAccess&limit=200",
    );

    const rows = (body as PeopleBody).items;

    expect(rows.every((row) => row.kind === "human")).toBe(true);
    expect(rows).toHaveLength(9);

    const waiting = await call(
      "/api/v1/users?view=initiativeAccess&membership=none",
    );

    expect(
      (waiting.body as PeopleBody).items.map((row) => row.id).toSorted(),
    ).toStrictEqual([people.tom.id, people.mei.id].toSorted());

    setPersona("contributor");
    await expect(
      call("/api/v1/users?view=initiativeAccess", {
        token: "mock-contributor",
      }),
    ).resolves.toMatchObject({ status: 403 });
  });

  it("pages a roster at most 200 a page, as the API", async () => {
    await expect(
      call(`${membersOf(initiativeIds.platform)}?limit=200`),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      call(`${membersOf(initiativeIds.platform)}?limit=201`),
    ).resolves.toMatchObject({ status: 400 });
  });

  it("pages a roster with cursors for one version, refusing a stale one as the API does", async () => {
    const first = await call(`${membersOf(initiativeIds.platform)}?limit=2`);
    const page = first.body as RosterBody;

    expect(page).toMatchObject({ ownerId: people.ada.id, version: 4 });
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe("4.2");

    await call(`${membersOf(initiativeIds.platform)}/${people.mei.id}`, {
      method: "PUT",
      body: { role: "viewer", version: 4 },
    });

    await expect(
      call(
        `${membersOf(initiativeIds.platform)}?cursor=${String(page.nextCursor)}`,
      ),
    ).resolves.toMatchObject({
      status: 400,
      body: { detail: "The cursor is invalid for these filters.", errors: {} },
    });
  });

  it("sends no access event for a membership change in organisation mode, as the API", async () => {
    setApiMode("organisation");

    const events: string[] = [];

    onLive((event) => {
      events.push(event.event);
    });

    await expect(
      call(`${membersOf(initiativeIds.research)}/${people.mei.id}`, {
        method: "PUT",
        body: { role: "contributor", version: 1 },
      }),
    ).resolves.toMatchObject({ status: 200, body: { version: 2 } });
    expect(events).toStrictEqual([]);
  });

  it("sends an access event only for the reader's own membership, as the API", async () => {
    const events: string[] = [];
    const research = membersOf(initiativeIds.research);

    onLive((event) => {
      events.push(event.event);
    });

    await call(`${research}/${people.mei.id}`, {
      method: "PUT",
      body: { role: "contributor", version: 1 },
    });
    expect(events).toStrictEqual([]);

    await call(`${research}/${people.ada.id}`, {
      method: "PUT",
      body: { role: "contributor", version: 2 },
    });
    expect(events).toStrictEqual(["accessChanged"]);
  });

  it("writes against the version, and answers a stale one with 409", async () => {
    const path = `${membersOf(initiativeIds.research)}/${people.mei.id}`;

    await expect(
      call(path, { method: "PUT", body: { role: "contributor", version: 1 } }),
    ).resolves.toMatchObject({
      status: 200,
      body: { version: 2, member: { role: "contributor" } },
    });

    await expect(
      call(path, { method: "PUT", body: { role: "viewer", version: 1 } }),
    ).resolves.toMatchObject({ status: 409, body: { currentVersion: 2 } });

    await expect(
      call(`${path}?version=2`, { method: "DELETE" }),
    ).resolves.toMatchObject({
      status: 200,
      body: { version: 3, member: null },
    });
  });

  it("checks the body and the person", async () => {
    const research = membersOf(initiativeIds.research);

    await expect(
      call(`${research}/${people.mei.id}`, {
        method: "PUT",
        body: { role: "owner" },
      }),
    ).resolves.toMatchObject({
      status: 400,
      body: { errors: { role: expect.any(Array), version: expect.any(Array) } },
    });
    await expect(
      call(`${research}/${people.perseus.id}`, {
        method: "PUT",
        body: { role: "viewer", version: 1 },
      }),
    ).resolves.toMatchObject({
      status: 400,
      body: { detail: "Membership requires an active organisation member." },
    });
  });

  it("keeps rosters to administrators", async () => {
    setPersona("contributor");

    await expect(
      call(membersOf(initiativeIds.platform), { token: "mock-contributor" }),
    ).resolves.toMatchObject({
      status: 403,
      body: { detail: "Initiative membership requires a human administrator." },
    });
    setPersona("admin");
    await expect(
      call(membersOf("00000000-0000-4000-8000-000000000999")),
    ).resolves.toMatchObject({ status: 404 });
  });
});
