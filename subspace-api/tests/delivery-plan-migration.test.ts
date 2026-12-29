import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

// Include later migrations too: an existing installation can have them before this upgrade.
async function withoutDefault(folder: string, run: (prior: string) => Promise<void>) {
  const prior = await mkdtemp(join(tmpdir(), "plan-upgrade-"));
  try {
    for (const entry of await readdir(folder)) {
      if (!entry.endsWith("_delivery_plan_default"))
        await symlink(join(folder, entry), join(prior, entry), "dir");
    }
    await run(prior);
  } finally {
    await rm(prior, { recursive: true, force: true });
  }
}

const empty = crypto.randomUUID();
const retired = crypto.randomUUID();
const original = crypto.randomUUID();
const organisations = `insert into organisations (id,provider,external_id) values ('${empty}','dev','empty'),('${retired}','dev','retired')`;
function existing(sqlite: boolean) {
  return `insert into project_document_types(id,organisation_id,name,is_active,version${sqlite ? ",name_key" : ""})
 values ('${original}','${retired}','Delivery PLAN',false,7${sqlite ? ",'delivery plan'" : ""})`;
}
const types = `select id,organisation_id,name,cast(is_active as integer) as active,version from project_document_types where lower(name)='delivery plan'`;
function check(rows: unknown[]) {
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({
    id: original,
    organisation_id: retired,
    name: "Delivery PLAN",
    active: 0,
    version: 7,
  });
  expect(rows).toContainEqual({
    id: expect.any(String),
    organisation_id: empty,
    name: "Delivery Plan",
    active: 1,
    version: 1,
  });
}

test("SQLite seeds missing plans and preserves a retired type on upgrade", () =>
  withoutDefault(sqliteMigrationsFolder, async (prior) => {
    const path = join(prior, "plans.sqlite");
    await Effect.runPromise(migrateSqlite(path, prior));
    {
      using db = new Database(path);
      db.exec(organisations);
      db.exec(existing(true));
    }
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using db = new Database(path);
    check(db.query(types).all());
  }));

test.skipIf(!testDatabase)(
  "PostgreSQL seeds missing plans and preserves a retired type on upgrade",
  () =>
    withoutDefault(postgresMigrationsFolder, async (prior) => {
      const db = await isolatedDatabase("plan_upgrade", false);
      try {
        await applyMigrations(db.url, prior);
        await db.client.query(organisations);
        await db.client.query(existing(false));
        await applyMigrations(db.url);
        check((await db.client.query(types)).rows);
      } finally {
        await db.drop();
      }
    }),
);
