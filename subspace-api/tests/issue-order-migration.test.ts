import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

async function beforeOrdering(folder: string, run: (earlier: string) => Promise<void>) {
  const earlier = await mkdtemp(join(tmpdir(), "before-issue-order-"));
  try {
    const entries = await readdir(folder);
    const migration = entries.find((name) => name.endsWith("_issue_order"));
    if (!migration) throw new Error("Missing issue order migration");
    for (const name of entries.filter((entry) => entry === "legacy" || entry < migration))
      await symlink(join(folder, name), join(earlier, name), "dir");
    await run(earlier);
  } finally {
    await rm(earlier, { recursive: true, force: true });
  }
}

// Insert children out of order, with gaps and a second parent. Project order
// must survive the upgrade while each sibling list starts independently.
async function seed(
  sqlite: boolean,
  run: (text: string, values: (string | number | null)[]) => Promise<unknown>,
) {
  const org = crypto.randomUUID();
  const project = crypto.randomUUID();
  const user = crypto.randomUUID();
  const state = crypto.randomUUID();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  await run("insert into organisations (id,provider,external_id) values ($1,'dev','ordering')", [
    org,
  ]);
  await run(
    "insert into users (id,organisation_id,subject,display_name) values ($1,$2,'owner@example.test','Owner')",
    [user, org],
  );
  await run(
    `insert into projects (id,organisation_id,key,name,lead_id,created_by_user_id,default_state_id)
    values ($1,$2,'NAV','Navigation',$3,$3,$4)`,
    [project, org, user, state],
  );
  await run(
    `insert into workflow_states (id,organisation_id,project_id,name,type,position${sqlite ? ",name_key" : ""})
    values ($1,$2,$3,'Todo','unstarted',1${sqlite ? ",'todo'" : ""})`,
    [state, org, project],
  );
  for (const [id, n, parent] of [
    [first, 1, null],
    [second, 2, null],
    [crypto.randomUUID(), 9, first],
    [crypto.randomUUID(), 5, second],
    [crypto.randomUUID(), 4, first],
  ] as const) {
    await run(
      `insert into issues (id,organisation_id,project_id,number,identifier,type,parent_id,state_id,created_by_id,
      title,summary${sqlite ? ",title_key,summary_key" : ""})
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Course','Route'${sqlite ? ",'course','route'" : ""})`,
      [id, org, project, n, `NAV-${n}`, parent ? "issue" : "tracker", parent, state, user],
    );
  }
}

const ranks = `select number, cast(project_rank as integer) as project,
  cast(sub_issue_rank as integer) as sibling from issues order by project_rank`;
const step = 1_048_576;
const expected = [
  { number: 1, project: step, sibling: null },
  { number: 2, project: 2 * step, sibling: null },
  { number: 4, project: 4 * step, sibling: step },
  { number: 5, project: 5 * step, sibling: step },
  { number: 9, project: 9 * step, sibling: 2 * step },
];

test("SQLite backfills project and sibling positions independently", () =>
  beforeOrdering(sqliteMigrationsFolder, async (earlier) => {
    const path = join(earlier, "issues.sqlite");
    await Effect.runPromise(migrateSqlite(path, earlier));
    {
      using db = new Database(path);
      await seed(true, (sql, args) => Promise.resolve(db.query(sql).run(...args)));
    }
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using db = new Database(path);
    expect(db.query(ranks).all()).toEqual(expected);
    expect(db.query("pragma foreign_key_check").all()).toEqual([]);
  }));

test.skipIf(!testDatabase)("PostgreSQL backfills project and sibling positions independently", () =>
  beforeOrdering(postgresMigrationsFolder, async (earlier) => {
    const db = await isolatedDatabase("issue_order", false);
    try {
      await applyMigrations(db.url, earlier);
      await seed(false, (sql, args) => db.client.query(sql, args));
      await applyMigrations(db.url);
      expect((await db.client.query(ranks)).rows).toEqual(expected);
    } finally {
      await db.drop();
    }
  }),
);
