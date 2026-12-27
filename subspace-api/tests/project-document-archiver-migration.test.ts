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

async function verifyUpgrade(query: Query, upgrade: () => Promise<void>) {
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
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `adds the archiver and restored revision on ${engine} without losing document rows`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "subspace-document-archiver-"));
      const folder = join(root, "migrations");
      const source = engine === "postgres" ? postgresMigrationsFolder : sqliteMigrationsFolder;
      const add = (name: string) => symlink(join(source, name), join(folder, name), "dir");
      try {
        await mkdir(folder);
        await Promise.all(
          (await readdir(source)).filter((name) => name < migration || name === "legacy").map(add),
        );
        if (engine === "postgres") {
          const fixture = await isolatedDatabase("project_document_archiver", false);
          try {
            await applyMigrations(fixture.url, folder);
            const query: Query = async (statement, ...args) =>
              (await fixture.client.query(statement, args)).rows;
            await verifyUpgrade(query, async () => {
              await add(migration);
              await applyMigrations(fixture.url, folder);
            });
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
        await verifyUpgrade(query, async () => {
          await add(migration);
          await Effect.runPromise(migrateSqlite(path, folder));
        });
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
