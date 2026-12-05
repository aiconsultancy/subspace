import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

const forward = "20261203205444_initiative-daily-updates";

test("the forward SQLite migration keeps legacy PRs unobserved and triggers commit/rollback with their source writes", async () => {
  const db = new Database(":memory:");
  try {
    db.run("PRAGMA foreign_keys = ON");
    const apply = async (directory: string) => {
      const text = await readFile(
        new URL(`../drizzle-sqlite/legacy/${directory}/migration.sql`, import.meta.url),
        "utf8",
      );
      for (const statement of text.split("--> statement-breakpoint")) {
        if (statement.trim()) db.exec(statement);
      }
    };
    await apply("20261202231205_sqlite_baseline");
    await apply("20261202233416_validate-project-document-sources");
    const org = crypto.randomUUID();
    const pr = crypto.randomUUID();
    db.query("INSERT INTO organisations (id, provider, external_id) VALUES (?, 'dev', ?)").run(
      org,
      org,
    );
    db.query(`INSERT INTO github_pull_requests
      (id, organisation_id, repository, number, title, state, is_draft, head_branch,
       base_branch, github_updated_at, last_observed_at)
      VALUES (?, ?, 'example/legacy', 1, 'Legacy title', 'open', 0, 'feature', 'main', 1000, 2000)`).run(
      pr,
      org,
    );
    await apply(forward);
    const rows = () =>
      db
        .query("SELECT title, state, changed_at, observed_at FROM github_pull_request_activity")
        .all();
    expect(rows()).toEqual([]);
    db.run("UPDATE github_pull_requests SET last_observed_at = 3000");
    expect(rows()).toEqual([]);
    db.run("UPDATE github_pull_requests SET title = 'Observed title', last_observed_at = 4000");
    expect(rows()).toEqual([
      { title: "Observed title", state: "open", changed_at: 1000, observed_at: 4000 },
    ]);
    db.run("BEGIN IMMEDIATE");
    db.run("UPDATE github_pull_requests SET state = 'merged', last_observed_at = 5000");
    expect(rows()).toHaveLength(2);
    db.run("ROLLBACK");
    expect(rows()).toHaveLength(1);
    db.run("DELETE FROM github_pull_requests");
    expect(rows()).toEqual([]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    db.close();
  }
});
