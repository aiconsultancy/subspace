import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { keyOnlySubject } from "../src/identity";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

test.skipIf(!testDatabase)(
  "service identity upgrade lets an ordinary officer enrolment finish",
  async () => {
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
      // The enrolment's fingerprint lookup holds the credential table across its user insert.
      await client.query("BEGIN");
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SELECT id FROM agent_credentials WHERE fingerprint = $1", [fingerprint]);
      migration = applyMigrations(database.url).catch((error: unknown) => ({ error }));
      const waitingMigration = async () =>
        (
          await client.query<{ holds_users: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_locks u WHERE u.pid = c.pid AND u.relation = 'users'::regclass
           AND u.granted AND u.mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')) AS holds_users
       FROM pg_locks c WHERE c.database = (SELECT oid FROM pg_database WHERE datname = current_database())
         AND c.relation = 'agent_credentials'::regclass AND c.mode = 'AccessExclusiveLock' AND NOT c.granted
         AND pg_backend_pid() = ANY(pg_blocking_pids(c.pid))`,
          )
        ).rows[0];
      const deadline = performance.now() + 3000;
      let waiting = await waitingMigration();
      while (!waiting && performance.now() < deadline) {
        await Bun.sleep(15);
        waiting = await waitingMigration();
      }
      // Fail before requesting the conflicting user lock if the migration acquired it out of order.
      expect(waiting).toEqual({ holds_users: false });
      await client.query(
        `INSERT INTO users (id, organisation_id, subject, display_name, agent_rank, agent_fleet,
          agent_fleet_id, agent_model, registered_by_id, agent_irc_nick)
        VALUES ($1, $2, $3, 'Example officer', 'captain', 'alpha', $4, 'example-model', $5, 'example-officer')`,
        [officer, org, keyOnlySubject(officer), fleet, admin],
      );
      await client.query(
        `INSERT INTO agent_credentials (organisation_id, user_id, fingerprint, algorithm, certificate, public_key, scopes)
         VALUES ($1, $2, $3, 'EdDSA', 'fixture certificate', 'fixture key', '{api,irc}')`,
        [org, officer, fingerprint],
      );
      await client.query("COMMIT");
      expect(await migration).toBeUndefined();
      expect((await client.query("SELECT enabled FROM service_identity_switch")).rows).toEqual([
        { enabled: false },
      ]);
      expect(
        (await client.query("SELECT scopes FROM agent_credentials WHERE user_id = $1", [officer]))
          .rows,
      ).toEqual([{ scopes: ["api", "irc"] }]);
    } finally {
      await client.query("ROLLBACK");
      await migration;
      await database.drop();
      await rm(prior, { recursive: true });
    }
  },
  15_000,
);
