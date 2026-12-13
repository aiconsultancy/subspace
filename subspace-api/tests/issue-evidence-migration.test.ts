import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";

const suffix = "_issue_evidence";

/** An organisation, person, project and issue for the uploads to belong to. */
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
  return { org, user, issue };
}

/** One existing upload of each kind, as a database from before issue evidence holds them. */
function existingUploads(issue: string) {
  return [
    {
      id: crypto.randomUUID(),
      issue_id: null,
      source_issue_id: issue,
      chat_source_verified: 1,
      client_id: crypto.randomUUID(),
      kind: "chat",
      state: "ready",
      file_name: "shared.png",
      expires_at: Date.UTC(2027, 0, 1),
      purged_at: null,
    },
    {
      id: crypto.randomUUID(),
      issue_id: issue,
      source_issue_id: null,
      chat_source_verified: 0,
      client_id: null,
      kind: "image",
      state: "removed",
      file_name: "screen.png",
      expires_at: null,
      purged_at: null,
    },
    {
      id: crypto.randomUUID(),
      issue_id: issue,
      source_issue_id: null,
      chat_source_verified: 0,
      client_id: null,
      kind: "file",
      state: "deleted",
      file_name: "notes.txt",
      expires_at: null,
      purged_at: Date.UTC(2026, 5, 1),
    },
  ];
}

type Upload = ReturnType<typeof existingUploads>[number];
const columns = Object.keys(existingUploads(crypto.randomUUID())[0] ?? {}) as (keyof Upload)[];

test("the SQLite evidence migration keeps every existing upload as it was", async () => {
  const directory = await mkdtemp(join(tmpdir(), "subspace-evidence-upgrade-"));
  const earlier = join(directory, "earlier");
  const path = join(directory, "subspace.db");
  try {
    await mkdir(earlier);
    const entries = await readdir(sqliteMigrationsFolder);
    const evidence = entries.find((name) => name.endsWith(suffix));
    if (!evidence) throw new Error("The issue evidence migration is missing.");
    for (const name of entries.filter((entry) => entry === "legacy" || entry < evidence))
      await symlink(join(sqliteMigrationsFolder, name), join(earlier, name), "dir");
    await Effect.runPromise(migrateSqlite(path, earlier));

    const uploads = (() => {
      using client = new Sqlite(path);
      const { org, user, issue } = seedSqlite(client);
      const rows = existingUploads(issue);
      for (const row of rows)
        client.run(
          `INSERT INTO uploads (${columns.join(", ")}, organisation_id, uploaded_by_id, content_type, size_bytes, sha256)
           VALUES (${columns.map(() => "?").join(", ")}, ?, ?, 'image/png', 4, ?)`,
          [...columns.map((column) => row[column]), org, user, "0".repeat(64)],
        );
      return rows;
    })();

    await Effect.runPromise(migrateSqlite(path, sqliteMigrationsFolder));

    using client = new Sqlite(path, { readonly: true });
    const kept = client
      .query(
        `SELECT ${columns.join(", ")}, evidence_id, write_lease_until FROM uploads ORDER BY kind`,
      )
      .all();
    expect(kept).toEqual(
      uploads
        .map((row) => ({ ...row, evidence_id: null, write_lease_until: null }))
        .sort((a, b) => a.kind.localeCompare(b.kind)),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
