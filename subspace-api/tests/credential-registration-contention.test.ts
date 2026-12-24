/**
 * SUB-174 to-do 21: registerCertificate's callers under contention on PostgreSQL. Each caller takes
 * the organisation's ordinary lock first, then reads and inserts the key, so the database orders
 * them on two things only: the organisation's row, for callers in one organisation, and the active
 * fingerprint's unique index, for callers in different organisations.
 *
 * The callers are credential management (an administrator adds a key to an agent), enrolment (an
 * officer re-enrols with a new key) and pairing (a person's device, in another organisation). Each
 * test holds a lock on a second connection, waits until PostgreSQL shows the competing requests
 * blocked behind it (pg_stat_activity and pg_blocking_pids), and only then releases it. Holding
 * the agent's row FOR UPDATE stops a caller after its key's index entry is written, at the foreign
 * key check, which is the window two callers could both pass the active-key read in.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import pg from "pg";
import { databaseLayer } from "../src/db";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { agentKey, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { enableServiceIdentitiesForTest } from "./service-identity-stack";

const audience = "https://api.example.com";
const deviceAudience = "https://devices.example.com";
const disableApplication = "service-identities-disable";

describe.skipIf(!testDatabase)(
  "registerCertificate's callers under contention on PostgreSQL",
  () => {
    let database: Awaited<ReturnType<typeof isolatedDatabase>>;
    let api: Awaited<ReturnType<typeof startApi>>;
    let holder: pg.Client;
    let holderPid: number;
    let admin: string;
    let organisationId: string;
    let agentId: string;
    let enrolmentToken: string;
    const adminRole = "Subspace.Admin";
    const sql = <R extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
      database.client.query<R>(text, values);

    beforeAll(async () => {
      database = await isolatedDatabase("credential_contention");
      const tenant = await entraTenant();
      api = await startApi(
        database.url,
        {
          ...tenant.env,
          NODE_ENV: "production",
          ENTRA_ADMIN_ROLE: adminRole,
          AUTH_PROVIDERS: "entra,pairing",
          AGENT_TOKEN_AUDIENCE: audience,
          DEVICE_TOKEN_AUDIENCE: deviceAudience,
          IRC_CREDENTIAL_SECRET: "an example credential secret of at least 32 bytes",
          IRC_AUTH_SERVERS: "irc.example.com:6697",
          FLEET_MANAGEMENT_SESSION_SECRET: "an example fleet session secret of at least 32 bytes",
        },
        tenant.fetchRemote,
      );
      admin = await tenant.sign(crypto.randomUUID(), { given_name: "Kerensa", roles: [adminRole] });
      const me = await api.call("/api/v1/me", admin);
      expect(me.status).toBe(200);
      const adminId = ((await me.json()) as { userId: string }).userId;
      const fleet = await api.call("/api/v1/fleets", admin, "POST", {
        name: "Fleet alpha",
        slug: "alpha",
        ircHost: "irc.example.com",
        ircPort: 6697,
        ircTls: true,
      });
      expect(fleet.status).toBe(201);
      const issued = await api.call("/api/v1/fleets/alpha/enrolment-tokens", admin, "POST", {
        maxUses: 20,
      });
      expect(issued.status).toBe(201);
      enrolmentToken = ((await issued.json()) as { token: string }).token;
      const first = await enrol(agentKey());
      expect(first.status).toBe(201);
      const rows = await sql<{ id: string; organisation_id: string }>(
        "SELECT id, organisation_id FROM users WHERE display_name = 'Kestrel'",
      );
      expect(rows.rows).toHaveLength(1);
      agentId = rows.rows[0]?.id ?? "";
      organisationId = rows.rows[0]?.organisation_id ?? "";
      expect(
        (await sql("SELECT organisation_id FROM users WHERE id = $1", [adminId])).rows,
      ).toEqual([{ organisation_id: organisationId }]);
      holder = new pg.Client({ connectionString: database.url });
      await holder.connect();
      const [self] = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
      holderPid = self?.pid ?? 0;
    }, 60_000);
    afterAll(async () => {
      await holder?.end();
      await api?.close();
      await database?.drop();
    });

    /** The officer Kestrel enrolling, or re-enrolling, with key. */
    function enrol(key: AgentKey) {
      return api.call("/api/v1/agents/enrol", enrolmentToken, "POST", {
        name: "Kestrel",
        rank: "rearAdmiral",
        model: "example-model",
        ircNick: "Kestrel",
        certificate: key.certificate,
        scopes: ["api", "irc"],
      });
    }
    const addKey = (key: AgentKey) =>
      api.call(`/api/v1/agents/${agentId}/credentials`, admin, "POST", {
        certificate: key.certificate,
        scopes: ["api"],
      });
    /** A fresh pairing invite in another organisation, and its owner. */
    const invite = () =>
      Effect.runPromise(
        bootstrapOwner({
          externalOrganisation: "contention-pairing",
          displayName: "Tamsin Pryor",
          email: "tamsin@example.com",
          lifetime: 3600,
          devices: deviceChoice({}),
          reserved: new Set(),
        }).pipe(Effect.provide(databaseLayer(database.url, 2))),
      );
    const pair = (token: string, key: AgentKey) =>
      api.call("/api/v1/pairing/redeem", undefined, "POST", {
        invite: token,
        certificate: key.certificate,
      });

    type Waiter = { pid: number; application_name: string; query: string; blockers: number[] };
    /** Polls PostgreSQL until a lock waiter matches; a timeout fails the test, it never proves a wait. */
    const blocked = async (matches: (waiter: Waiter) => boolean) => {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const { rows } = await sql<Waiter>(
          `SELECT pid, application_name, query, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        const found = rows.find(matches);
        if (found) return found;
        if (Date.now() > deadline)
          throw new Error(`No matching lock waiter: ${JSON.stringify(rows)}`);
        await Bun.sleep(10);
      }
    };
    const inserting = (waiter: Waiter) => /insert into "agent_credentials"/i.test(waiter.query);
    const behind = (pid: number) => (waiter: Waiter) => waiter.blockers.includes(pid);
    /** Runs statement on the holder's connection in a transaction kept open until `release`. */
    const hold = async (statement: string, values: unknown[]) => {
      await holder.query("BEGIN");
      await holder.query(statement, values);
    };
    const release = () => holder.query("COMMIT");
    const holdAgent = () => hold("SELECT id FROM users WHERE id = $1 FOR UPDATE", [agentId]);
    const outcome = async (response: Promise<Response>) => {
      const settled = await response;
      const body = (await settled.json()) as { detail?: string };
      return { status: settled.status, detail: settled.status === 201 ? undefined : body.detail };
    };
    const activeOwners = async (fingerprint: string) =>
      (
        await sql<{ user_id: string }>(
          "SELECT user_id FROM agent_credentials WHERE fingerprint = $1 AND revoked_at IS NULL",
          [fingerprint],
        )
      ).rows.map((row) => row.user_id);
    const conflict = { status: 409, detail: "This certificate is already registered." };

    for (const [first, start] of [
      ["credential management", addKey],
      ["enrolment", enrol],
    ] as const)
      test(`${first} past its key read and pairing in another organisation: one key, then a clean 409`, async () => {
        const key = agentKey();
        const { invite: pairing } = await invite();
        await holdAgent();
        const adding = start(key);
        const waiting = await blocked((waiter) => inserting(waiter) && behind(holderPid)(waiter));
        // The device's insert waits on the first caller's uncommitted index entry, not on the holder.
        const redeeming = pair(pairing.token, key);
        await blocked((waiter) => inserting(waiter) && behind(waiting.pid)(waiter));
        await release();
        expect(await outcome(adding)).toEqual({ status: 201, detail: undefined });
        expect(await outcome(redeeming)).toEqual(conflict);
        expect(await activeOwners(key.fingerprint)).toEqual([agentId]);
        // The refused redemption rolled back whole: the invite is still unspent.
        expect((await pair(pairing.token, agentKey())).status).toBe(201);
      }, 60_000);

    for (const [first, second] of [
      ["credential management", "enrolment"],
      ["enrolment", "credential management"],
    ] as const)
      test(`${first} then ${second} in one organisation queue on its lock: one key, then a 409`, async () => {
        const key = agentKey();
        const start = (name: string) => (name === "enrolment" ? enrol(key) : addKey(key));
        await hold("SELECT id FROM organisations WHERE id = $1 FOR NO KEY UPDATE", [
          organisationId,
        ]);
        const firstResponse = start(first);
        const queued = await blocked(behind(holderPid));
        const secondResponse = start(second);
        await blocked((waiter) => waiter.pid !== queued.pid && waiter.blockers.length > 0);
        await release();
        expect(await outcome(firstResponse)).toEqual({ status: 201, detail: undefined });
        expect((await outcome(secondResponse)).status).toBe(409);
        expect(await activeOwners(key.fingerprint)).toEqual([agentId]);
      }, 60_000);

    const spawnDisable = () =>
      Bun.spawn(["bun", "scripts/service-identities.ts", "disable"], {
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH ?? "",
          DATABASE_URL: `${database.url}?application_name=${disableApplication}`,
        },
        stdout: "pipe",
      });
    const disabled = async (disabling: ReturnType<typeof spawnDisable>) => {
      const timer = setTimeout(() => disabling.kill(), 20_000);
      const exit = await disabling.exited;
      clearTimeout(timer);
      return { exit, output: JSON.parse(await new Response(disabling.stdout).text()) };
    };
    const disableBehind = (pid: number) => (waiter: Waiter) =>
      waiter.application_name === disableApplication && waiter.blockers.includes(pid);

    for (const [caller, start] of [
      ["credential management", addKey],
      ["enrolment", enrol],
    ] as const)
      test(`${caller} holding the organisation and disable both finish: no deadlock`, async () => {
        await enableServiceIdentitiesForTest({ DATABASE_URL: database.url });
        const key = agentKey();
        await holdAgent();
        const adding = start(key);
        const waiting = await blocked((waiter) => inserting(waiter) && behind(holderPid)(waiter));
        // Disable takes the switch, then every organisation: it waits for the caller's.
        const disabling = spawnDisable();
        await blocked(disableBehind(waiting.pid));
        await release();
        expect(await outcome(adding)).toEqual({ status: 201, detail: undefined });
        expect(await disabled(disabling)).toMatchObject({
          exit: 0,
          output: { deactivated: 0, revoked: 0 },
        });
        expect(await activeOwners(key.fingerprint)).toEqual([agentId]);
      }, 60_000);

    test("pairing holding its organisation and disable both finish: no deadlock", async () => {
      await enableServiceIdentitiesForTest({ DATABASE_URL: database.url });
      const { invite: pairing, owner } = await invite();
      const key = agentKey();
      // The redemption takes its organisation, then waits for its person FOR SHARE.
      await hold("SELECT id FROM users WHERE id = $1 FOR UPDATE", [owner.id]);
      const redeeming = pair(pairing.token, key);
      const waiting = await blocked(behind(holderPid));
      const disabling = spawnDisable();
      await blocked(disableBehind(waiting.pid));
      await release();
      expect(await outcome(redeeming)).toEqual({ status: 201, detail: undefined });
      expect(await disabled(disabling)).toMatchObject({
        exit: 0,
        output: { deactivated: 0, revoked: 0 },
      });
      expect(await activeOwners(key.fingerprint)).toEqual([owner.id]);
    }, 60_000);
  },
);
