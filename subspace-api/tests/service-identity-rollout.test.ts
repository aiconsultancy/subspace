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
import { Schema } from "effect";
import { migrationLineage, migrationPlan } from "../src/db/migration-lineage";
import { agentKey, agentToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { serviceIdentitiesCommand, sqliteServiceStack } from "./service-identity-stack";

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
  "service_agent_reactivation_mark",
  "service_credential_insert",
  "service_credential_update",
];

describe.skipIf(!testDatabase)("service identity rollout on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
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
    expect((await api.call("/api/v1/me", admin)).status).toBe(200);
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

  test("the guards exist after a full migration", async () => {
    const { rows } = await sql(
      "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'subspace_service_%' ORDER BY tgname",
    );
    expect(rows.map(({ tgname }) => tgname)).toEqual(postgresTriggers);
  });

  test("off → on → off → on: enrolment, keys, disable and re-enrolment with new keys", async () => {
    // As migrated: off, and nothing can be enrolled.
    expect(command("status").output).toEqual({
      available: true,
      enabled: false,
      identities: 0,
      active: 0,
      activeKeys: 0,
    });
    expect((await enrol("Engineer-cycle", agentKey())).status).toBe(409);

    expect(command("enable")).toMatchObject({ exit: 0, output: { enabled: true } });
    const first = agentKey();
    const enrolled = await enrol("Engineer-cycle", first);
    expect(enrolled.status).toBe(201);
    const { agentId } = (await enrolled.json()) as { agentId: string };
    expect(await decisions(first)).toBe(200);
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
        "serviceIdentitiesEnabled",
        "agentDeactivated",
        "agentCredentialRevoked",
        "serviceIdentitiesDisabled",
      ]),
    );
    expect(command("disable").output).toMatchObject({ deactivated: 0, revoked: 0 }); // idempotent

    // While off, nothing brings it back.
    expect((await enrol("Engineer-later", agentKey())).status).toBe(409);
    expect((await lifecycle(agentId, "reactivate")).status).toBe(409);
    expect((await addKey(agentId, agentKey())).status).toBe(409);

    // After the next upgrade: re-enrolment is reactivation and a new key; the old key stays revoked.
    expect(command("enable").exit).toBe(0);
    expect((await lifecycle(agentId, "reactivate")).status).toBe(200);
    expect(await decisions(first)).toBe(401);
    const second = agentKey("p256");
    expect((await addKey(agentId, second)).status).toBe(201);
    expect(await decisions(second)).toBe(200);
    expect(command("status").output).toMatchObject({ enabled: true, active: 1, activeKeys: 1 });
  });

  test("disable waits for an enrolment holding the switch, and that enrolment is swept", async () => {
    expect(command("enable").exit).toBe(0);
    // An enrolment in progress holds the switch row FOR SHARE until it commits.
    await sql("BEGIN");
    await sql("SELECT enabled FROM service_identity_switch WHERE id = 1 FOR SHARE");
    const disabling = Bun.spawn(["bun", "scripts/service-identities.ts", "disable"], {
      cwd: join(import.meta.dir, ".."),
      env: { PATH: process.env.PATH ?? "", ...env() },
      stdout: "pipe",
    });
    await Bun.sleep(500);
    expect(disabling.exitCode).toBeNull(); // still waiting for the switch row
    await sql("COMMIT");
    expect(await disabling.exited).toBe(0);
    expect(command("status").output).toMatchObject({ enabled: false, active: 0, activeKeys: 0 });
  });

  test("older code's writes to a service identity fail, and its deactivation sticks", async () => {
    expect(command("enable").exit).toBe(0);
    const key = agentKey();
    const enrolled = await enrol("Engineer-legacy", key);
    const { agentId, credentialId } = (await enrolled.json()) as {
      agentId: string;
      credentialId: string;
    };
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
    // Placement: its agent edit, the username command and a fleet move, which revokes keys first.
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
    // Reactivation by older code fails: no mark, a mark for someone else, or an empty one.
    await refused("UPDATE users SET active = true WHERE id = $1", [agentId]);
    for (const mark of [crypto.randomUUID(), ""]) {
      await sql("BEGIN");
      await sql("SELECT set_config('subspace.service_reactivation', $1, true)", [mark]);
      await expect(sql("UPDATE users SET active = true WHERE id = $1", [agentId])).rejects.toThrow(
        /service identity/u,
      );
      await sql("ROLLBACK");
    }
    // This API's reactivation marks the one user, and the guard consumes the mark.
    await sql("BEGIN");
    await sql("SELECT set_config('subspace.service_reactivation', $1, true)", [agentId]);
    await sql("UPDATE users SET active = true WHERE id = $1", [agentId]);
    const mark = await sql("SELECT current_setting('subspace.service_reactivation', true) AS mark");
    expect(mark.rows[0].mark).toBe("");
    await sql("ROLLBACK");
    expect((await lifecycle(agentId, "reactivate")).status).toBe(200);
    expect(await decisions(key)).toBe(200);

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
});

describe("service identity rollout on SQLite", () => {
  test("the guards exist, the switch gates enrolment, and older writes fail", async () => {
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
      expect((await enrol("Engineer", agentKey())).status).toBe(409);
      expect(command("enable").exit).toBe(0);
      const key = agentKey();
      const enrolled = await enrol("Engineer", key);
      expect(enrolled.status).toBe(201);
      const { agentId, credentialId } = (await enrolled.json()) as {
        agentId: string;
        credentialId: string;
      };
      expect(await decisions(key)).toBe(200);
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
      refused("UPDATE agent_credentials SET scopes = '[\"api\"]' WHERE id = ?", credentialId);
      file.query("UPDATE agent_credentials SET last_used_at = 1 WHERE id = ?").run(credentialId);

      // Older deactivation sticks; older reactivation fails; this API's reactivation consumes its mark.
      file.query("UPDATE users SET active = 0, version = version + 1 WHERE id = ?").run(agentId);
      expect(await decisions(key)).toBe(403);
      refused("UPDATE users SET active = 1 WHERE id = ?", agentId);
      const reactivated = await stack.asOwner(`/agents/${agentId}/reactivate`, {});
      expect(reactivated.status).toBe(200);
      expect(file.query("SELECT count(*) AS marks FROM service_lifecycle_marks").get()).toEqual({
        marks: 0,
      });
      expect(await decisions(key)).toBe(200);

      // disable revokes and deactivates; re-enabling needs a reactivation and a new key.
      expect(command("disable")).toMatchObject({
        exit: 0,
        output: { deactivated: 1, revoked: 1 },
      });
      expect(await decisions(key)).toBe(401);
      expect((await stack.asOwner(`/agents/${agentId}/reactivate`, {})).status).toBe(409);
      expect(command("enable").exit).toBe(0);
      expect((await stack.asOwner(`/agents/${agentId}/reactivate`, {})).status).toBe(200);
      const fresh = agentKey("p256");
      expect(
        (
          await stack.asOwner(`/agents/${agentId}/credentials`, {
            certificate: fresh.certificate,
            scopes: ["decisions"],
          })
        ).status,
      ).toBe(201);
      expect(await decisions(fresh)).toBe(200);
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
});
