import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

async function beforeAttribution(folder: string, run: (earlier: string) => Promise<void>) {
  const earlier = await mkdtemp(join(tmpdir(), "before-attribution-"));
  try {
    const entries = await readdir(folder);
    const migration = entries.find((name) => name.endsWith("_issue_attribution"));
    if (!migration) throw new Error("Missing issue attribution migration");
    for (const name of entries.filter((entry) => entry === "legacy" || entry < migration))
      await symlink(join(folder, name), join(earlier, name), "dir");
    await run(earlier);
  } finally {
    await rm(earlier, { recursive: true, force: true });
  }
}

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
  await run("insert into organisations (id,provider,external_id) values ($1,'dev','attribution')", [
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
  const issue = crypto.randomUUID();
  for (const [id, name] of [
    [first, "Pilot"],
    [second, "Helm"],
  ] as const) {
    await run(
      `insert into users (id, organisation_id, subject, display_name, agent_rank,
      agent_fleet, agent_model, registered_by_id${sqlite ? ",agent_name_key" : ""})
      values ($1,$2,$3,$3,'captain','north','example',$4${sqlite ? ",lower($3)" : ""})`,
      [id, org, name, user],
    );
  }
  await run(
    `insert into issues (id,organisation_id,project_id,number,identifier,state_id,created_by_id,assignee_id,
    title,summary${sqlite ? ",title_key,summary_key" : ""})
    values ($1,$2,$3,1,'NAV-1',$4,$5,$6,'Course','Route'${sqlite ? ",'course','route'" : ""})`,
    [issue, org, project, state, user, second],
  );
  await run(
    "insert into issue_todos (id, organisation_id, issue_id, created_by_id, text, position) values ($1,$2,$3,$4,'Read notes',1)",
    [crypto.randomUUID(), org, issue, user],
  );
  await run(
    `insert into uploads (id, organisation_id, issue_id, uploaded_by_id, kind, file_name, content_type, size_bytes, sha256)
    values ($1,$2,$3,$4,'file','notes.txt','text/plain',1,$5)`,
    [crypto.randomUUID(), org, issue, user, "a".repeat(64)],
  );
  for (const previousAssigneeId of [first, user, first]) {
    await run(
      `insert into issue_activity (id, organisation_id, issue_id, actor_id, kind, data)
      values ($1,$2,$3,$4,'issue.changed',$5)`,
      [crypto.randomUUID(), org, issue, user, JSON.stringify({ previousAssigneeId })],
    );
  }
}

const existingWork = `select t.text, t.relayed_crew, t.updated_relayed_crew, u.relayed_crew as uploader
  from issue_todos t join uploads u on u.issue_id=t.issue_id and u.organisation_id=t.organisation_id`;
const legacyWork = [
  { text: "Read notes", relayed_crew: null, updated_relayed_crew: null, uploader: null },
];

const workers = `select u.display_name as name, w.reason, i.version from issue_worked_by w
  join users u on u.id=w.user_id join issues i on i.id=w.issue_id order by name`;
const expected = [
  { name: "Helm", reason: "backfilled", version: 1 },
  { name: "Pilot", reason: "backfilled", version: 1 },
];

test("SQLite backfills current and previous agents only once", () =>
  beforeAttribution(sqliteMigrationsFolder, async (earlier) => {
    const path = join(earlier, "issues.sqlite");
    await Effect.runPromise(migrateSqlite(path, earlier));
    {
      using db = new Database(path);
      await seed(true, (sql, args) => Promise.resolve(db.query(sql).run(...args)));
    }
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using db = new Database(path);
    expect(db.query(existingWork).all()).toEqual(legacyWork);
    expect(db.query(workers).all()).toEqual(expected);
    expect(db.query("pragma foreign_key_check").all()).toEqual([]);
  }));

test.skipIf(!testDatabase)("PostgreSQL backfills current and previous agents only once", () =>
  beforeAttribution(postgresMigrationsFolder, async (earlier) => {
    const db = await isolatedDatabase("issue_attribution", false);
    try {
      await applyMigrations(db.url, earlier);
      await seed(false, (sql, args) => db.client.query(sql, args));
      await applyMigrations(db.url);
      expect((await db.client.query(existingWork)).rows).toEqual(legacyWork);
      expect((await db.client.query(workers)).rows).toEqual(expected);
    } finally {
      await db.drop();
    }
  }),
);
