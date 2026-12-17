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
        check: async (body: object) =>
          api.call(`${path}/reconcile`, await agentToken(key, audience), "POST", body),
      };
    }
    const lead = await officer("Osprey");
    const { path } = lead;
    const payload = { intervalMinutes: 240 };
    expect((await api.call(`${path}/reconcile`, human, "POST", payload)).status).toBe(403);
    expect((await lead.check({ ...payload, headline: "Unsupported input" })).status).toBe(400);
    expect(await (await lead.check(payload)).json()).toMatchObject({ revision: 1, changed: true });
    const captain = await officer("Raven", "Bridge");
    expect(await (await captain.check({})).json()).toMatchObject({
      revision: 1,
      changed: true,
      nextDueAt: null,
    });
    expect(await (await captain.check({})).json()).toMatchObject({ revision: 1, changed: false });
    expect((await api.call(path, human)).status).toBe(404);
    expect((await api.call(`${path}es`, human)).status).toBe(404);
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
    const view = await api.call(`${path}?shipId=${ship}&before=1`, human);
    expect(await view.json()).toMatchObject({
      shipId: ship,
      enabled: true,
      current: { revision: 1 },
      history: [],
      nextBefore: null,
    });
  } finally {
    await server?.close();
    await database.drop();
  }
}, 60_000);
