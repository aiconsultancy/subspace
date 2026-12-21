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
  let holderPid: number;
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
    holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
  });
  afterAll(async () => {
    await holder?.end();
    await api?.close();
    await database?.drop();
  });

  /**
   * Until PostgreSQL reports `count` backends of this database waiting on a lock, `disables` of them
   * `disable` commands. It polls every 10 ms, which only paces the polling: the condition is what
   * PostgreSQL reports, not a time.
   */
  const waitingOnLocks = async (count: number, disables: number) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await sql(
        `SELECT count(*)::int AS waiting, count(*) FILTER (WHERE application_name = $1)::int AS disable
         FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        [disableApplication],
      );
      if (rows[0].waiting >= count && rows[0].disable === disables) return;
      if (Date.now() > deadline)
        throw new Error(`waiting on locks: ${JSON.stringify(rows[0])}, wanted ${count}`);
      await Bun.sleep(10);
    }
  };
  const waitingStatement = async (pid: number) => {
    const { rows } = await sql(
      "SELECT query FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock'",
      [pid],
    );
    return rows[0]?.query as string;
  };
  /** The backends blocking `pid`, as PostgreSQL reports them. */
  const blockers = async (pid: number) =>
    (await sql("SELECT pg_blocking_pids($1) AS pids", [pid])).rows[0].pids as number[];
  /**
   * That `disable` waits on the request, and the request on the held organisation: the request
   * holds the switch FOR SHARE and waits for the organisation, and `disable` waits for the switch.
   */
  const chainedBehindRequest = async () => {
    const [{ pid }] = (
      await sql("SELECT pid FROM pg_stat_activity WHERE application_name = $1", [
        disableApplication,
      ])
    ).rows;
    const waitingOn = await blockers(pid);
    expect(waitingOn).toHaveLength(1);
    expect(waitingOn[0]).not.toBe(holderPid);
    expect(await blockers(waitingOn[0]!)).toEqual([holderPid]);
    expect(await waitingStatement(pid)).toMatch(/from "service_identity_switch".*for update/iu);
    expect(await waitingStatement(waitingOn[0]!)).toMatch(
      /from "organisations".*for no key update/iu,
    );
  };
  /** A command's exit and JSON line. */
  const outcome = async (disabling: ReturnType<typeof spawnDisable>) => {
    const timer = setTimeout(() => disabling.kill(), 15_000);
    const exit = await disabling.exited;
    clearTimeout(timer);
    const out = (await new Response(disabling.stdout).text()).trim();
    return { exit, output: out ? JSON.parse(out) : null };
  };
  const spawnDisable = (url = database.url) =>
    Bun.spawn(["bun", "scripts/service-identities.ts", "disable"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "",
        DATABASE_URL: `${url}?application_name=${disableApplication}`,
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
    const empty = await isolatedDatabase("service_empty");
    try {
      await empty.client.query("BEGIN");
      // Even a lookup for an organisation would block on this table lock.
      await empty.client.query("LOCK TABLE organisations IN ACCESS EXCLUSIVE MODE");
      expect(await finished(spawnDisable(empty.url))).toEqual({
        available: true,
        deactivated: 0,
        revoked: 0,
      });
    } finally {
      await empty.drop();
    }
  });

  test("a service request waits for the switch before taking its organisation lock", async () => {
    await enableServiceIdentitiesForTest(env());
    await holder.query("BEGIN");
    await holder.query("SELECT enabled FROM service_identity_switch WHERE id = 1 FOR UPDATE");
    const request = enrol("Engineer-held", agentKey());
    try {
      await waitingOnLocks(1, 0);
      const { rows } = await sql(
        "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))",
        [holderPid],
      );
      expect(rows).toHaveLength(1);
      expect(await waitingStatement(rows[0].pid)).toMatch(
        /from "service_identity_switch".*for share/iu,
      );
      await holder.query("SELECT id FROM organisations WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
        organisationId,
      ]);
    } finally {
      await release();
    }
    expect((await request).status).toBe(201);
    await finished(spawnDisable());
  });

  test("an enrolment in flight commits its identity and key, and disable then retires them", async () => {
    await enableServiceIdentitiesForTest(env());
    // An older writer holds the organisation; the enrolment has read the switch and waits for it.
    await hold("no key update");
    const key = agentKey();
    const enrolling = enrol("Engineer-enrolling", key);
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
    await chainedBehindRequest();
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
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
    await chainedBehindRequest();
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
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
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
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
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
    await waitingOnLocks(1, 1);
    await holder.query("UPDATE users SET agent_model = 'next-model', version = $2 WHERE id = $1", [
      agentId,
      version + 1,
    ]);
    await release();
    expect(await finished(disabling)).toMatchObject({ deactivated: 1 });
    const [row] = (await sql("SELECT version, active FROM users WHERE id = $1", [agentId])).rows;
    expect(row).toEqual({ version: version + 2, active: false });
  });

  test("a service identity's reactivation in flight commits, and disable then retires it", async () => {
    const { agentId } = await enrolled("Engineer-reactivated");
    expect((await api.call(`/api/v1/agents/${agentId}/deactivate`, admin, "POST", {})).status).toBe(
      200,
    );
    await hold("no key update");
    const reactivating = api.call(`/api/v1/agents/${agentId}/reactivate`, admin, "POST", {});
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
    await chainedBehindRequest();
    await release();
    expect((await reactivating).status).toBe(200);
    expect(await finished(disabling)).toMatchObject({ deactivated: 1 });
    expect((await retired(agentId)).active).toBe(false);
  });

  test("disable takes the switch before any organisation", async () => {
    await enrolled("Engineer-ordered");
    // A guarded operation holds the switch FOR SHARE; disable waits for it holding no organisation,
    // so a lock on the organisation is granted at once.
    await holder.query("BEGIN");
    await holder.query("SELECT enabled FROM service_identity_switch WHERE id = 1 FOR SHARE");
    const disabling = spawnDisable();
    try {
      await waitingOnLocks(1, 1);
      await holder.query("SET LOCAL lock_timeout = '2s'");
      await holder.query("SELECT id FROM organisations WHERE id = $1 FOR NO KEY UPDATE", [
        organisationId,
      ]);
    } finally {
      await release();
    }
    expect(await finished(disabling)).toMatchObject({ available: true });
  });

  /** An ordinary officer, enrolled with a fleet token, and its ID. */
  const officer = async (name: string) => {
    const issued = await api.call("/api/v1/fleets/alpha/enrolment-tokens", admin, "POST", {});
    const response = await api.call(
      "/api/v1/agents/enrol",
      ((await issued.json()) as { token: string }).token,
      "POST",
      {
        name,
        rank: "captain",
        ship: `${name}-ship`,
        model: "example-model",
        ircNick: name,
        certificate: agentKey().certificate,
        scopes: ["api"],
      },
    );
    expect(response.status).toBe(201);
    const [{ id }] = (
      await sql("SELECT id FROM users WHERE organisation_id = $1 AND display_name = $2", [
        organisationId,
        name,
      ])
    ).rows;
    return id as string;
  };

  test("an ordinary reactivation and key never wait for the switch", async () => {
    const id = await officer("Ordinary-officer");
    expect((await api.call(`/api/v1/agents/${id}/deactivate`, admin, "POST", {})).status).toBe(200);
    // Held exclusively, as disable holds it.
    await holder.query("BEGIN");
    await holder.query("SELECT enabled FROM service_identity_switch WHERE id = 1 FOR UPDATE");
    try {
      const ordinary = async () => {
        const reactivated = await api.call(`/api/v1/agents/${id}/reactivate`, admin, "POST", {});
        const added = await api.call(`/api/v1/agents/${id}/credentials`, admin, "POST", {
          certificate: agentKey("p256").certificate,
          scopes: ["api"],
        });
        return [reactivated.status, added.status];
      };
      const deadline = Date.now() + 5000;
      const request = ordinary();
      for (;;) {
        const result = await Promise.race([request, Bun.sleep(10)]);
        if (result) {
          expect(result).toEqual([200, 201]);
          break;
        }
        const { rows } = await sql(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1 = ANY(pg_blocking_pids(pid))",
          [holderPid],
        );
        expect(rows).toHaveLength(0);
        if (Date.now() > deadline) throw new Error("Ordinary request did not finish");
      }
    } finally {
      await release();
    }
  });

  test("two disables repair a missing switch row once, and only one reports it", async () => {
    const { agentId } = await enrolled("Engineer-repaired");
    const since = new Date();
    await sql("DELETE FROM service_identity_switch");
    await hold("update");
    // The first repairs the row and waits for the organisation; the second waits on its repair.
    const first = spawnDisable();
    await waitingOnLocks(1, 1);
    const second = spawnDisable();
    try {
      await waitingOnLocks(2, 2);
      const { rows } = await sql(
        "SELECT pid, query, pg_blocking_pids(pid) AS blockers FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'",
        [disableApplication],
      );
      const repairing = rows.find((row) => row.blockers.includes(holderPid));
      expect(repairing.query).toMatch(/from "organisations".*for no key update/iu);
      const other = rows.find((row) => row.pid !== repairing.pid);
      expect(other.blockers).toEqual([repairing.pid]);
      expect(other.query).toMatch(/insert into "service_identity_switch"/iu);
    } finally {
      await release();
    }
    const results = [await outcome(first), await outcome(second)];
    expect(results).toEqual([
      {
        exit: 1,
        output: expect.objectContaining({ restoredSwitchRow: true, deactivated: 1, revoked: 1 }),
      },
      { exit: 0, output: { available: true, deactivated: 0, revoked: 0 } },
    ]);
    expect((await retired(agentId)).active).toBe(false);
    const audits = await sql(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'serviceIdentitiesDisabled'
       AND occurred_at >= $1`,
      [since],
    );
    const organisations = await sql("SELECT count(*)::int AS n FROM organisations");
    expect(audits.rows[0].n).toBe(organisations.rows[0].n);
    expect((await sql("SELECT enabled FROM service_identity_switch")).rows).toEqual([
      { enabled: false },
    ]);
  });

  test("with the switch off, disable holds no organisation unless something is left to retire", async () => {
    // Every identity is retired, its key revoked: nothing to do, though identities exist.
    const { agentId } = await enrolled("Engineer-left");
    await finished(spawnDisable());
    await hold("update");
    try {
      expect(await finished(spawnDisable())).toEqual({
        available: true,
        deactivated: 0,
        revoked: 0,
      });
    } finally {
      await release();
    }
    // A deactivated identity whose key an older writer left unrevoked is still swept.
    await sql("UPDATE agent_credentials SET revoked_at = NULL WHERE user_id = $1", [agentId]);
    await hold("update");
    const disabling = spawnDisable();
    await waitingOnLocks(1, 1);
    await release();
    expect(await finished(disabling)).toEqual({ available: true, deactivated: 0, revoked: 1 });
  });
});
