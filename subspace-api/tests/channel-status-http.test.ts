import { updateEvents } from "./decision-collaboration-fixture";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { agentKey, agentToken } from "./certificates";
import { entraTenant, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

test("the signed status contract supports a fleet and its ships on the main listener", async () => {
  const database = await isolatedSqliteDatabase();
  const audience = "https://api.example.com";
  let server: Awaited<ReturnType<typeof startApi>> | undefined;
  try {
    const tenant = await entraTenant();
    const adminRole = "Subspace.Admin";
    server = await startApi(
      undefined,
      {
        ...tenant.env,
        NODE_ENV: "production",
        DATABASE_BACKEND: "sqlite",
        SQLITE_DATABASE_PATH: database.path,
        ENTRA_ADMIN_ROLE: adminRole,
        AGENT_TOKEN_AUDIENCE: audience,
      },
      tenant.fetchRemote,
    );
    const api = server;
    const human = await tenant.sign(crypto.randomUUID(), { roles: [adminRole] });
    const fleet = await api.call("/api/v1/fleets", human, "POST", {
      name: "Example fleet",
      slug: "example",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    async function officer(name: string, ship?: string) {
      const rank = ship ? "captain" : "rearAdmiral";
      const registration = await api.call("/api/v1/agents", human, "POST", {
        name,
        rank,
        fleet: "example",
        ship,
        defaultModel: "example-model",
        serviceTokenClientId: crypto.randomUUID(),
      });
      expect(registration.status).toBe(201);
      const { userId } = (await registration.json()) as { userId: string };
      const key = agentKey("ed25519");
      const credential = await api.call(`/api/v1/agents/${userId}/credentials`, human, "POST", {
        certificate: key.certificate,
        scopes: ["api"],
      });
      expect(credential.status).toBe(201);
      const me = await api.call("/api/v1/me", await agentToken(key, audience));
      const identity = (await me.json()) as { fleetId: string };
      expect(identity).toMatchObject({ kind: "agent", agentRank: rank });
      const path = `/api/v1/fleets/${identity.fleetId}/channel-status`;
      return {
        path,
        read: async (shipId: string) =>
          api.call(`${path}?shipId=${shipId}`, await agentToken(key, audience)),
        check: async (body: object) =>
          api.call(`${path}/reconcile`, await agentToken(key, audience), "POST", body),
      };
    }
    const lead = await officer("Osprey");
    const { path } = lead;
    const payload = { intervalMinutes: 240 };
    expect((await api.call(`${path}/reconcile`, human, "POST", payload)).status).toBe(403);
    expect((await lead.check({ ...payload, headline: "Unsupported input" })).status).toBe(400);
    const stream = updateEvents(await api.call("/api/v1/updates?badges=true", human));
    try {
      expect(await stream.next()).toEqual({ event: "ready", data: { badges: true } });
      expect(await (await lead.check(payload)).json()).toMatchObject({
        revision: 1,
        changed: true,
      });
      expect(await stream.next()).toEqual({
        event: "channelStatusChanged",
        data: { fleetId: path.split("/")[4], count: 0 },
      });
    } finally {
      await stream.close();
    }

    const captain = await officer("Raven", "Bridge");
    expect(await (await captain.check({})).json()).toMatchObject({
      revision: 1,
      changed: true,
      nextDueAt: null,
    });
    expect(await (await captain.check({})).json()).toMatchObject({ revision: 1, changed: false });
    expect((await api.call(path, human)).status).toBe(200);
    expect((await api.call(`${path}es`, human)).status).toBe(200);
    const member = await tenant.sign(crypto.randomUUID(), { roles: [] });
    expect((await api.call(path, member)).status).toBe(404);
    expect((await api.call(`${path}es`, member)).status).toBe(404);
    const db = new Database(database.path);
    try {
      db.run(
        "INSERT INTO fleet_access (fleet_id, all_members_observer) SELECT id, true FROM fleets",
      );
    } finally {
      db.close();
    }
    const batch = await api.call(`${path}es`, human);
    const { items } = (await batch.json()) as { items: { shipId: string | null }[] };
    expect(items).toHaveLength(2);
    const ship = items.find((row) => row.shipId)?.shipId;
    expect(ship).toBeTruthy();
    expect(await (await api.call(`${path}?shipId=${ship}`, human)).json()).toMatchObject({
      current: null,
      confirmed: false,
    });
    expect(await (await captain.check({})).json()).toMatchObject({ revision: 2, changed: true });
    const view = await api.call(`${path}?shipId=${ship}&before=1`, human);
    const humanView = await view.json();
    expect(humanView).not.toHaveProperty("audienceVersion");
    expect(humanView).toMatchObject({
      shipId: ship,
      enabled: true,
      current: { revision: 2, generated: true },
      confirmed: false,
      baseRevision: null,
      issueReferences: [],
      history: [],
      nextBefore: null,
    });
    const first = humanView as { checkedAt: string; current: { updatedAt: string } };
    expect(first.checkedAt).toBe(first.current.updatedAt);
    expect(await (await captain.check({})).json()).toMatchObject({ revision: 2, changed: false });
    const after = (await (await api.call(`${path}?shipId=${ship}`, human)).json()) as typeof first;
    expect(after.current).toEqual(first.current);
    expect(Date.parse(after.checkedAt)).toBeGreaterThan(Date.parse(first.checkedAt));
    expect(await (await api.call(`${path}es`, human)).json()).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ shipId: ship, checkedAt: after.checkedAt }),
      ]),
    });
    const officerView = (await (await captain.read(ship!)).json()) as {
      audienceVersion: string;
      workVersion: string;
    };
    expect(officerView.audienceVersion).toBeString();
    const briefing = {
      audienceVersion: officerView.audienceVersion,
      workVersion: officerView.workVersion,
      baseRevision: 2,
      headline: "Ready for review.",
      body: "All checks passed.",
      nextStep: "Open the change.",
      confirmed: true,
      issueReferences: [],
    };
    expect((await captain.check({ briefing: { ...briefing, shipId: ship } })).status).toBe(400);
    expect((await captain.check({ briefing, beginTurn: true })).status).toBe(400);
    expect(
      (await captain.check({ briefing: { ...briefing, audienceVersion: "other" } })).status,
    ).toBe(409);
    expect((await captain.check({ briefing })).status).toBe(200);
    expect(await (await api.call(`${path}?shipId=${ship}`, human)).json()).toMatchObject({
      baseRevision: null,
      current: { headline: briefing.headline, generated: false },
      confirmed: true,
    });
    const start = {
      beginTurn: true,
      operationId: crypto.randomUUID(),
      baseRevision: 3,
      workVersion: ((await (await captain.read(ship!)).json()) as typeof officerView).workVersion,
      audienceVersion: officerView.audienceVersion,
    };
    expect((await captain.check({ ...start, audienceVersion: "other" })).status).toBe(409);
    expect((await captain.check({ expectedOfficerId: crypto.randomUUID() })).status).toBe(400);
    const receipt = await captain.check(start);
    expect(receipt.status).toBe(200);
    const committed = (await receipt.json()) as {
      baseRevision: number;
      workVersion: string;
      audienceVersion: string;
    };
    expect(await (await captain.check(start)).json()).toEqual(committed);
    expect(await (await captain.read(ship!)).json()).toMatchObject({
      baseRevision: committed.baseRevision,
      workVersion: committed.workVersion,
      audienceVersion: committed.audienceVersion,
    });
    expect((await captain.check({ ...start, operationId: crypto.randomUUID() })).status).toBe(409);
    expect((await captain.check({ briefing })).status).toBe(409);
    expect(await (await api.call(`${path}?shipId=${ship}`, human)).json()).toMatchObject({
      baseRevision: null,
      current: { revision: 3 },
      confirmed: false,
    });
    expect(
      (
        await captain.check({
          briefing: {
            ...briefing,
            baseRevision: 4,
            workVersion: ((await (await captain.read(ship!)).json()) as typeof officerView)
              .workVersion,
          },
        })
      ).status,
    ).toBe(200);
    expect((await captain.check(start)).status).toBe(409);
    expect(await (await api.call(`${path}?shipId=${ship}`, human)).json()).toMatchObject({
      baseRevision: null,
      current: { revision: 3 },
      confirmed: true,
    });

    // A channel request can acquire a thread without changing its notification identity.
    const { userId: assigneeId } = (await (await api.call("/api/v1/me", human)).json()) as {
      userId: string;
    };
    const request = {
      id: crypto.randomUUID(),
      assigneeId,
      kind: "question",
      reference: "channel",
      title: "Confirm the release window",
    };
    const update = async (action: object) => {
      const { baseRevision, workVersion } = (await (await captain.read(ship!)).json()) as {
        baseRevision: number;
        workVersion: string;
      };
      return captain.check({
        briefing: { ...briefing, baseRevision, workVersion, actions: [action] },
      });
    };
    const readerId = `request:${ship}:${request.id}`;
    expect((await update(request)).status).toBe(200);
    const original = (await (await api.call(path, human)).json()) as {
      actions: { id: string; createdAt: string }[];
    };
    expect(original.actions).toMatchObject([{ id: readerId }]);
    expect(original.actions[0]).not.toHaveProperty("threadRootId");
    for (const threadRootId of ["", "a".repeat(129), "wrong/channel", "abc\n", "á"]) {
      expect((await update({ ...request, threadRootId })).status).toBe(400);
    }
    const threadRootId = "ABC-_123".repeat(16);
    expect((await update({ ...request, threadRootId })).status).toBe(200);
    expect((await update({ ...request, threadRootId: "different" })).status).toBe(409);
    expect((await update({ ...request, threadRootId: null })).status).toBe(200);
    expect((await update(request)).status).toBe(200);
    expect(await (await captain.read(ship!)).json()).toMatchObject({
      actions: [{ id: request.id, threadRootId }],
    });
    const actions = [{ ...original.actions[0], shipId: ship, threadRootId }];
    expect(await (await api.call(`${path}?shipId=${ship}`, human)).json()).toMatchObject({
      actions,
    });
    const fleetView = (await (await api.call(`${path}es`, human)).json()) as { items: unknown[] };
    expect(fleetView.items).toHaveLength(2);
    for (const item of fleetView.items) expect(item).toMatchObject({ actions });
  } finally {
    await server?.close();
    await database.drop();
  }
}, 60_000);
