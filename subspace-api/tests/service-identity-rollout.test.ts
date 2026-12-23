/**
 * The service identity switch, the database guards and the deployment's enable and disable, on both
 * engines. "Older code" here is the merge base's (0033352f4) own SQL for each path that can reach a
 * service identity: its credential insert, agent edit, fleet move, username command, lifecycle
 * updates, listener lookup and credential revoke, run against a database at this version.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { Provider } from "../src/config";
import { openSqlite } from "../src/db/sqlite";
import { setUsernameSqlite } from "../src/stores/usernames/sqlite";
import { UsernameRefused } from "../src/usernames";
import { migrationLineage, migrationPlan } from "../src/db/migration-lineage";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import {
  enableServiceIdentitiesForTest,
  seedServiceIdentityForTest,
  serviceIdentitiesCommand,
  sqliteServiceStack,
} from "./service-identity-stack";

const audience = "https://api.example.com";
const MERGE_BASE = "0033352f4";
// The merge base's credential scopes, which its responses encode.
const LegacyScope = Schema.Literals(["api", "irc"]);

const postgresTriggers = [
  "subspace_service_agent_guard",
  "subspace_service_credential_insert",
  "subspace_service_credential_update",
];
const sqliteTriggers = [
  "service_agent_placement",
  "service_agent_reactivation",
  "service_credential_insert",
  "service_credential_update",
  "service_restore",
  "service_restore_insert_only",
];

const expectServiceRefusal = async (response: Response) => {
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    detail: "Service identities are unavailable in this release.",
  });
};

describe.skipIf(!testDatabase)("service identity rollout on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
  let adminId: string;
  let own: string;
  const adminRole = "Subspace.Admin";
  const env = () => ({ DATABASE_URL: database.url });
  const sql = (text: string, values: unknown[] = []) => database.client.query(text, values);

  beforeAll(async () => {
    database = await isolatedDatabase("service_rollout");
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
    expect(me.status).toBe(200);
    adminId = ((await me.json()) as { userId: string }).userId;
    expect(
      (
        await api.call("/api/v1/fleets", admin, "POST", {
          name: "Fleet alpha",
          slug: "alpha",
          ircHost: "irc.example.com",
          ircPort: 6697,
          ircTls: true,
        })
      ).status,
    ).toBe(201);
    const project = await api.call("/api/v1/projects", admin, "POST", { key: "UPD", name: "UPD" });
    own = ((await project.json()) as { id: string }).id;
  });
  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  const enrol = (name: string, key: AgentKey) =>
    api.call("/api/v1/service-identities", admin, "POST", {
      name,
      model: "example-model",
      fleet: "alpha",
      projectId: own,
      certificate: key.certificate,
    });
  const decisions = async (key: AgentKey) =>
    (await api.call("/api/v1/decisions", await agentToken(key, audience))).status;
  const addKey = (agentId: string, key: AgentKey) =>
    api.call(`/api/v1/agents/${agentId}/credentials`, admin, "POST", {
      certificate: key.certificate,
      scopes: ["decisions"],
    });
  const lifecycle = (agentId: string, action: "deactivate" | "reactivate") =>
    api.call(`/api/v1/agents/${agentId}/${action}`, admin, "POST", {});
  const command = (name: string) => serviceIdentitiesCommand(name, env());
  const refused = (text: string, values: unknown[] = []) =>
    expect(sql(text, values)).rejects.toThrow(/service identity/u);
  const seed = (name: string, key = agentKey(), fleet = "alpha") =>
    seedServiceIdentityForTest(env(), { name, key, fleet, projectId: own, createdById: adminId });

  test("the guards exist after a full migration", async () => {
    const { rows } = await sql(
      "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'subspace_service_%' ORDER BY tgname",
    );
    expect(rows.map(({ tgname }) => tgname)).toEqual(postgresTriggers);
  });

  test("bearer sign-in needs the switch; lifecycle writes always refuse", async () => {
    // As migrated: off, and nothing can be enrolled.
    expect(command("status").output).toEqual({
      available: true,
      enabled: false,
      identities: 0,
      active: 0,
      activeKeys: 0,
    });
    expect((await enrol("Engineer-cycle", agentKey())).status).toBe(409);

    // In this release the command refuses enable outright, whatever its arguments.
    for (const args of [[], ["--verified-instances", "api@127.0.0.1"], ["--force"]]) {
      const refused = serviceIdentitiesCommand("enable", env(), args);
      expect([args, refused.exit]).toEqual([args, 2]);
      expect(refused.error).toContain("Enabling service identities, and rolling back");
    }
    expect(command("status").output).toMatchObject({ enabled: false });
    const first = agentKey();
    const { agentId } = await seed("Engineer-cycle", first);
    expect(await decisions(first)).toBe(401);
    await sql("DELETE FROM service_identity_switch");
    expect(await decisions(first)).toBe(401);
    await sql("INSERT INTO service_identity_switch (id, enabled) VALUES (1, true)");
    expect(await decisions(first)).toBe(200);
    expect((await enrol("Engineer-existing", agentKey())).status).toBe(409);
    await expectServiceRefusal(await addKey(agentId, agentKey()));
    const before = (await sql("SELECT version FROM users WHERE id = $1", [agentId])).rows[0]
      .version;

    // Before a rollback: every service key revoked and every identity deactivated, audited.
    expect(command("disable")).toMatchObject({
      exit: 0,
      output: { available: true, deactivated: 1, revoked: 1 },
    });
    expect(await decisions(first)).toBe(401);
    const { rows } = await sql("SELECT active, version, deactivated_at FROM users WHERE id = $1", [
      agentId,
    ]);
    expect(rows[0]).toMatchObject({ active: false, version: before + 1 });
    expect(rows[0].deactivated_at).not.toBeNull();
    const audited = await sql(
      "SELECT action FROM audit_logs WHERE source = 'cli' AND \"actorType\" = 'integration' ORDER BY occurred_at, action",
    );
    expect(audited.rows.map(({ action }) => action)).toEqual(
      expect.arrayContaining([
        "agentDeactivated",
        "agentCredentialRevoked",
        "serviceIdentitiesDisabled",
      ]),
    );
    expect(command("disable").output).toMatchObject({ deactivated: 0, revoked: 0 }); // idempotent

    // While off, nothing brings it back.
    expect((await enrol("Engineer-later", agentKey())).status).toBe(409);
    expect((await lifecycle(agentId, "reactivate")).status).toBe(409);
    await expectServiceRefusal(await addKey(agentId, agentKey()));

    // An on row restored from another database does not permit lifecycle writes in this release.
    await enableServiceIdentitiesForTest(env());
    expect((await lifecycle(agentId, "reactivate")).status).toBe(409);
    expect(await decisions(first)).toBe(401);
    await expectServiceRefusal(await addKey(agentId, agentKey("p256")));
    expect(command("status").output).toMatchObject({ enabled: true, active: 0, activeKeys: 0 });
  });

  test("disable still revokes before the receipt migration", async () => {
    await enableServiceIdentitiesForTest(env());
    const key = agentKey();
    await seed("Engineer-old", key);
    await sql("ALTER TABLE service_identity_switch DROP COLUMN retirement_receipt");
    try {
      expect(serviceIdentitiesCommand("retirement-status", env()).exit).toBe(1);
      expect(command("disable")).toMatchObject({ exit: 0, output: { deactivated: 1, revoked: 1 } });
      expect(await decisions(key)).toBe(401);
    } finally {
      await sql("ALTER TABLE service_identity_switch ADD COLUMN retirement_receipt text");
    }
  }, 30000);

  test("retirement serialises the previous receipt and revokes before acknowledging", async () => {
    await enableServiceIdentitiesForTest(env());
    const key = agentKey();
    await seed("Engineer-receipt", key);
    await sql(
      "ALTER TABLE service_identity_switch ADD CONSTRAINT reject_receipt CHECK (retirement_receipt IS NULL)",
    );
    try {
      expectReceiptRollback(env());
      expect(await decisions(key)).toBe(200);
    } finally {
      await sql("ALTER TABLE service_identity_switch DROP CONSTRAINT reject_receipt");
    }
    await exerciseRetirement(env());
    expect(await decisions(key)).toBe(401);
  }, 30000);

  test("older code's writes to a service identity fail, and its deactivation sticks", async () => {
    await enableServiceIdentitiesForTest(env());
    const key = agentKey();
    const { agentId, credentialId } = await seed("Engineer-legacy", key);
    const [{ organisation_id: organisationId, agent_fleet_id: fleetId }] = (
      await sql("SELECT organisation_id, agent_fleet_id FROM users WHERE id = $1", [agentId])
    ).rows;
    const legacyKey = agentKey();

    // Re-keying: the merge base's credential insert (credential-management/postgres.ts).
    await refused(
      `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
       VALUES ($1, $2, $3, 'EdDSA', $4, 'unused', ARRAY['api'])`,
      [organisationId, agentId, legacyKey.fingerprint, legacyKey.certificate],
    );
    // Placement: its agent edit, the username command and a fleet move.
    await refused(
      "UPDATE users SET agent_rank = 'captain', agent_ship = 'Vanguard', version = version + 1 WHERE id = $1",
      [agentId],
    );
    await refused(
      "UPDATE users SET agent_irc_nick = 'engineer-legacy', username = 'engineer-legacy' WHERE id = $1",
      [agentId],
    );
    await sql("BEGIN");
    await sql(
      "UPDATE agent_credentials SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL",
      [agentId],
    );
    await expect(
      sql("UPDATE users SET agent_fleet_id = NULL, agent_fleet = 'beta' WHERE id = $1", [agentId]),
    ).rejects.toThrow(/service identity/u);
    await sql("ROLLBACK");
    expect(await decisions(key)).toBe(200); // the fleet move rolled back whole, revocation included
    expect(fleetId).not.toBeNull();

    // Its listener's lookup resolves an active service identity by name: the documented residual.
    const lookup = () =>
      sql(
        "SELECT active FROM users WHERE organisation_id = $1 AND agent_rank IS NOT NULL AND lower(display_name) = 'engineer-legacy'",
        [organisationId],
      );
    expect((await lookup()).rows).toEqual([{ active: true }]);

    // Deactivation by older code sticks: its update is allowed and this API honours it.
    await sql(
      "UPDATE users SET active = false, deactivated_at = now(), version = version + 1 WHERE id = $1",
      [agentId],
    );
    expect(await decisions(key)).toBe(403);
    expect((await lookup()).rows).toEqual([{ active: false }]); // which its listener refuses
    // Reactivation by older code fails, and this release has no override.
    await refused("UPDATE users SET active = true WHERE id = $1", [agentId]);
    expect((await lifecycle(agentId, "reactivate")).status).toBe(409);
    expect(await decisions(key)).toBe(403);

    // Its key is touched and revoked as any key is; its revoke response cannot encode the scope,
    // so the older API answers 500 after the revocation has committed.
    await sql("UPDATE agent_credentials SET last_used_at = now() WHERE id = $1", [credentialId]);
    expect(() => Schema.decodeUnknownSync(Schema.Array(LegacyScope))(["decisions"])).toThrow();
    await sql("UPDATE agent_credentials SET revoked_at = now() WHERE id = $1", [credentialId]);
    expect(await decisions(key)).toBe(401);
    // No key moves to or from it, and no other agent's key has the scope decisions.
    await refused("UPDATE agent_credentials SET scopes = ARRAY['api'] WHERE id = $1", [
      credentialId,
    ]);
    const [{ id: adminId }] = (await sql("SELECT id FROM users WHERE agent_rank IS NULL LIMIT 1"))
      .rows;
    await refused("UPDATE agent_credentials SET user_id = $2 WHERE id = $1", [
      credentialId,
      adminId,
    ]);
    const officer = agentKey();
    await refused(
      `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
       VALUES ($1, $2, $3, 'EdDSA', $4, 'unused', ARRAY['decisions'])`,
      [organisationId, adminId, officer.fingerprint, officer.certificate],
    );
  });

  const enrolled = async (name: string) => {
    await enableServiceIdentitiesForTest(env());
    return seed(name);
  };

  // disable racing real proposals, comments and an older agent change:
  // service-identity-races.test.ts.

  test("a repeated disable changes and audits only what it changes", async () => {
    expect(command("disable").exit).toBe(0); // the earlier tests' identities
    const { agentId } = await enrolled("Engineer-retried");
    // Already deactivated by an administrator: disable revokes its key but records no deactivation.
    expect((await lifecycle(agentId, "deactivate")).status).toBe(200);
    expect(command("disable").output).toMatchObject({ deactivated: 0, revoked: 1 });
    const records = async () => ({
      changedAt: (await sql("SELECT changed_at FROM service_identity_switch")).rows[0].changed_at,
      audits: (
        await sql(
          `SELECT action, entity_id FROM audit_logs WHERE source = 'cli' AND "actorType" = 'integration'
           AND action IN ('serviceIdentitiesDisabled', 'agentDeactivated', 'agentCredentialRevoked')`,
        )
      ).rows,
    });
    const first = await records();
    expect(first.audits.filter(({ entity_id }) => entity_id === agentId)).toEqual([]);
    expect(command("disable")).toMatchObject({ exit: 0, output: { deactivated: 0, revoked: 0 } });
    expect(await records()).toEqual(first);
  });

  test("a service identity's model can change after its fleet is renamed", async () => {
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Fleet gamma",
      slug: "gamma",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    const { version } = (await fleet.json()) as { version: number };
    await enableServiceIdentitiesForTest(env());
    const { agentId } = await seed("Engineer-renamed", agentKey(), "gamma");
    expect(
      (await api.call("/api/v1/fleets/gamma", admin, "PATCH", { slug: "gamma-two", version }))
        .status,
    ).toBe(200);
    const agent = await (await api.call(`/api/v1/agents/${agentId}`, admin)).json();
    expect(agent.fleet).toBe("gamma-two");
    const edited = await api.call(`/api/v1/agents/${agentId}`, admin, "PUT", {
      name: agent.name,
      rank: agent.rank,
      fleet: agent.fleet,
      defaultModel: "next-model",
      serviceTokenClientId: agent.serviceTokenClientId,
      version: agent.version,
    });
    expect([edited.status, edited.status === 200 ? "" : await edited.text()]).toEqual([200, ""]);
    expect(await edited.json()).toMatchObject({ defaultModel: "next-model", rank: "crew" });
  });

  test("no key moves to or from a service identity, whatever its scopes", async () => {
    const { agentId, organisationId } = await enrolled("Engineer-owned");
    const [{ id: credentialId }] = (
      await sql("SELECT id FROM agent_credentials WHERE user_id = $1", [agentId])
    ).rows;
    const issued = await api.call("/api/v1/fleets/alpha/enrolment-tokens", admin, "POST", {});
    const officerKey = agentKey();
    const officer = await api.call(
      "/api/v1/agents/enrol",
      ((await issued.json()) as { token: string }).token,
      "POST",
      {
        name: "Owner-officer",
        rank: "captain",
        ship: "Owner-ship",
        model: "example-model",
        ircNick: "Owner-officer",
        certificate: officerKey.certificate,
        scopes: ["api"],
      },
    );
    expect(officer.status).toBe(201);
    const [{ id: officerId }] = (
      await sql(
        "SELECT id FROM users WHERE organisation_id = $1 AND display_name = 'Owner-officer'",
        [organisationId],
      )
    ).rows;
    const [{ id: officerKeyId }] = (
      await sql("SELECT id FROM agent_credentials WHERE user_id = $1", [officerId])
    ).rows;
    // An ordinary key moved to the service identity, rescoped in the same statement, and back.
    await refused(
      "UPDATE agent_credentials SET user_id = $2, scopes = ARRAY['decisions'] WHERE id = $1",
      [officerKeyId, agentId],
    );
    await refused(
      "UPDATE agent_credentials SET user_id = $2, scopes = ARRAY['api'] WHERE id = $1",
      [credentialId, officerId],
    );
    // Nor does any key mix the scope decisions with another, on either side.
    for (const id of [officerKeyId, credentialId])
      await expect(
        sql("UPDATE agent_credentials SET scopes = ARRAY['api', 'decisions'] WHERE id = $1", [id]),
      ).rejects.toThrow();
  });

  test("a missing switch row: status fails, and disable retires everything, restores it off and fails", async () => {
    const { agentId } = await enrolled("Engineer-unswitched");
    await sql("DELETE FROM service_identity_switch");
    const status = command("status");
    expect([status.exit, status.output]).toEqual([
      1,
      expect.objectContaining({ available: true, enabled: null }),
    ]);
    expect(status.error).toContain("switch row is missing");
    const disabled = command("disable");
    expect(disabled.exit).toBe(1);
    expect(disabled.output).toMatchObject({ restoredSwitchRow: true });
    expect(disabled.output.deactivated).toBeGreaterThanOrEqual(1);
    expect(disabled.output.revoked).toBeGreaterThanOrEqual(1);
    expect(disabled.error).toContain("switch row is missing");
    const [row] = (await sql("SELECT active FROM users WHERE id = $1", [agentId])).rows;
    expect(row).toEqual({ active: false });
    expect(command("status")).toMatchObject({
      exit: 0,
      output: { available: true, enabled: false, active: 0, activeKeys: 0 },
    });
    expect(command("disable")).toMatchObject({ exit: 0, output: { deactivated: 0, revoked: 0 } });
  });
});

function expectReceiptRollback(database: Record<string, string>) {
  const before = serviceIdentitiesCommand("retirement-status", database);
  expect(before).toMatchObject({
    exit: 0,
    output: { enabled: true, active: 1, activeKeys: 1, receipt: null },
  });
  expect(serviceIdentitiesCommand("retire", database, ["f".repeat(32), "-"]).exit).toBe(1);
  expect(serviceIdentitiesCommand("retirement-status", database)).toEqual(before);
}

async function exerciseRetirement(database: Record<string, string>) {
  const receipt = "a".repeat(32);
  const next = "b".repeat(32);
  const status = () => serviceIdentitiesCommand("retirement-status", database);
  const retire = (id: string, previous: string) =>
    serviceIdentitiesCommand("retire", database, [id, previous]);
  const start = status();
  expect(start).toMatchObject({
    exit: 0,
    output: { enabled: true, active: 1, activeKeys: 1, receipt: null },
  });
  expect(retire(receipt, next).exit).toBe(1);
  expect(status()).toEqual(start);
  const off = retire(receipt, "-");
  expect(off).toMatchObject({
    exit: 0,
    output: { enabled: false, active: 0, activeKeys: 0, receipt },
  });
  expect(retire(receipt, "-")).toEqual(off);
  expect(retire(next, "-").exit).toBe(1);
  expect(status()).toEqual(off);
  await enableServiceIdentitiesForTest(database);
  const reopened = status();
  expect(reopened).toMatchObject({ exit: 0, output: { enabled: true, receipt } });
  expect(retire(receipt, "-").exit).toBe(1);
  expect(status()).toEqual(reopened);

  // Two deployment attempts observe the same prior receipt. Only the winning intent may be replayed.
  const ids = [next, "c".repeat(32)];
  const exits = await Promise.all(
    ids.map(
      (id) =>
        Bun.spawn(["bun", "scripts/service-identities.ts", "retire", id, receipt], {
          cwd: join(import.meta.dir, ".."),
          env: { PATH: process.env.PATH ?? "", ...database },
          stdout: "ignore",
          stderr: "ignore",
        }).exited,
    ),
  );
  expect([...exits].sort()).toEqual([0, 1]);
  const winner = ids[exits.indexOf(0)]!;
  const settled = status();
  expect(settled).toMatchObject({
    exit: 0,
    output: { enabled: false, active: 0, activeKeys: 0, receipt: winner },
  });
  expect(retire(ids[exits.indexOf(1)]!, receipt).exit).toBe(1);
  expect(retire(winner, receipt)).toEqual(settled);
}

describe("service identity rollout on SQLite", () => {
  const seed = (stack: Awaited<ReturnType<typeof sqliteServiceStack>>, key = agentKey()) =>
    seedServiceIdentityForTest(stack.env, {
      name: "Engineer",
      key,
      fleet: "example",
      projectId: stack.own,
      createdById: stack.owner.id,
    });

  test("SQLite disable still revokes before the receipt migration", async () => {
    const stack = await sqliteServiceStack();
    try {
      await seed(stack);
      await enableServiceIdentitiesForTest(stack.env);
      const file = new SqliteFile(stack.fixture.path);
      file.query("ALTER TABLE service_identity_switch DROP COLUMN retirement_receipt").run();
      file.close();
      expect(serviceIdentitiesCommand("retirement-status", stack.env).exit).toBe(1);
      expect(serviceIdentitiesCommand("disable", stack.env)).toMatchObject({
        exit: 0,
        output: { deactivated: 1, revoked: 1 },
      });
    } finally {
      await stack.close();
    }
  }, 30000);

  test("retirement checks prior receipt and revokes a live service key in SQLite", async () => {
    const stack = await sqliteServiceStack();
    try {
      const key = agentKey();
      await seed(stack, key);
      await enableServiceIdentitiesForTest(stack.env);
      const file = new SqliteFile(stack.fixture.path);
      try {
        file.run(
          "CREATE TRIGGER reject_receipt BEFORE UPDATE OF retirement_receipt ON service_identity_switch BEGIN SELECT RAISE(ABORT, 'fixture'); END",
        );
        expectReceiptRollback(stack.env);
        expect(
          (await stack.request("/decisions", await agentToken(key, stack.audience))).status,
        ).toBe(200);
        file.run("DROP TRIGGER reject_receipt");
      } finally {
        file.close();
      }
      await exerciseRetirement(stack.env);
      expect(
        (await stack.request("/decisions", await agentToken(key, stack.audience))).status,
      ).toBe(401);
    } finally {
      await stack.close();
    }
  }, 30000);

  test("bearer sign-in needs the switch, lifecycle writes refuse, and older writers are guarded", async () => {
    const stack = await sqliteServiceStack();
    const file = new SqliteFile(stack.fixture.path);
    try {
      const triggers = file
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'service_%' ORDER BY name",
        )
        .all()
        .map((row) => (row as { name: string }).name);
      expect(triggers).toEqual(sqliteTriggers);

      const enrol = (name: string, key: AgentKey) =>
        stack.asOwner("/service-identities", {
          name,
          model: "example-model",
          fleet: "example",
          projectId: stack.own,
          certificate: key.certificate,
        });
      const decisions = async (key: AgentKey) =>
        (await stack.request("/decisions", await agentToken(key, stack.audience))).status;
      const command = (name: string) => serviceIdentitiesCommand(name, stack.env);
      const refused = (text: string, ...values: (string | number | null)[]) =>
        expect(() => file.query(text).run(...values)).toThrow(/service identity/u);

      expect(command("status").output).toMatchObject({ available: true, enabled: false });
      const refusedEnable = command("enable");
      expect(refusedEnable.exit).toBe(2);
      expect(refusedEnable.error).toContain("Enabling service identities, and rolling back");
      expect(command("status").output).toMatchObject({ enabled: false });
      expect((await enrol("Engineer", agentKey())).status).toBe(409);
      const key = agentKey();
      const { agentId, credentialId } = await seed(stack, key);
      expect(await decisions(key)).toBe(401);
      file.run("DELETE FROM service_identity_switch");
      expect(await decisions(key)).toBe(401);
      file.run("INSERT INTO service_identity_switch (id, enabled) VALUES (1, 1)");
      expect(await decisions(key)).toBe(200);
      expect((await enrol("Engineer-later", agentKey())).status).toBe(409);
      const { organisation_id: organisationId } = file
        .query("SELECT organisation_id FROM users WHERE id = ?")
        .get(agentId) as { organisation_id: string };

      const legacyKey = agentKey();
      refused(
        `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
         VALUES (?, ?, ?, 'EdDSA', ?, 'unused', '["api"]')`,
        organisationId,
        agentId,
        legacyKey.fingerprint,
        legacyKey.certificate,
      );
      refused(
        "UPDATE users SET agent_rank = 'captain', agent_ship = 'Vanguard' WHERE id = ?",
        agentId,
      );
      refused(
        "UPDATE users SET agent_irc_nick = 'engineer', username = 'engineer' WHERE id = ?",
        agentId,
      );
      // This version's username command refuses it with its own message.
      const { provider, external_id: org } = file
        .query("SELECT provider, external_id FROM organisations WHERE id = ?")
        .get(organisationId) as { provider: string; external_id: string };
      const { subject } = file.query("SELECT subject FROM users WHERE id = ?").get(agentId) as {
        subject: string;
      };
      const renamed = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(openSqlite(stack.fixture.path), (db) =>
            Effect.flip(
              setUsernameSqlite(
                db,
                { provider: provider as Provider, externalOrganisation: org, subject },
                "engineer",
              ),
            ),
          ),
        ),
      );
      expect(renamed).toBeInstanceOf(UsernameRefused);
      expect(renamed.message).toContain("That is a service identity");
      refused("UPDATE agent_credentials SET scopes = '[\"api\"]' WHERE id = ?", credentialId);
      file.query("UPDATE agent_credentials SET last_used_at = 1 WHERE id = ?").run(credentialId);

      // Older deactivation sticks; neither older nor current code reactivates the identity.
      file.query("UPDATE users SET active = 0, version = version + 1 WHERE id = ?").run(agentId);
      const inactive = await stack.request("/decisions", await agentToken(key, stack.audience));
      expect(inactive.status).toBe(403);
      expect(await inactive.json()).toMatchObject({
        detail:
          "This service identity is deactivated. Reactivation is unavailable in this release.",
      });
      refused("UPDATE users SET active = 1 WHERE id = ?", agentId);
      const reactivated = await stack.asOwner(`/agents/${agentId}/reactivate`, {});
      expect(reactivated.status).toBe(409);
      expect(await decisions(key)).toBe(403);

      // disable revokes the key; setting the switch on in the fixture does not restore access.
      expect(command("disable")).toMatchObject({
        exit: 0,
        output: { deactivated: 0, revoked: 1 },
      });
      expect(await decisions(key)).toBe(401);
      expect((await stack.asOwner(`/agents/${agentId}/reactivate`, {})).status).toBe(409);
      await enableServiceIdentitiesForTest(stack.env);
      expect((await stack.asOwner(`/agents/${agentId}/reactivate`, {})).status).toBe(409);
      const fresh = agentKey("p256");
      await expectServiceRefusal(
        await stack.asOwner(`/agents/${agentId}/credentials`, {
          certificate: fresh.certificate,
          scopes: ["decisions"],
        }),
      );
      expect(await decisions(key)).toBe(401);
    } finally {
      file.close();
      await stack.close();
    }
  });

  const mergeBase =
    Bun.spawnSync(["git", "cat-file", "-e", `${MERGE_BASE}^{commit}`]).exitCode === 0;

  test.skipIf(!mergeBase)(
    "the merge-base API refuses to start on a SQLite file at this version",
    async () => {
      const stack = await sqliteServiceStack();
      const folder = mkdtempSync(join(tmpdir(), "merge-base-migrations-"));
      try {
        const archive = Bun.spawnSync(
          ["git", "archive", MERGE_BASE, "subspace-api/drizzle-sqlite"],
          {
            cwd: join(import.meta.dir, "..", ".."),
          },
        );
        expect(archive.exitCode).toBe(0);
        Bun.spawnSync(["tar", "-x", "-C", folder], { stdin: archive.stdout });
        const file = new SqliteFile(stack.fixture.path, { readonly: true });
        const applied = file
          .query("SELECT name FROM __drizzle_migrations")
          .all()
          .map((row) => (row as { name: string }).name);
        file.close();
        // The merge base's startup check (requireSqliteMigrations) refuses unknown migrations.
        const plan = migrationPlan(
          migrationLineage(join(folder, "subspace-api/drizzle-sqlite")),
          applied,
        );
        expect(plan.unknown).toBeGreaterThan(0);
      } finally {
        rmSync(folder, { recursive: true, force: true });
        await stack.close();
      }
    },
  );

  test("no key moves to or from a service identity on SQLite, whatever its scopes", async () => {
    const stack = await sqliteServiceStack();
    const file = new SqliteFile(stack.fixture.path);
    try {
      const { agentId, credentialId } = await seed(stack);
      const device = file
        .query("SELECT id, user_id FROM agent_credentials WHERE user_id <> ?")
        .get(agentId) as { id: string; user_id: string };
      const refused = (text: string, ...values: string[]) =>
        expect(() => file.query(text).run(...values)).toThrow(/service identity/u);
      refused(
        `UPDATE agent_credentials SET user_id = ?, scopes = '["decisions"]' WHERE id = ?`,
        agentId,
        device.id,
      );
      refused(
        `UPDATE agent_credentials SET user_id = ?, scopes = '["api"]' WHERE id = ?`,
        device.user_id,
        credentialId,
      );
      // Nor does any key mix the scope decisions with another, on either side.
      for (const id of [device.id, credentialId])
        expect(() =>
          file
            .query(`UPDATE agent_credentials SET scopes = '["api","decisions"]' WHERE id = ?`)
            .run(id),
        ).toThrow();
    } finally {
      file.close();
      await stack.close();
    }
  });

  test("a missing switch row on SQLite: status fails, and disable retires everything and fails", async () => {
    const stack = await sqliteServiceStack();
    try {
      await enableServiceIdentitiesForTest(stack.env);
      const { agentId } = await seed(stack);
      const file = new SqliteFile(stack.fixture.path);
      file.query("DELETE FROM service_identity_switch").run();
      const status = serviceIdentitiesCommand("status", stack.env);
      expect([status.exit, status.output]).toEqual([
        1,
        expect.objectContaining({ available: true, enabled: null, active: 1 }),
      ]);
      const disabled = serviceIdentitiesCommand("disable", stack.env);
      expect([disabled.exit, disabled.output]).toEqual([
        1,
        { available: true, deactivated: 1, revoked: 1, restoredSwitchRow: true },
      ]);
      expect(disabled.error).toContain("switch row is missing");
      expect(file.query("SELECT active FROM users WHERE id = ?").get(agentId)).toEqual({
        active: 0,
      });
      file.close();
      expect(serviceIdentitiesCommand("status", stack.env)).toMatchObject({
        exit: 0,
        output: { enabled: false, active: 0, activeKeys: 0 },
      });
    } finally {
      await stack.close();
    }
  });
});
