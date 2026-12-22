import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import {
  migrateSqlite,
  sqliteMigrationsFolder,
  sqliteMigrationStatus,
} from "../src/db/sqlite-migrations";

const suffix = "_issue_assigned_notifications";
const createdAt = Date.UTC(2026, 0, 1, 10);
const readAt = Date.UTC(2026, 0, 1, 11);

function seedSqlite(client: Sqlite) {
  const org = crypto.randomUUID();
  const user = crypto.randomUUID();
  const project = crypto.randomUUID();
  const state = crypto.randomUUID();
  const issue = crypto.randomUUID();
  client.run("INSERT INTO organisations (id, provider, external_id) VALUES (?, 'dev', 'example')", [
    org,
  ]);
  client.run(
    "INSERT INTO users (id, organisation_id, subject, display_name) VALUES (?, ?, 'alex@example.com', 'Alex')",
    [user, org],
  );
  client.run(
    `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
     VALUES (?, ?, 'ACME', 'Example', ?, ?, ?)`,
    [project, org, user, user, state],
  );
  const workflow = workflowStateNameValues({ name: "Todo" });
  client.run(
    `INSERT INTO workflow_states (id, organisation_id, project_id, name, name_key, type, position)
     VALUES (?, ?, ?, ?, ?, 'unstarted', 1)`,
    [state, org, project, workflow.name, workflow.nameKey],
  );
  const text = issueTextValues({ title: "Check the report", summary: "Review the figures" });
  client.run(
    `INSERT INTO issues (id, organisation_id, project_id, state_id, created_by_id, identifier, number, title, title_key, summary, summary_key)
     VALUES (?, ?, ?, ?, ?, 'ACME-12', 12, ?, ?, ?, ?)`,
    [issue, org, project, state, user, text.title, text.titleKey, text.summary, text.summaryKey],
  );
  return { org, user, project, issue };
}

function insertNotice(
  client: Sqlite,
  { org, user, project, issue }: ReturnType<typeof seedSqlite>,
  type: "mentioned" | "issueAssigned",
) {
  const id = crypto.randomUUID();
  client.run(
    `INSERT INTO issue_notifications
     (id, organisation_id, user_id, issue_id, project_id, change_id, type, title, body, read_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Check the report', 'Check the figures.', ?, ?)`,
    [id, org, user, issue, project, crypto.randomUUID(), type, readAt, createdAt],
  );
  return id;
}

test("SQLite keeps existing inbox rows and their timestamps when adding assignment notices", async () => {
  const directory = await mkdtemp(join(tmpdir(), "subspace-notification-upgrade-"));
  const earlier = join(directory, "earlier");
  const path = join(directory, "subspace.db");
  try {
    await mkdir(earlier);
    const entries = await readdir(sqliteMigrationsFolder);
    const assignment = entries.find((name) => name.endsWith(suffix));
    if (!assignment) throw new Error("The assignment notification migration is missing.");
    for (const name of entries.filter((entry) => entry === "legacy" || entry < assignment))
      await symlink(join(sqliteMigrationsFolder, name), join(earlier, name), "dir");

    await Effect.runPromise(migrateSqlite(path, earlier));
    const { issue, original } = (() => {
      using client = new Sqlite(path);
      client.run("PRAGMA foreign_keys = ON");
      const issue = seedSqlite(client);
      const id = insertNotice(client, issue, "mentioned");
      const original = client.query("SELECT * FROM issue_notifications WHERE id = ?").get(id);
      expect(original).toMatchObject({
        id,
        type: "mentioned",
        read_at: readAt,
        created_at: createdAt,
      });
      return { issue, original };
    })();

    await symlink(join(sqliteMigrationsFolder, assignment), join(earlier, assignment), "dir");
    await Effect.runPromise(migrateSqlite(path, earlier));
    expect(await Effect.runPromise(sqliteMigrationStatus(path, earlier))).toEqual({
      pending: [],
      unknown: 0,
    });
    using client = new Sqlite(path);
    client.run("PRAGMA foreign_keys = ON");
    expect(client.query("SELECT * FROM issue_notifications").all()).toEqual([original]);
    const id = insertNotice(client, issue, "issueAssigned");
    expect(client.query("SELECT type FROM issue_notifications WHERE id = ?").get(id)).toEqual({
      type: "issueAssigned",
    });
    expect(client.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
