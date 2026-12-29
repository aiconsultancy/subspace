import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { migratePostgres, postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import {
  migrateSqlite,
  sqliteMigrationsFolder,
  sqliteMigrationStatus,
} from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

const suffix = "_decision_answer_provenance";
const ids = {
  org: "00000000-0000-4000-8000-00000000a001",
  owner: "00000000-0000-4000-8000-00000000a002",
  project: "00000000-0000-4000-8000-00000000a003",
  state: "00000000-0000-4000-8000-00000000a004",
  issue: "00000000-0000-4000-8000-00000000a005",
  decision: "00000000-0000-4000-8000-00000000a006",
  revision: "00000000-0000-4000-8000-00000000a007",
};

/** A migrations folder holding every migration before the answer provenance change. */
async function earlierFolder(folder: string) {
  const target = await mkdtemp(join(tmpdir(), "subspace-before-answer-provenance-"));
  const entries = await readdir(folder);
  expect(entries.filter((name) => name.endsWith(suffix))).toHaveLength(1);
  for (const name of entries.filter((entry) => !entry.endsWith(suffix)))
    await symlink(join(folder, name), join(target, name), "dir");
  return target;
}

type Row = Record<string, string | number | null>;
const insert = (client: Sqlite, table: string, row: Row) => {
  const columns = Object.keys(row);
  client
    .query(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    )
    .run(...Object.values(row));
};

function seedSqlite(client: Sqlite) {
  insert(client, "organisations", { id: ids.org, provider: "dev", external_id: "provenance" });
  insert(client, "users", {
    id: ids.owner,
    organisation_id: ids.org,
    subject: "owner@example.com",
    display_name: "Owner",
  });
  insert(client, "projects", {
    id: ids.project,
    organisation_id: ids.org,
    key: "NAV",
    name: "Navigation",
    lead_id: ids.owner,
    created_by_user_id: ids.owner,
    default_state_id: ids.state,
  });
  const state = workflowStateNameValues({ name: "Todo" });
  insert(client, "workflow_states", {
    id: ids.state,
    organisation_id: ids.org,
    project_id: ids.project,
    name: state.name,
    name_key: state.nameKey,
    type: "unstarted",
    position: 1,
  });
  const issue = issueTextValues({ title: "Route", summary: "Pick a route" });
  insert(client, "issues", {
    id: ids.issue,
    organisation_id: ids.org,
    project_id: ids.project,
    number: 1,
    identifier: "NAV-1",
    title: issue.title,
    title_key: issue.titleKey,
    summary: issue.summary,
    summary_key: issue.summaryKey,
    description: issue.description,
    description_key: issue.descriptionKey,
    state_id: ids.state,
    created_by_id: ids.owner,
  });
  const text = decisionTextValues({ title: "Pick a route", decision: "Use the pilot route." });
  insert(client, "project_decisions", {
    id: ids.decision,
    organisation_id: ids.org,
    identifier: "D-00001-NAV",
    project_id: ids.project,
    recorded_by_id: ids.owner,
    title: text.title,
    title_key: text.titleKey,
    decision: text.decision,
    decision_key: text.decisionKey,
    context_key: text.contextKey,
    why_key: text.whyKey,
    implications_key: text.implicationsKey,
    alternatives_key: text.alternativesKey,
    decided_on: "2026-12-01",
    status: "accepted",
    selected_option_id: "pilot",
    answer_notes: "Keep the pilot.",
    chat_answer_source: JSON.stringify({ kind: "ircMessage", reference: "msg-1" }),
    made_by_type: "human",
    made_by_user_id: ids.owner,
  });
  insert(client, "project_decision_issues", {
    organisation_id: ids.org,
    decision_id: ids.decision,
    issue_id: ids.issue,
  });
  insert(client, "project_decision_revisions", {
    id: ids.revision,
    organisation_id: ids.org,
    decision_id: ids.decision,
    number: 1,
    snapshot: JSON.stringify({ title: "Pick a route" }),
    saved_by: JSON.stringify({ userId: ids.owner }),
    changed_fields: JSON.stringify(["created"]),
  });
}

test("SQLite adds answer provenance by rebuilding decisions without losing their links, revisions or answers", async () => {
  const earlier = await earlierFolder(sqliteMigrationsFolder);
  const path = join(earlier, "subspace.db");
  try {
    await Effect.runPromise(migrateSqlite(path, earlier));
    {
      using client = new Sqlite(path);
      client.run("PRAGMA foreign_keys = ON");
      seedSqlite(client);
    }
    expect(await Effect.runPromise(sqliteMigrationStatus(path, sqliteMigrationsFolder))).toEqual({
      pending: (await readdir(sqliteMigrationsFolder)).filter((name) => name.endsWith(suffix)),
      unknown: 0,
    });
    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));
    using client = new Sqlite(path);
    client.run("PRAGMA foreign_keys = ON");
    expect(
      client
        .query(
          "SELECT identifier, status, selected_option_id, answer_notes, chat_answer_source, answer_provenance FROM project_decisions",
        )
        .all(),
    ).toEqual([
      {
        identifier: "D-00001-NAV",
        status: "accepted",
        selected_option_id: "pilot",
        answer_notes: "Keep the pilot.",
        chat_answer_source: JSON.stringify({ kind: "ircMessage", reference: "msg-1" }),
        answer_provenance: null,
      },
    ]);
    expect(client.query("SELECT issue_id FROM project_decision_issues").all()).toEqual([
      { issue_id: ids.issue },
    ]);
    expect(client.query("SELECT id FROM project_decision_revisions").all()).toEqual([
      { id: ids.revision },
    ]);
    expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(client.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const provenance = (value: string) =>
      client
        .query("UPDATE project_decisions SET answer_provenance = ? WHERE id = ?")
        .run(value, ids.decision);
    expect(() => provenance('["decisions"]')).toThrow(/project_decisions_answer_provenance_json/);
    expect(() => provenance("not json")).toThrow(/project_decisions_answer_provenance_json/);
    provenance(JSON.stringify({ channel: "irc" }));
    expect(client.query("SELECT answer_provenance FROM project_decisions").get()).toEqual({
      answer_provenance: JSON.stringify({ channel: "irc" }),
    });
  } finally {
    await rm(earlier, { recursive: true, force: true });
  }
});

