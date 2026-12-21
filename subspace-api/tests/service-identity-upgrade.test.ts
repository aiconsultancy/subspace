import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { keyOnlySubject } from "../src/identity";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

async function until<T>(observe: () => Promise<T | undefined>) {
  const deadline = performance.now() + 2400;
  do {
    const observed = await observe();
    if (observed !== undefined) return observed;
    await Bun.sleep(5);
  } while (performance.now() < deadline);
  return undefined;
}

test.skipIf(!testDatabase).each(["officer enrolment", "fleet move"] as const)(
  "service identity upgrade lets an ordinary %s finish",
  async (operation) => {
    const database = await isolatedDatabase("service_upgrade", false);
    const prior = await mkdtemp(join(tmpdir(), "subspace-service-upgrade-"));
    const { client } = database;
    let migration: Promise<void | { error: unknown }> | undefined;
    try {
      const first = "20261221131043_service_agents";
      for (const name of await readdir(postgresMigrationsFolder)) {
        if (/^\d/u.test(name) && name < first)
          await symlink(join(postgresMigrationsFolder, name), join(prior, name), "dir");
      }
      await applyMigrations(database.url, prior);

      const {
        rows: [{ id: org }],
      } = await client.query(
        "INSERT INTO organisations (provider, external_id) VALUES ('dev', 'upgrade') RETURNING id",
      );
      const {
        rows: [{ id: admin }],
      } = await client.query(
        "INSERT INTO users (organisation_id, subject, display_name, role) VALUES ($1, 'owner@example.com', 'Owner', 'admin') RETURNING id",
        [org],
      );
      const {
        rows: [{ id: fleet }],
      } = await client.query(
        "INSERT INTO fleets (organisation_id, slug, name) VALUES ($1, 'alpha', 'Alpha') RETURNING id",
        [org],
      );
      const officer = crypto.randomUUID();
      const fingerprint = "a".repeat(64);
      const insertOfficer = () =>
        client.query(
          `INSERT INTO users (id, organisation_id, subject, display_name, agent_rank, agent_fleet,
          agent_fleet_id, agent_model, registered_by_id, agent_irc_nick)
        VALUES ($1, $2, $3, 'Example officer', 'captain', 'alpha', $4, 'example-model', $5, 'example-officer')`,
          [officer, org, keyOnlySubject(officer), fleet, admin],
        );
      const insertKey = () =>
        client.query(
          `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
         VALUES ($1, $2, $3, 'EdDSA', 'fixture certificate', 'fixture key', '{api,irc}')`,
          [org, officer, fingerprint],
        );
      const moving = operation === "fleet move";
      const destination = moving
        ? (
            await client.query<{ id: string }>(
              "INSERT INTO fleets (organisation_id, slug, name) VALUES ($1, 'beta', 'Beta') RETURNING id",
              [org],
            )
          ).rows[0]!.id
        : undefined;
      if (moving) {
        await insertOfficer();
        await insertKey();
      }
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '2s'");
      if (moving) {
        await client.query(
          "UPDATE users SET agent_fleet = 'beta', agent_fleet_id = $1 WHERE id = $2",
          [destination, officer],
        );
      } else {
        await client.query("SELECT id FROM agent_credentials WHERE fingerprint = $1", [
          fingerprint,
        ]);
      }
      migration = applyMigrations(database.url).catch((error: unknown) => ({ error }));
      const waiting = await until(
        async () =>
          (
            await client.query<{ pid: number }>(
              `
        SELECT l.pid FROM pg_locks l
        WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND l.relation = $1::regclass AND NOT l.granted AND pg_backend_pid() = ANY(pg_blocking_pids(l.pid))
      `,
              [moving ? "users" : "agent_credentials"],
            )
          ).rows[0],
      );
      expect(waiting).toBeDefined();
      if (moving) {
        // The migration must release its partial lock on credentials while the older writer
        // still holds users. Fail the regression without asking a broken migration for a deadlock.
        const yielded = await until(async () => {
          const { rows } = await client.query(
            `SELECT 1 FROM pg_locks WHERE pid = $1
            AND relation = 'agent_credentials'::regclass AND granted AND mode = 'AccessExclusiveLock'`,
            [waiting!.pid],
          );
          return rows.length ? undefined : true;
        });
        expect(yielded).toBe(true);
        await client.query("UPDATE agent_credentials SET revoked_at = now() WHERE user_id = $1", [
          officer,
        ]);
      } else {
        await insertOfficer();
        await insertKey();
      }
      await client.query("COMMIT");
      expect(await migration).toBeUndefined();
      expect((await client.query("SELECT enabled FROM service_identity_switch")).rows).toEqual([
        { enabled: false },
      ]);
      expect(
        (
          await client.query(
            "SELECT scopes, revoked_at IS NOT NULL AS revoked FROM agent_credentials WHERE user_id = $1",
            [officer],
          )
        ).rows,
      ).toEqual([{ scopes: ["api", "irc"], revoked: moving }]);
    } finally {
      await client.query("ROLLBACK");
      await migration;
      await database.drop();
      await rm(prior, { recursive: true });
    }
  },
  15_000,
);
