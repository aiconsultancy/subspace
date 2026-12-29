import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

const migration = "20261227121839_document_homes";
type Engine = "postgres" | "sqlite";
type Value = string | number | null;
type Row = Record<string, unknown>;
type Query = <R extends Row = Row>(sql: string, ...args: Value[]) => Promise<R[]>;

const documentRows = (query: Query) =>
  query<Row & { id: string }>("SELECT * FROM project_documents ORDER BY id");
const revisionRows = (query: Query) =>
  query<Row & { id?: string; document_id: string; number: number; author_id: string | null }>(
    "SELECT * FROM project_document_revisions ORDER BY document_id, number",
  );
const linkRows = (query: Query) =>
  query("SELECT * FROM project_document_references ORDER BY project_id, document_id");
const draftRows = (query: Query) => query("SELECT * FROM document_drafts ORDER BY author_id");

async function verifyUpgrade(engine: Engine, query: Query, upgrade: () => Promise<void>) {
  async function seedProject(key: string) {
    const org = crypto.randomUUID();
    const author = crypto.randomUUID();
    const project = crypto.randomUUID();
    const initiative = crypto.randomUUID();
    await query(
      "INSERT INTO organisations (id, provider, external_id) VALUES ($1, 'dev', $2)",
      org,
      key,
    );
    await query(
      "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, 'owner@example.com', 'Owner')",
      author,
      org,
    );
    await query(
      "INSERT INTO initiatives (id, organisation_id, name, owner_id) VALUES ($1, $2, $3, $4)",
      initiative,
      org,
      key,
      author,
    );
    await query(
      `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
       VALUES ($1, $2, $3, $3, $4, $4, $5)`,
      project,
      org,
      key,
      author,
      crypto.randomUUID(),
    );
    return { org, author, project, initiative };
  }

  const { org, author, project, initiative } = await seedProject("NAV");
  const foreign = await seedProject("MAP");
  const editor = crypto.randomUUID();
  await query(
    "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, 'editor@example.com', 'Editor')",
    editor,
    org,
  );
  const other = crypto.randomUUID();
  await query(
    `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
     VALUES ($1, $2, 'SEA', 'Sea', $3, $3, $4)`,
    other,
    org,
    author,
    crypto.randomUUID(),
  );
  const sourceValue = (sources: string[]) =>
    engine === "postgres" ? `{${sources.join(",")}}` : JSON.stringify(sources);
  const expectedHomes = new Map<string, string | null>();
  for (const sources of [
    [],
    [project],
    [project, other],
    [crypto.randomUUID()],
    [project, project],
    [foreign.project],
  ]) {
    const document = crypto.randomUUID();
    expectedHomes.set(document, sources.length === 1 && sources[0] === project ? project : null);
    await query(
      `INSERT INTO project_documents (id, organisation_id, author_id, source_project_ids, version, revision_number)
       VALUES ($1, $2, $3, $4, 8, 3)`,
      document,
      org,
      author,
      sourceValue(sources),
    );
    await query(
      `INSERT INTO project_document_revisions (organisation_id, document_id, number, title, content, author_id)
       VALUES ($1, $2, 1, 'First', 'First body', $3),
              ($1, $2, 2, 'Second', 'Second body', NULL),
              ($1, $2, 3, 'Third', 'Third body', $4)`,
      org,
      document,
      sources.length ? null : editor,
      editor,
    );
    await query(
      "INSERT INTO project_document_references (organisation_id, project_id, document_id) VALUES ($1, $2, $3)",
      org,
      other,
      document,
    );
  }
  const single = [...expectedHomes].find(([, home]) => home === project)![0];
  await query(
    `INSERT INTO document_drafts (organisation_id, project_document_id, author_id, token, base_revision, title, content)
     VALUES ($1, $2, $3, $4, 3, 'Private title', 'Private text')`,
    org,
    single,
    editor,
    crypto.randomUUID(),
  );
  await query("UPDATE project_documents SET archived_at = created_at WHERE id = $1", single);
  const before = {
    documents: await documentRows(query),
    revisions: await revisionRows(query),
    links: await linkRows(query),
    drafts: await draftRows(query),
  };

  await upgrade();
  const documents = await documentRows(query);
  for (const { id, home_project_id, home_initiative_id } of documents) {
    expect(home_project_id).toBe(expectedHomes.get(id));
    expect(home_initiative_id).toBeNull();
  }
  expect(
    documents.map(({ home_project_id: _project, home_initiative_id: _initiative, ...row }) => row),
  ).toEqual(before.documents);
  const revisions = await revisionRows(query);
  const ids = revisions.map(({ id }) => id);
  expect(new Set(ids).size).toBe(before.revisions.length);
  for (const id of ids)
    expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(revisions.map(({ id: _id, ...row }) => row)).toEqual(
    before.revisions.map((row) =>
      row.number === 1 && row.author_id === null ? { ...row, author_id: author } : row,
    ),
  );
  expect(await linkRows(query)).toEqual(before.links);
  expect(await draftRows(query)).toEqual(before.drafts);
  await upgrade();
  expect(await revisionRows(query)).toEqual(revisions);

  await expect(
    query("UPDATE project_documents SET home_initiative_id = $1 WHERE id = $2", initiative, single),
  ).rejects.toThrow(/project_documents_one_home/);
  await expect(
    query(
      "UPDATE project_documents SET home_project_id = $1 WHERE id = $2",
      foreign.project,
      single,
    ),
  ).rejects.toThrow(/foreign key/i);
  await expect(
    query(
      "UPDATE project_documents SET home_project_id = NULL, home_initiative_id = $1 WHERE id = $2",
      foreign.initiative,
      single,
    ),
  ).rejects.toThrow(/foreign key/i);
  await expect(query("DELETE FROM projects WHERE id = $1", project)).rejects.toThrow(
    /foreign key/i,
  );
  await query(
    "UPDATE project_documents SET home_project_id = NULL, home_initiative_id = $1 WHERE id = $2",
    initiative,
    single,
  );
  await expect(query("DELETE FROM initiatives WHERE id = $1", initiative)).rejects.toThrow(
    /foreign key/i,
  );
  const updateId = (id: Value) =>
    query(
      "UPDATE project_document_revisions SET id = $1 WHERE document_id = $2 AND number = 1",
      id,
      single,
    );
  await expect(updateId(null)).rejects.toThrow(/not.null/i);
  await expect(updateId(revisions.find((row) => row.document_id !== single)!.id!)).rejects.toThrow(
    /unique/i,
  );
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `preserves project document rows on ${engine} upgrade`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "subspace-document-homes-"));
      const folder = join(root, "migrations");
      const source = engine === "postgres" ? postgresMigrationsFolder : sqliteMigrationsFolder;
      const add = (name: string) => symlink(join(source, name), join(folder, name), "dir");
      try {
        await mkdir(folder);
        await Promise.all(
          (await readdir(source)).filter((name) => name < migration || name === "legacy").map(add),
        );
        if (engine === "postgres") {
          const fixture = await isolatedDatabase("project_document_homes", false);
          try {
            await applyMigrations(fixture.url, folder);
            const query: Query = async (statement, ...args) =>
              (await fixture.client.query(statement, args)).rows;
            await verifyUpgrade(engine, query, async () => {
              await add(migration).catch((error) => {
                if (error.code !== "EEXIST") throw error;
              });
              await applyMigrations(fixture.url, folder);
            });
          } finally {
            await fixture.drop();
          }
        } else {
          const path = join(root, "subspace.db");
          await Effect.runPromise(migrateSqlite(path, folder));
          using client = new Sqlite(path);
          client.run("PRAGMA foreign_keys = ON");
          const query: Query = async <R extends Row>(statement: string, ...args: Value[]) =>
            client.query<R, Value[]>(statement).all(...args);
          await verifyUpgrade(engine, query, async () => {
            await add(migration).catch((error) => {
              if (error.code !== "EEXIST") throw error;
            });
            await Effect.runPromise(migrateSqlite(path, folder));
          });
          expect(client.query("PRAGMA foreign_key_check").all()).toEqual([]);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
