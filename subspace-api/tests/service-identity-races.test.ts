/**
 * `disable` racing real requests on PostgreSQL. Each test holds an organisation's lock on a second
 * connection, as a write in flight does, starts a real request and then `disable`, and waits until
 * PostgreSQL itself reports both waiting on a lock before it lets the held transaction go. Each
 * would deadlock, or let `disable` miss a write, if either side took its locks in another order
 * (`serviceGuardedTransaction`, `disableServiceIdentities`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import pg from "pg";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { enableServiceIdentitiesForTest } from "./service-identity-stack";

const audience = "https://api.example.com";
const disableApplication = "service-identities-disable";

describe.skipIf(!testDatabase)("disable racing requests on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let holder: pg.Client;
  let admin: string;
  let adminId: string;
  let organisationId: string;
  let own: string;
  const adminRole = "Subspace.Admin";
  const env = () => ({ DATABASE_URL: database.url });
  const sql = (text: string, values: unknown[] = []) => database.client.query(text, values);

  beforeAll(async () => {
    database = await isolatedDatabase("service_races");
    const tenant = await entraTenant();
    api = await startApi(
      database.url,
      {
        ...tenant.env,
        NODE_ENV: "production",
        ENTRA_ADMIN_ROLE: adminRole,
        AGENT_TOKEN_AUDIENCE: audience,
      },
      tenant.fetchRemote,
    );
    admin = await tenant.sign(crypto.randomUUID(), { given_name: "Kerensa", roles: [adminRole] });
    const me = await api.call("/api/v1/me", admin);
    adminId = ((await me.json()) as { userId: string }).userId;
    [{ organisation_id: organisationId }] = (
      await sql("SELECT organisation_id FROM users WHERE id = $1", [adminId])
    ).rows;
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Fleet alpha",
      slug: "alpha",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const project = await api.call("/api/v1/projects", admin, "POST", { key: "UPD", name: "UPD" });
    own = ((await project.json()) as { id: string }).id;
    holder = new pg.Client({ connectionString: database.url });
    await holder.connect();
  });
  afterAll(async () => {
    await holder?.end();
    await api?.close();
    await database?.drop();
  });

  /** Until PostgreSQL reports `count` backends of this database, `disable`'s among them, waiting on a lock. */
  const waitingOnLocks = async (count: number, disable: boolean) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await sql(
        `SELECT count(*)::int AS waiting, count(*) FILTER (WHERE application_name = $1)::int AS disable
         FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        [disableApplication],
      );
      if (rows[0].waiting >= count && rows[0].disable === (disable ? 1 : 0)) return;
      if (Date.now() > deadline)
        throw new Error(`waiting on locks: ${JSON.stringify(rows[0])}, wanted ${count}`);
    }
  };
  const spawnDisable = () =>
    Bun.spawn(["bun", "scripts/service-identities.ts", "disable"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: `${database.url}?application_name=${disableApplication}`,
      },
      stdout: "pipe",
    });
  const finished = async (disabling: ReturnType<typeof spawnDisable>) => {
    const timer = setTimeout(() => disabling.kill(), 15_000);
    const exit = await disabling.exited;
    clearTimeout(timer);
    expect(exit).toBe(0);
    return JSON.parse(await new Response(disabling.stdout).text()) as Record<string, unknown>;
  };
  /** Holds the organisation as a write in flight does, until `release`. */
  const hold = async (strength: "update" | "no key update") => {
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM organisations WHERE id = $1 FOR ${strength}`, [
      organisationId,
    ]);
  };
  const release = () => holder.query("COMMIT");
  const enrol = (name: string, key: AgentKey) =>
    api.call("/api/v1/service-identities", admin, "POST", {
      name,
      model: "example-model",
      fleet: "alpha",
      projectId: own,
      certificate: key.certificate,
    });
  const enrolled = async (name: string) => {
    await enableServiceIdentitiesForTest(env());
    const key = agentKey();
    const response = await enrol(name, key);
    expect(response.status).toBe(201);
    return { key, ...((await response.json()) as { agentId: string }) };
  };
  const retired = async (agentId: string) =>
    (
      await sql(
        `SELECT u.active, count(c.id) FILTER (WHERE c.revoked_at IS NULL)::int AS "activeKeys"
         FROM users u LEFT JOIN agent_credentials c ON c.user_id = u.id WHERE u.id = $1 GROUP BY u.id`,
        [agentId],
      )
    ).rows[0];
  const propose = async (key: AgentKey) =>
    api.call("/api/v1/decisions", await agentToken(key, audience), "POST", {
      projectId: own,
      title: "Update the fleet to the next release?",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
      status: "proposed",
      assigneeId: adminId,
    });

  test("with the switch off and no service identity, disable holds no organisation", async () => {
    await hold("update");
    try {
      const disabling = spawnDisable();
      expect(await finished(disabling)).toEqual({ available: true, deactivated: 0, revoked: 0 });
    } finally {
      await release();
    }
  });

  test("an enrolment in flight commits its identity and key, and disable then retires them", async () => {
    await enableServiceIdentitiesForTest(env());
    // An older writer holds the organisation; the enrolment has read the switch and waits for it.
    await hold("no key update");
    const key = agentKey();
    const enrolling = enrol("Engineer-enrolling", key);
    await waitingOnLocks(1, false);
    const disabling = spawnDisable();
    await waitingOnLocks(2, true);
    await release();
    const response = await enrolling;
    expect([response.status, response.status === 201 ? "" : await response.text()]).toEqual([
      201,
      "",
    ]);
    const { agentId } = (await response.json()) as { agentId: string };
    expect(await finished(disabling)).toMatchObject({ deactivated: 1, revoked: 1 });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
  });

  test("a re-key in flight commits its key, and disable then revokes it", async () => {
    const { agentId } = await enrolled("Engineer-rekeyed");
    await hold("no key update");
    const adding = api.call(`/api/v1/agents/${agentId}/credentials`, admin, "POST", {
      certificate: agentKey("p256").certificate,
      scopes: ["decisions"],
    });
    await waitingOnLocks(1, false);
    const disabling = spawnDisable();
    await waitingOnLocks(2, true);
    await release();
    expect((await adding).status).toBe(201);
    expect(await finished(disabling)).toMatchObject({ deactivated: 1, revoked: 2 });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
  });

  test("a proposal in flight commits, and disable then retires its author", async () => {
    const { key, agentId } = await enrolled("Engineer-proposing");
    // A write in flight holds the organisation FOR UPDATE; the proposal waits for it, then reads
    // its author's standing FOR SHARE.
    await hold("update");
    const proposing = propose(key);
    await waitingOnLocks(1, false);
    const disabling = spawnDisable();
    await waitingOnLocks(2, true);
    await release();
    const response = await proposing;
    expect([response.status, response.status === 201 ? "" : await response.text()]).toEqual([
      201,
      "",
    ]);
    expect(await finished(disabling)).toMatchObject({ deactivated: 1, revoked: 1 });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
  });

  test("a comment in flight commits, and disable then retires its author", async () => {
    const { key, agentId } = await enrolled("Engineer-commenting");
    const proposed = await propose(key);
    expect(proposed.status).toBe(201);
    const { id } = (await proposed.json()) as { id: string };
    await hold("update");
    const commenting = api.call(
      `/api/v1/decisions/${id}/comments`,
      await agentToken(key, audience),
      "POST",
      { body: "The pair test passed on both options." },
    );
    await waitingOnLocks(1, false);
    const disabling = spawnDisable();
    await waitingOnLocks(2, true);
    await release();
    const response = await commenting;
    expect([response.status, response.status === 201 ? "" : await response.text()]).toEqual([
      201,
      "",
    ]);
    expect(await finished(disabling)).toMatchObject({ deactivated: 1, revoked: 1 });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
  });

  test("an older administrator holding only the organisation keeps its version distinct", async () => {
    const { agentId } = await enrolled("Engineer-versioned");
    const [{ version }] = (await sql("SELECT version FROM users WHERE id = $1", [agentId])).rows;
    // The merge base's agent change: the organisation FOR NO KEY UPDATE, its version read, then its
    // write. It never reads the switch.
    await hold("no key update");
    const disabling = spawnDisable();
    await waitingOnLocks(1, true);
    await holder.query("UPDATE users SET agent_model = 'next-model', version = $2 WHERE id = $1", [
      agentId,
      version + 1,
    ]);
    await release();
    expect(await finished(disabling)).toMatchObject({ deactivated: 1 });
    const [row] = (await sql("SELECT version, active FROM users WHERE id = $1", [agentId])).rows;
    expect(row).toEqual({ version: version + 2, active: false });
  });
});
