import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

const ids = {
  org: crypto.randomUUID(),
  user: crypto.randomUUID(),
  owner: crypto.randomUUID(),
  fleet: crypto.randomUUID(),
  project: crypto.randomUUID(),
  state: crypto.randomUUID(),
  issue: crypto.randomUUID(),
  historical: crypto.randomUUID(),
  current: crypto.randomUUID(),
  notice: crypto.randomUUID(),
};

async function beforeDecisionCollaboration(folder: string, target: string) {
  const entries = await readdir(folder);
  const migration = entries.find((name) => name.endsWith("_decision_collaboration"));
  if (!migration) throw new Error("Missing the decision collaboration migration.");
  for (const name of entries.filter(
    (entry) => entry === "legacy" || (/^\d{14}_/u.test(entry) && entry < migration),
  ))
    await symlink(join(folder, name), join(target, name), "dir");
}

type Row = Record<string, string | number | null>;
type Run = (statement: string, params: (string | number | null)[]) => Promise<unknown>;

async function seed(run: Run, engine: "sqlite" | "postgres") {
  const insert = (table: string, row: Row) =>
    run(
      `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
        .map((_, index) => `$${index + 1}`)
        .join(", ")})`,
      Object.values(row),
    );
  const org = { organisation_id: ids.org };
  const sqlite = engine === "sqlite";
  await insert("organisations", { id: ids.org, provider: "dev", external_id: "example" });
  await insert("fleets", { ...org, id: ids.fleet, slug: "example", name: "Example" });
  await insert("users", {
    ...org,
    id: ids.owner,
    subject: "alex@example.com",
    display_name: "Alex",
  });
  await insert("users", {
    ...org,
    id: ids.user,
    subject: "sam@example.com",
    display_name: "Sam",
    agent_rank: "captain",
    registered_by_id: ids.owner,
    agent_fleet_id: ids.fleet,
    agent_fleet: "example",
    agent_irc_nick: "sam",
    username: "sam",
    agent_model: "example-model",
    ...(sqlite && { agent_name_key: "sam" }),
  });
  await insert("projects", {
    ...org,
    id: ids.project,
    key: "ACME",
    name: "Example project",
    lead_id: ids.owner,
    created_by_user_id: ids.owner,
    default_state_id: ids.state,
  });
  const project = { ...org, project_id: ids.project };
  await insert("workflow_states", {
    ...project,
    id: ids.state,
    name: "Todo",
    type: "unstarted",
    position: 1,
    ...(sqlite && { name_key: "todo" }),
  });
  await insert("issues", {
    ...project,
    id: ids.issue,
    number: 12,
    identifier: "ACME-12",
    title: "Example issue",
    summary: "Review the example.",
    state_id: ids.state,
    created_by_id: ids.user,
    ...(sqlite && { title_key: "example issue", summary_key: "review the example." }),
  });
  await insert("issue_notifications", {
    ...project,
    id: ids.notice,
    user_id: ids.user,
    issue_id: ids.issue,
    actor_user_id: ids.user,
    change_id: crypto.randomUUID(),
    type: "issueAssigned",
    title: "Example issue",
    body: "Alex assigned you an issue.",
    read_at: sqlite ? 1796112000000 : "2026-12-01T08:00:00Z",
  });
  for (const [id, identifier, status, version] of [
    [ids.historical, "D-00042-ACME", "superseded", 9],
    [ids.current, "D-00043-ACME", "rejected", 7],
  ] as const) {
    await insert("project_decisions", {
      ...project,
      id,
      identifier,
      status,
      version,
      recorded_by_id: ids.user,
      title: "Example decision",
      decision: "Choose an approach.",
      decided_on: "2026-12-01",
      made_by_type: "agent",
      ...(sqlite && {
        title_key: "example decision",
        decision_key: "choose an approach.",
        context_key: "",
        why_key: "",
        implications_key: "",
        alternatives_key: "",
      }),
    });
    await insert("decision_outcomes", {
      ...org,
      decision_id: id,
      fleet_id: ids.fleet,
      recorded_by_id: ids.user,
      recorded_by_rank: "captain",
      status: status === "superseded" ? "accepted" : status,
    });
  }
  await insert("project_decision_revisions", {
    ...org,
    decision_id: ids.historical,
    number: 4,
    snapshot: JSON.stringify({ status: "accepted" }),
    saved_by: JSON.stringify({ userId: ids.user }),
    changed_fields: JSON.stringify(["status"]),
  });
  await insert("project_decision_revisions", {
    ...org,
    decision_id: ids.historical,
    number: 9,
    snapshot: JSON.stringify({ status: "superseded" }),
    saved_by: JSON.stringify({ userId: ids.user }),
    changed_fields: JSON.stringify(["status"]),
  });
}

const versions = "SELECT status, version FROM decision_outcomes ORDER BY status";
const expected = [
  { status: "accepted", version: 4 },
  { status: "rejected", version: 7 },
];

test("SQLite upgrades populated outcomes and retains existing inbox rows", async () => {
  const directory = await mkdtemp(join(tmpdir(), "subspace-before-outcome-versions-"));
  const path = join(directory, "subspace.db");
  try {
    await beforeDecisionCollaboration(sqliteMigrationsFolder, directory);
    await Effect.runPromise(migrateSqlite(path, directory));
    let before: Row | null;
    {
      using client = new Sqlite(path);
      client.run("PRAGMA foreign_keys = ON");
      await seed(async (statement, params) => client.query(statement).run(...params), "sqlite");
      before = client.query<Row, []>("SELECT * FROM issue_notifications").get();
    }
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using client = new Sqlite(path);
    expect(client.query(versions).all()).toEqual(expected);
    expect(client.query("SELECT decision_id FROM issue_notifications").get()).toEqual({
      decision_id: null,
    });
    expect(client.query("SELECT * FROM issue_notifications").all()).toEqual([
      { ...before, decision_id: null, document_id: null },
    ]);
    expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.skipIf(!testDatabase)(
  "PostgreSQL backfills historical and current outcome versions",
  async () => {
    const database = await isolatedDatabase("outcome_version_migration", false);
    const directory = await mkdtemp(join(tmpdir(), "subspace-before-outcome-versions-"));
    try {
      await beforeDecisionCollaboration(postgresMigrationsFolder, directory);
      await applyMigrations(database.url, directory);
      await seed((statement, params) => database.client.query(statement, params), "postgres");
      const before = (await database.client.query("SELECT * FROM issue_notifications")).rows;
      await applyMigrations(database.url);
      expect((await database.client.query(versions)).rows).toEqual(expected);
      expect((await database.client.query("SELECT * FROM issue_notifications")).rows).toEqual([
        { ...before[0], decision_id: null, document_id: null },
      ]);
    } finally {
      await database.drop();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
