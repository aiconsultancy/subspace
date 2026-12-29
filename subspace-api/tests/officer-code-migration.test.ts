import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

async function beforeOfficerCode(folder: string, run: (prior: string) => Promise<void>) {
  const prior = await mkdtemp(join(tmpdir(), "officer-upgrade-"));
  try {
    for (const entry of (await readdir(folder)).sort()) {
      if (entry.endsWith("_officer_code_permission")) break;
      await symlink(join(folder, entry), join(prior, entry), "dir");
    }
    await run(prior);
  } finally {
    await rm(prior, { recursive: true, force: true });
  }
}

const org = crypto.randomUUID();
const fleet = crypto.randomUUID();
const seed = [
  `INSERT INTO organisations (id,provider,external_id) VALUES ('${org}','dev','upgrade')`,
  `INSERT INTO fleets (id,organisation_id,slug,name) VALUES ('${fleet}','${org}','managed','Managed')`,
  ...["admiral", "fleetAdmin", "observer"].flatMap((role) => {
    const id = crypto.randomUUID();
    return [
      `INSERT INTO users (id,organisation_id,subject,display_name) VALUES ('${id}','${org}','${role}','${role}')`,
      `INSERT INTO fleet_access_grants (fleet_id,organisation_id,user_id,role,preferred_officer)
        VALUES ('${fleet}','${org}','${id}','${role}','vireo')`,
    ];
  }),
];
const grants =
  "SELECT role, CAST(officer_code AS integer) AS permission, preferred_officer FROM fleet_access_grants ORDER BY role";
const expected = [
  { role: "admiral", permission: 1, preferred_officer: "vireo" },
  { role: "fleetAdmin", permission: 1, preferred_officer: "vireo" },
  { role: "observer", permission: 0, preferred_officer: "vireo" },
];

test("SQLite keeps OfficerCode for existing admirals and fleet administrators", () =>
  beforeOfficerCode(sqliteMigrationsFolder, async (prior) => {
    const path = join(prior, "upgrade.sqlite");
    await Effect.runPromise(migrateSqlite(path, prior));
    {
      using db = new Database(path);
      for (const statement of seed) db.exec(statement);
    }
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using db = new Database(path);
    expect(db.query(grants).all()).toEqual(expected);
  }));

test.skipIf(!testDatabase)(
  "PostgreSQL keeps OfficerCode for existing admirals and fleet administrators",
  () =>
    beforeOfficerCode(postgresMigrationsFolder, async (prior) => {
      const db = await isolatedDatabase("officer_upgrade", false);
      try {
        await applyMigrations(db.url, prior);
        for (const statement of seed) await db.client.query(statement);
        await applyMigrations(db.url);
        expect((await db.client.query(grants)).rows).toEqual(expected);
      } finally {
        await db.drop();
      }
    }),
);
