/** Service identity races on PostgreSQL. Hold an organisation lock on a second connection
 * and use the database's lock observations to order the competing operations. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import pg from "pg";
import { Effect } from "effect";
import { eq } from "drizzle-orm";
import { Database, databaseLayer } from "../src/db";
import { signedInAs } from "../src/identity";
import type { Caller } from "../src/people";
import { users } from "../src/schema";
import { serviceAgentStorePostgres } from "../src/stores/service-agents/postgres";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import {
  enableServiceIdentitiesForTest,
  seedServiceIdentityForTest,
} from "./service-identity-stack";

const audience = "https://api.example.com";
const disableApplication = "service-identities-disable";

describe.skipIf(!testDatabase)("disable racing requests on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let holder: pg.Client;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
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
    tenant = await entraTenant();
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

  type Waiter = { application_name: string; query: string; blockers: number[] };
  const waitForLocks = async (ready: (rows: Waiter[]) => boolean) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await database.client.query<Waiter>(
        `SELECT application_name, query, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (ready(rows)) return rows;
      if (Date.now() > deadline) throw new Error(`Timed out with ${rows.length} lock waiters`);
      await Bun.sleep(10);
    }
  };
  const waitingOnLocks = (count: number, disables: number) =>
    waitForLocks(
      (rows) =>
        rows.length >= count &&
        rows.filter((row) => row.application_name === disableApplication).length === disables,
    );
  /** A command's exit and JSON line. */
  const outcome = async (disabling: ReturnType<typeof spawnDisable>) => {
    const timer = setTimeout(() => disabling.kill(), 15_000);
    const exit = await disabling.exited;
    clearTimeout(timer);
    const out = (await new Response(disabling.stdout).text()).trim();
    return { exit, output: out ? JSON.parse(out) : null };
  };
  const spawnDisable = (url = database.url) => spawnCommand(url, "disable");
  const spawnCommand = (url: string, ...args: string[]) =>
    Bun.spawn(["bun", "scripts/service-identities.ts", ...args], {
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
  const enrolled = async (name: string) => {
    await enableServiceIdentitiesForTest(env());
    return seedServiceIdentityForTest(env(), {
      name,
      key: agentKey(),
      fleet: "alpha",
      projectId: own,
      createdById: adminId,
    });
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

  test("disable takes the switch before any organisation", async () => {
    await enrolled("Engineer-ordered");
    // Another transaction holds the switch FOR SHARE; disable waits for it holding no organisation,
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
      expect(other.query).toMatch(
        /insert into service_identity_switch \(id, enabled, changed_at\)/iu,
      );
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

  /** Another active member of the organisation, who can answer in its projects; their ID. */
  const person = async (given_name: string) => (await signedInPerson(tenant, api, given_name)).id;

  test("an assignee change in flight commits, and disable then retires the identity", async () => {
    const { agentId } = await enrolled("Engineer-reassigning");
    const next = await person("Demelza");
    const [{ version }] = (await sql("SELECT version FROM users WHERE id = $1", [agentId])).rows;
    // The route takes the organisation alone, as any agent change does; it never reads the switch.
    await hold("update");
    const reassigning = api.call(`/api/v1/service-identities/${agentId}/assignee`, admin, "PUT", {
      assigneeId: next,
    });
    await waitingOnLocks(1, 0);
    const disabling = spawnDisable();
    await waitingOnLocks(2, 1);
    // disable waits at the organisations, behind the held lock and the queued route, not at a
    // switch the route would hold.
    const [{ query }] = (
      await sql("SELECT query FROM pg_stat_activity WHERE application_name = $1", [
        disableApplication,
      ])
    ).rows;
    expect(query).toContain('"organisations"');
    await release();
    const response = await reassigning;
    expect([response.status, response.status === 200 ? "" : await response.text()]).toEqual([
      200,
      "",
    ]);
    expect(await finished(disabling)).toMatchObject({ deactivated: 1 });
    const [row] = (
      await sql(
        `SELECT u.version, u.active, s.assignee_id FROM users u
         JOIN service_agents s ON s.user_id = u.id WHERE u.id = $1`,
        [agentId],
      )
    ).rows;
    expect(row).toEqual({ version: version + 2, active: false, assignee_id: next });
  });

  test("restoring a retired identity rechecks the administrator after acquiring the lock", async () => {
    const { agentId } = await enrolled("Engineer-restore");
    const local = await signedInPerson(tenant, api, "Kerra", [adminRole]);
    await finished(spawnDisable());
    await enableServiceIdentitiesForTest(env());
    const [{ version }] = (await sql("SELECT version FROM users WHERE id = $1", [agentId])).rows;
    const certificate = agentKey().certificate;
    const application = "test-service-restoration";
    // No HTTP route exists yet. Supply the pre-lock caller directly to the production store.
    const restore = (id: string) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const [row] = yield* db.select().from(users).where(eq(users.id, id));
          if (row?.tokenRole !== "admin")
            return yield* Effect.die(new Error("Expected an administrator before restoration"));
          const caller: Caller = {
            ...signedInAs(row, "token", row.tokenRole),
            tokenExpiresAt: Date.now() + 60_000,
          };
          return yield* Effect.result(
            serviceAgentStorePostgres(db).restoreServiceAgent(caller, {
              agentId,
              projectId: own,
              version,
              certificate,
            }),
          );
        }).pipe(Effect.provide(databaseLayer(database.url, 1, application))),
      );
    await hold("update");
    const pending = restore(local.id);
    try {
      const blocked = (row: Waiter) =>
        row.application_name === application && row.blockers.includes(holderPid);
      const waiting = await waitForLocks((rows) => rows.some(blocked));
      expect(waiting.find(blocked)?.query).toMatch(/organisations.*for no key update/isu);
      await holder.query("UPDATE users SET token_role = 'member' WHERE id = $1", [local.id]);
    } finally {
      await release();
      await Promise.allSettled([pending]);
    }
    expect(await pending).toMatchObject({ _tag: "Failure", failure: { status: 403 } });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
    // The identical version and certificate still work for an administrator.
    expect(await restore(adminId)).toMatchObject({ _tag: "Success", success: { agentId } });
    expect(await retired(agentId)).toEqual({ active: true, activeKeys: 1 });
    await finished(spawnDisable());
  }, 30000);

  test("while off, an administrator can reassign but loses that right on demotion under lock", async () => {
    const { agentId } = await enrolled("Engineer-demotion");
    const next = await person("Elowen");
    const local = await signedInPerson(tenant, api, "Morwen", [adminRole]);
    await finished(spawnDisable());
    const assign = (assigneeId: string) =>
      api.call(`/api/v1/service-identities/${agentId}/assignee`, local.token, "PUT", {
        assigneeId,
      });
    expect((await assign(next)).status).toBe(200);
    await hold("update");
    const pending = assign(local.id);
    try {
      await waitingOnLocks(1, 0);
      await holder.query("UPDATE users SET token_role = 'member' WHERE id = $1", [local.id]);
    } finally {
      await release();
    }
    expect((await pending).status).toBe(403);
    const { rows } = await sql("SELECT assignee_id FROM service_agents WHERE user_id = $1", [
      agentId,
    ]);
    expect(rows[0].assignee_id).toBe(next);
  }, 30000);

  test("an assignee change never reads the switch", async () => {
    const { agentId } = await enrolled("Engineer-switchless");
    const next = await person("Lowena");
    // The switch table held in EXCLUSIVE mode, which refuses any locking read of it (FOR SHARE or
    // FOR UPDATE) but not the plain reads sign-in makes; the organisation free. The route completes.
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE service_identity_switch IN EXCLUSIVE MODE");
    try {
      const timeout = AbortSignal.timeout(5000);
      const response = await api.call(
        `/api/v1/service-identities/${agentId}/assignee`,
        admin,
        "PUT",
        { assigneeId: next },
      );
      expect(timeout.aborted).toBe(false);
      expect(response.status).toBe(200);
    } finally {
      await release();
    }
  });

  test("a proposal in flight goes to the assignee that stands when it is written", async () => {
    const { key, agentId } = await enrolled("Engineer-rerouted");
    const next = await person("Morwenna");
    // The proposal signs in while the administrator is the assignee, then waits for the lock; the
    // replacement commits before it gets it.
    await hold("update");
    const proposing = api.call("/api/v1/decisions", await agentToken(key, audience), "POST", {
      projectId: own,
      title: "Rerouted question",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
    });
    await waitingOnLocks(1, 0);
    await holder.query("UPDATE service_agents SET assignee_id = $2 WHERE user_id = $1", [
      agentId,
      next,
    ]);
    await release();
    const response = await proposing;
    expect([response.status, response.status === 201 ? "" : await response.text()]).toEqual([
      201,
      "",
    ]);
    expect(await response.json()).toMatchObject({ assigneeId: next });
  });
  test("two retirement intents with the same prior receipt cannot both win", async () => {
    const { agentId } = await enrolled("Engineer-retirement-race");
    const ids = ["d".repeat(32), "e".repeat(32)];
    // Hold the switch until both deployment processes are blocked on the same row.
    await holder.query("BEGIN");
    const running: ReturnType<typeof outcome>[] = [];
    try {
      await holder.query("SELECT id FROM service_identity_switch WHERE id=1 FOR UPDATE");
      for (const id of ids) running.push(outcome(spawnCommand(database.url, "retire", id, "-")));
      await waitForLocks(
        (rows) =>
          rows.filter(
            (r) =>
              r.application_name === disableApplication &&
              r.query.includes("service_identity_switch"),
          ).length === 2,
      );
    } finally {
      await release();
      await Promise.allSettled(running);
    }
    const results = await Promise.all(running);
    expect(results.map((r) => r.exit).sort()).toEqual([0, 1]);
    const winner = ids[results.findIndex((r) => r.exit === 0)]!;
    const loser = ids[results.findIndex((r) => r.exit === 1)]!;
    expect(results.find((r) => r.exit === 0)?.output).toMatchObject({
      receipt: winner,
      enabled: false,
      active: 0,
      activeKeys: 0,
    });
    expect(await retired(agentId)).toEqual({ active: false, activeKeys: 0 });
    expect((await outcome(spawnCommand(database.url, "retire", loser, "-"))).exit).toBe(1);
    expect((await outcome(spawnCommand(database.url, "retire", winner, "-"))).output).toMatchObject(
      { receipt: winner },
    );
  }, 30000);
});
