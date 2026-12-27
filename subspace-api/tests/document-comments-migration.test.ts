import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdir, readdir, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Row = Record<string, unknown>;
type Values = Record<string, string | null>;
type Query = (sql: string, ...args: (string | null)[]) => Promise<Row[]>;

async function verifyUpgrade(query: Query, upgrade: () => Promise<void>, sqlite: boolean) {
  const id = () => crypto.randomUUID();
  const [org, user, otherOrg, otherUser, project, state] = [id(), id(), id(), id(), id(), id()];
  const [issue, decision, document, otherDocument] = [id(), id(), id(), id()];
  /** Inserts a row, with the search keys that only SQLite stores beside the text. */
  const insert = (table: string, row: Values, keys: Values = {}) => {
    const values = sqlite ? { ...row, ...keys } : row;
    const names = Object.keys(values);
    const places = names.map((_, index) => `$${index + 1}`);
    return query(
      `INSERT INTO ${table} (${names.join(", ")}) VALUES (${places.join(", ")})`,
      ...Object.values(values),
    );
  };
  for (const [organisation, person, text] of [
    [org, user, document],
    [otherOrg, otherUser, otherDocument],
  ] as const) {
    await insert("organisations", { id: organisation, provider: "dev", external_id: organisation });
    await insert("users", {
      id: person,
      organisation_id: organisation,
      subject: "alex@example.com",
      display_name: "Alex",
    });
    await insert("project_documents", {
      id: text,
      organisation_id: organisation,
      author_id: person,
    });
    await insert("project_document_revisions", {
      organisation_id: organisation,
      document_id: text,
      number: "1",
      title: "Plan",
      content: "Text",
      author_id: person,
    });
  }
  await insert("projects", {
    id: project,
    organisation_id: org,
    key: "NAV",
    name: "Navigation",
    lead_id: user,
    created_by_user_id: user,
    default_state_id: state,
  });
  await insert(
    "workflow_states",
    {
      id: state,
      organisation_id: org,
      project_id: project,
      name: "Open",
      type: "unstarted",
      position: "0",
    },
    { name_key: "open" },
  );
  await insert(
    "issues",
    {
      id: issue,
      organisation_id: org,
      project_id: project,
      number: "1",
      identifier: "NAV-1",
      title: "Plot a course",
      summary: "",
      state_id: state,
      created_by_id: user,
    },
    { title_key: "plot a course", summary_key: "" },
  );
  await insert(
    "project_decisions",
    {
      id: decision,
      organisation_id: org,
      project_id: project,
      recorded_by_id: user,
      identifier: "D-00001-NAV",
      title: "Route",
      decision: "Sail",
      status: "accepted",
      made_by_type: "human",
      decided_on: "2026-12-01",
    },
    {
      title_key: "route",
      decision_key: "sail",
      context_key: "",
      why_key: "",
      implications_key: "",
      alternatives_key: "",
    },
  );
  const notify = (target: Values, type = "mentioned") =>
    insert("issue_notifications", {
      organisation_id: org,
      user_id: user,
      change_id: id(),
      type,
      title: "Plan",
      body: "Alex mentioned you.",
      ...target,
    });
  await notify({ project_id: project, issue_id: issue, comment_id: id(), actor_user_id: user });
  await notify({ project_id: project, decision_id: decision }, "decisionCommentAdded");
  await notify({ project_id: project, decision_id: decision, issue_id: issue });
  await query("UPDATE issue_notifications SET read_at = created_at WHERE comment_id IS NOT NULL");

  const tables = ["project_documents", "project_document_revisions", "project_decisions", "issues"];
  const rows = async () => ({
    notifications: await query("SELECT * FROM issue_notifications ORDER BY id"),
    others: await Promise.all(tables.map((name) => query(`SELECT * FROM ${name} ORDER BY id`))),
  });
  const before = await rows();
  expect(before.notifications).toHaveLength(3);

  await upgrade();
  expect(await rows()).toEqual({
    ...before,
    notifications: before.notifications.map((row) => ({ ...row, document_id: null })),
  });

  await notify({ project_id: project, issue_id: issue });
  await notify({ document_id: document }, "documentRevisionAdded");
  const incomplete: Values[] = [{}, { project_id: project }, { issue_id: issue }];
  for (const target of incomplete)
    await expect(notify(target)).rejects.toThrow(/issue_notifications_target/);
  await expect(notify({ document_id: otherDocument })).rejects.toThrow(/foreign key/i);

  const comment = (row: Values) =>
    insert("document_comments", {
      organisation_id: org,
      document_id: document,
      author_id: user,
      body: "Text",
      ...row,
    });
  const root = id();
  await comment({ id: root });
  await comment({ parent_comment_id: root });
  const second = id();
  await insert("project_documents", { id: second, organisation_id: org, author_id: user });
  await expect(comment({ document_id: second, parent_comment_id: root })).rejects.toThrow(
    /foreign key/i,
  );
  await expect(comment({ document_id: otherDocument })).rejects.toThrow(/foreign key/i);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `adds document comments to a filled ${engine} database and keeps its notifications`,
    async () => {
      const temporary = await isolatedSqliteDatabase();
      const root = dirname(temporary.path);
      const folder = join(root, "migrations");
      const source = engine === "postgres" ? postgresMigrationsFolder : sqliteMigrationsFolder;
      const add = (name: string) => symlink(join(source, name), join(folder, name), "dir");
      try {
        const entries = await readdir(source);
        const migration = entries.find((name) => name.endsWith("_document_comments"));
        if (!migration) throw new Error("Missing document comments migration.");
        await mkdir(folder);
        await Promise.all(entries.filter((name) => name < migration || name === "legacy").map(add));
        if (engine === "postgres") {
          const fixture = await isolatedDatabase("document_comments", false);
          try {
            await applyMigrations(fixture.url, folder);
            await verifyUpgrade(
              async (statement, ...args) => (await fixture.client.query(statement, args)).rows,
              async () => {
                await add(migration);
                await applyMigrations(fixture.url, folder);
              },
              false,
            );
          } finally {
            await fixture.drop();
          }
          return;
        }
        const path = join(root, "earlier.db");
        await Effect.runPromise(migrateSqlite(path, folder));
        using client = new Sqlite(path);
        client.run("PRAGMA foreign_keys = ON");
        await verifyUpgrade(
          async (statement, ...args) =>
            client.query<Row, (string | null)[]>(statement).all(...args),
          async () => {
            await add(migration);
            await Effect.runPromise(migrateSqlite(path, folder));
          },
          true,
        );
        expect(client.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
        expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
        // The rebuild of the table has to put its partial index back.
        const unread = `EXPLAIN QUERY PLAN SELECT 1 FROM issue_notifications
          WHERE organisation_id = '' AND user_id = '' AND read_at IS NULL`;
        expect(JSON.stringify(client.query(unread).all())).toContain(
          "issue_notifications_unread_idx",
        );
      } finally {
        await temporary.drop();
      }
    },
  );
}