test.skipIf(!testDatabase)(
  "PostgreSQL adds answer provenance to existing decisions as null",
  async () => {
    const database = await isolatedDatabase("answer_provenance_migration", false);
    const earlier = await earlierFolder(postgresMigrationsFolder);
    try {
      await applyMigrations(database.url, earlier);
      const { client } = database;
      await client.query(
        "INSERT INTO organisations (id, provider, external_id) VALUES ($1, 'dev', 'provenance')",
        [ids.org],
      );
      await client.query(
        "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, 'owner@example.com', 'Owner')",
        [ids.owner, ids.org],
      );
      await client.query(
        `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
         VALUES ($1, $2, 'NAV', 'Navigation', $3, $3, $4)`,
        [ids.project, ids.org, ids.owner, ids.state],
      );
      await client.query(
        `INSERT INTO project_decisions
         (id, organisation_id, project_id, recorded_by_id, identifier, title, decision, decided_on, made_by_type, status)
         VALUES ($1, $2, $3, $4, 'D-00001-NAV', 'Pick a route', 'Use the pilot route.', '2026-12-01', 'human', 'accepted')`,
        [ids.decision, ids.org, ids.project, ids.owner],
      );
      for (let attempt = 0; attempt < 2; attempt++)
        await Effect.runPromise(
          Effect.flatMap(Database, (db) =>
            migratePostgres(db, { admission: { close: Effect.void } }),
          ).pipe(Effect.provide(databaseLayer(database.url, 2))),
        );
      expect(
        (await client.query("SELECT identifier, status, answer_provenance FROM project_decisions"))
          .rows,
      ).toEqual([{ identifier: "D-00001-NAV", status: "accepted", answer_provenance: null }]);
    } finally {
      await rm(earlier, { recursive: true, force: true });
      await database.drop();
    }
  },
);
