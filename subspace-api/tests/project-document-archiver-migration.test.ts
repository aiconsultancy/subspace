import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

const migration = "20261227125245_document_archiver_and_restores";
type Row = Record<string, unknown>;
type Query = (sql: string, ...args: (string | null)[]) => Promise<Row[]>;

async function verifyUpgrade(
  query: Query,
  upgrade: () => Promise<void>,
  addIssueLinks: () => Promise<void>,
  sqlite = false,
) {
  const [org, foreignOrg, author, foreignAuthor, project, initiative] = Array.from(
    { length: 6 },
    () => crypto.randomUUID(),
  ) as [string, string, string, string, string, string];
  for (const [id, user] of [
    [org, author],
    [foreignOrg, foreignAuthor],
  ] as const) {
    await query(
      "INSERT INTO organisations (id, provider, external_id) VALUES ($1, 'dev', $2)",
      id,
      user,
    );
    await query(
      "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, 'owner@example.com', 'Owner')",
      user,
      id,
    );
  }
  await query(
    "INSERT INTO initiatives (id, organisation_id, name, owner_id) VALUES ($1, $2, 'Harbour', $3)",
    initiative,
    org,
    author,
  );
  await query(
    `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
     VALUES ($1, $2, 'NAV', 'Navigation', $3, $3, $4)`,
    project,
    org,
    author,
    crypto.randomUUID(),
  );
  const homes = [
    [project, null],
    [null, initiative],
    [null, null],
  ] as const;
  for (const [homeProject, homeInitiative] of homes) {
    const document = crypto.randomUUID();
    await query(
      `INSERT INTO project_documents (id, organisation_id, author_id, home_project_id, home_initiative_id, version, revision_number)
       VALUES ($1, $2, $3, $4, $5, 5, 1)`,
      document,
      org,
      author,
      homeProject,
      homeInitiative,
    );
    await query(
      `INSERT INTO project_document_revisions (organisation_id, document_id, number, title, content, author_id)
       VALUES ($1, $2, 1, 'Plan', 'Text', $3)`,
      org,
      document,
      author,
    );
    await query(
      "INSERT INTO project_document_references (organisation_id, project_id, document_id) VALUES ($1, $2, $3)",
      org,
      project,
      document,
    );
    await query(
      `INSERT INTO document_drafts (organisation_id, project_document_id, author_id, token, base_revision, title, content)
       VALUES ($1, $2, $3, $4, 1, 'Private title', 'Private text')`,
      org,
      document,
      author,
      crypto.randomUUID(),
    );
  }
  await query(
    "UPDATE project_documents SET archived_at = created_at WHERE home_project_id = $1",
    project,
  );
  const rows = async () => ({
    documents: await query("SELECT * FROM project_documents ORDER BY id"),
    revisions: await query("SELECT * FROM project_document_revisions ORDER BY id"),
    links: await query("SELECT * FROM project_document_references ORDER BY document_id"),
    drafts: await query("SELECT * FROM document_drafts ORDER BY token"),
  });
  const before = await rows();
  expect(before.documents).toHaveLength(homes.length);

  await upgrade();
  expect(await rows()).toEqual({
    ...before,
    documents: before.documents.map((row) => ({ ...row, archived_by_id: null })),
    revisions: before.revisions.map((row) => ({ ...row, restored_from_number: null })),
  });
  await expect(
    query("UPDATE project_documents SET archived_by_id = $1", foreignAuthor),
  ).rejects.toThrow(/foreign key/i);
  await query("UPDATE project_documents SET archived_by_id = $1", author);
  await expect(
    query(
      "UPDATE project_documents SET home_project_id = $1, home_initiative_id = $2",
      project,
      initiative,
    ),
  ).rejects.toThrow(/project_documents_one_home/);

  const issue = crypto.randomUUID();
  const state = crypto.randomUUID();
  await query(
    `INSERT INTO workflow_states (id, organisation_id, project_id, name, type, position${sqlite ? ", name_key" : ""})
     VALUES ($1, $2, $3, 'Open', 'unstarted', 0${sqlite ? ", 'open'" : ""})`,
    state,
    org,
    project,
  );
  await query(
    `INSERT INTO issues (id, organisation_id, project_id, number, identifier, title, summary, state_id, created_by_id${sqlite ? ", title_key, summary_key" : ""})
     VALUES ($1, $2, $3, 1, 'NAV-1', 'Plot a course', '', $4, $5${sqlite ? ", 'plot a course', ''" : ""})`,
    issue,
    org,
    project,
    state,
    author,
  );
  const populated = await rows();
  const issueRows = () => query("SELECT * FROM issues ORDER BY id");
  const originalIssues = await issueRows();
  await addIssueLinks();
  expect(await rows()).toEqual(populated);
  expect(await issueRows()).toEqual(originalIssues);
  expect(await query("SELECT * FROM issue_document_references")).toEqual([]);

  const doc = String(populated.documents[0]?.id);
  const link = (organisationId: string, issueId: string, documentId: string) =>
    query(
      "INSERT INTO issue_document_references (organisation_id, issue_id, document_id) VALUES ($1, $2, $3)",
      organisationId,
      issueId,
      documentId,
    );
  await expect(link(foreignOrg, issue, doc)).rejects.toThrow(/foreign key/i);
  await expect(link(org, crypto.randomUUID(), doc)).rejects.toThrow(/foreign key/i);
  await expect(link(org, issue, crypto.randomUUID())).rejects.toThrow(/foreign key/i);
  await link(org, issue, doc);
  await expect(link(org, issue, doc)).rejects.toThrow(/unique/i);
  await query("DELETE FROM issues WHERE id = $1", issue);
  expect(await query("SELECT * FROM issue_document_references")).toEqual([]);
  expect(await rows()).toEqual(populated);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `adds document history metadata and issue links on ${engine} without losing existing rows`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "subspace-document-archiver-"));
      const folder = join(root, "migrations");
      const source = engine === "postgres" ? postgresMigrationsFolder : sqliteMigrationsFolder;
      const add = (name: string) => symlink(join(source, name), join(folder, name), "dir");
      try {
        const entries = await readdir(source);
        const issueLinks = entries.find((name) => name.endsWith("_issue_document_references"));
        if (!issueLinks) throw new Error("Missing issue document references migration.");
        await mkdir(folder);
        await Promise.all(entries.filter((name) => name < migration || name === "legacy").map(add));
        if (engine === "postgres") {
          const fixture = await isolatedDatabase("project_document_archiver", false);
          try {
            await applyMigrations(fixture.url, folder);
            const query: Query = async (statement, ...args) =>
              (await fixture.client.query(statement, args)).rows;
            await verifyUpgrade(
              query,
              async () => {
                await add(migration);
                await applyMigrations(fixture.url, folder);
              },
              async () => {
                await add(issueLinks);
                await applyMigrations(fixture.url, folder);
              },
            );
          } finally {
            await fixture.drop();
          }
          return;
        }
        const path = join(root, "subspace.db");
        await Effect.runPromise(migrateSqlite(path, folder));
        using client = new Sqlite(path);
        client.run("PRAGMA foreign_keys = ON");
        const query: Query = async (statement, ...args) =>
          client.query<Row, (string | null)[]>(statement).all(...args);
        await verifyUpgrade(
          query,
          async () => {
            await add(migration);
            await Effect.runPromise(migrateSqlite(path, folder));
          },
          async () => {
            await add(issueLinks);
            await Effect.runPromise(migrateSqlite(path, folder));
          },
          true,
        );
        // The rebuild drops the table's triggers, which the migration has to put back.
        for (const write of [
          "UPDATE project_documents SET source_project_ids = '[\"not a UUID\"]'",
          `INSERT INTO project_documents (organisation_id, author_id, source_project_ids)
           SELECT organisation_id, author_id, '["not a UUID"]' FROM project_documents LIMIT 1`,
        ])
          expect(() => client.run(write)).toThrow(/project_documents_source_project_ids_uuid/);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
