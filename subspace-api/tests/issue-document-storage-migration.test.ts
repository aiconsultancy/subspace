import { Database as Sqlite } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationsFolder } from "../src/db/postgres-migrations";
import { migrateSqlite, sqliteMigrationsFolder } from "../src/db/sqlite-migrations";
import { applyMigrations, isolatedDatabase, testDatabase } from "./entra-stack";

type Row = Record<string, unknown>;
type Arg = string | number | null;
type Query = (statement: string, ...args: Arg[]) => Promise<Row[]>;

const id = () => crypto.randomUUID();

async function seed(query: Query, sqlite: boolean) {
  const timestamp = (fraction: string) =>
    sqlite ? 1798365600000 + Number(fraction.slice(0, 3)) : `2026-12-27T10:00:00.${fraction}Z`;
  const created = timestamp("123456");
  const updated = timestamp("987654");
  const archived = timestamp("654321");

  for (const name of ["Navigation", "Signals"]) {
    const org = id();
    const author = id();
    const editor = id();
    const issue = id();
    const initiative = id();
    const source = id();
    const destination = id();
    const typeId = id();
    await query(
      "INSERT INTO organisations (id, provider, external_id) VALUES ($1, 'dev', $2)",
      org,
      name,
    );
    for (const [user, role] of [
      [author, "Author"],
      [editor, "Editor"],
    ] as const) {
      await query(
        "INSERT INTO users (id, organisation_id, subject, display_name) VALUES ($1, $2, $3, $3)",
        user,
        org,
        role,
      );
    }
    await query(
      "INSERT INTO initiatives (id, organisation_id, name, owner_id) VALUES ($1, $2, 'Harbour', $3)",
      initiative,
      org,
      author,
    );
    for (const [project, key] of [
      [source, "FROM"],
      [destination, "TO"],
    ] as const) {
      await query(
        `INSERT INTO projects (id, organisation_id, key, name, lead_id, created_by_user_id, default_state_id)
         VALUES ($1, $2, $3, $3, $4, $4, $5)`,
        project,
        org,
        key,
        author,
        id(),
      );
    }
    const state = id();
    await query(
      `INSERT INTO workflow_states (id, organisation_id, project_id, name, type, position${sqlite ? ", name_key" : ""})
       VALUES ($1, $2, $3, 'Open', 'unstarted', 0${sqlite ? ", 'open'" : ""})`,
      state,
      org,
      destination,
    );
    await query(
      `INSERT INTO issues (id, organisation_id, project_id, number, identifier, title, summary, state_id, created_by_id${sqlite ? ", title_key, summary_key" : ""})
       VALUES ($1, $2, $3, 1, 'TO-1', 'Plot a course', '', $4, $5${sqlite ? ", 'plot a course', ''" : ""})`,
      issue,
      org,
      destination,
      state,
      author,
    );
    await query(
      `INSERT INTO project_document_types (id, organisation_id, name${sqlite ? ", name_key" : ""})
       VALUES ($1, $2, 'Checklist'${sqlite ? ", 'checklist'" : ""})`,
      typeId,
      org,
    );
    await query(
      "INSERT INTO project_document_counters (organisation_id, project_id, number) VALUES ($1, $2, 14)",
      org,
      source,
    );
    const core = id();
    await query(
      `INSERT INTO project_documents (id, organisation_id, home_initiative_id, type_id, author_id,
          version, revision_number, archived_at, archived_by_id, created_at)
       VALUES ($1, $2, $3, $4, $5, 6, 2, $6, $7, $8)`,
      core,
      org,
      initiative,
      typeId,
      author,
      archived,
      editor,
      created,
    );
    for (const number of [1, 2]) {
      await query(
        `INSERT INTO project_document_revisions
          (id, organisation_id, document_id, number, title, content, author_id, restored_from_number, created_at)
         VALUES ($1, $2, $3, $4, 'Core document', 'Core text', $5, $6, $7)`,
        id(),
        org,
        core,
        number,
        number === 1 ? null : editor,
        number === 1 ? null : 1,
        created,
      );
    }
    await query(
      "INSERT INTO project_document_references (organisation_id, project_id, document_id) VALUES ($1, $2, $3)",
      org,
      source,
      core,
    );
    await query(
      "INSERT INTO issue_document_references (organisation_id, issue_id, document_id) VALUES ($1, $2, $3)",
      org,
      issue,
      core,
    );
    const kinds = ["spec", "requirements", "design", "general"];
    for (const [index, kind] of kinds.entries()) {
      const doc = id();
      const reference = `FROM-DOC-${index + 1}`;
      await query(
        `INSERT INTO issue_documents (id, organisation_id, issue_id, original_project_id, reference,
            type, subtype, document_type_id, author_id, current_revision, archived_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 3, $10, $11, $12)`,
        doc,
        org,
        issue,
        source,
        reference,
        kind,
        kind === "design" ? "Sketch" : null,
        kind === "general" ? typeId : null,
        author,
        kind === "requirements" ? archived : null,
        created,
        updated,
      );
      for (const number of [1, 2, 3]) {
        await query(
          `INSERT INTO issue_document_revisions
            (organisation_id, document_id, number, title, content, note, author_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          org,
          doc,
          number,
          `${kind} ${number}`,
          `Text ${number}`,
          number === 2 ? "Rationale" : null,
          number === 1 ? author : editor,
          number === 1 ? created : updated,
        );
      }
      if (kind === "spec") {
        for (const number of [1, 3]) {
          await query(
            `INSERT INTO issue_reviews
              (organisation_id, issue_id, kind, model, verdict, document_id, document_revision, notes, recorded_by_id, created_at)
             VALUES ($1, $2, 'spec', 'example-model', 'approved', $3, $4, 'Reviewed', $5, $6)`,
            org,
            issue,
            doc,
            number,
            editor,
            updated,
          );
        }
        await query(
          `INSERT INTO document_drafts
            (organisation_id, author_id, issue_document_id, token, base_revision, title, content)
           VALUES ($1, $2, $3, $4, 2, 'Issue draft', 'Private text')`,
          org,
          editor,
          doc,
          id(),
        );
      }
      if (kind === "spec" || kind === "design") {
        const accepted = kind === "spec";
        const decision = id();
        await query(
          `INSERT INTO project_decisions (id, organisation_id, project_id, recorded_by_id, identifier,
            title, decision, status, choices, made_by_type, made_by_user_id, decided_on, accepted_at,
            accepted_by_user_id, selected_option_id${sqlite ? ", title_key, decision_key, context_key, why_key, implications_key, alternatives_key" : ""})
           VALUES ($1, $2, $3, $4, $5, 'Approval', 'Approve revision', $6, $7, 'human', $4, '2026-12-27',
             $8, $9, $10${sqlite ? ", 'approval', 'approve revision', '', '', '', ''" : ""})`,
          decision,
          org,
          destination,
          author,
          `TO-DEC-${index + 1}`,
          accepted ? "accepted" : "proposed",
          JSON.stringify({
            [accepted ? "documentApproval" : "designApproval"]: {
              issueId: issue,
              documentId: doc,
              documentRevision: 3,
              documentReference: reference,
            },
            options: [
              { id: "approve", label: "Approve" },
              { id: "return", label: "Return" },
            ],
          }),
          accepted ? updated : null,
          accepted ? editor : null,
          accepted ? "approve" : null,
        );
        await query(
          "INSERT INTO project_decision_issues (organisation_id, decision_id, issue_id) VALUES ($1, $2, $3)",
          org,
          decision,
          issue,
        );
      }
    }
    await query(
      `INSERT INTO document_drafts
        (organisation_id, author_id, project_document_id, token, base_revision, title, content)
       VALUES ($1, $2, $3, $4, 2, 'Core draft', 'Private text')`,
      org,
      editor,
      core,
      id(),
    );
  }
}

async function verify(query: Query, upgrade: () => Promise<void>) {
  // Cast times in SQL so the PostgreSQL client cannot round off the microseconds.
  const documents = `SELECT id, organisation_id, source_project_ids, home_project_id, home_initiative_id,
    type_id, author_id, version, revision_number, cast(archived_at as text) as archived_at, archived_by_id,
    cast(created_at as text) as created_at FROM project_documents`;
  const revisions = `SELECT id, organisation_id, document_id, number, title, content, author_id,
    restored_from_number, cast(created_at as text) as created_at`;
  const metadata = `SELECT doc.id, doc.organisation_id, doc.original_project_id, doc.reference, doc.type,
    doc.subtype, cast(doc.updated_at as text) as updated_at`;
  const byId = (rows: Row[]) => rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const orderedRevisions = " ORDER BY document_id, number";
  const untouched = async () => ({
    reviews: await query("SELECT * FROM issue_reviews ORDER BY id"),
    decisions: await query("SELECT * FROM project_decisions ORDER BY id"),
    decisionIssues: await query(
      "SELECT * FROM project_decision_issues ORDER BY decision_id, issue_id",
    ),
    projects: await query("SELECT * FROM project_document_references ORDER BY document_id"),
    issues: await query("SELECT * FROM issue_document_references ORDER BY document_id"),
    counters: await query("SELECT * FROM project_document_counters ORDER BY project_id"),
  });
  const oldCore = await query(`${documents} ORDER BY id`);
  const oldCoreRevisions = await query(
    `${revisions} FROM project_document_revisions${orderedRevisions}`,
  );
  const oldIssue = await query(`SELECT id, organisation_id, issue_id, document_type_id, author_id,
    current_revision, cast(archived_at as text) as archived_at, cast(created_at as text) as created_at
    FROM issue_documents ORDER BY id`);
  const oldIssueRevisions =
    await query(`SELECT organisation_id, document_id, number, title, content,
    author_id, note, cast(created_at as text) as created_at FROM issue_document_revisions${orderedRevisions}`);
  const oldMetadata = await query(`${metadata} FROM issue_documents doc ORDER BY id`);
  const oldDrafts =
    await query(`SELECT organisation_id, author_id, token, base_revision, title, content,
    coalesce(issue_document_id, project_document_id) as document_id FROM document_drafts ORDER BY token`);
  const before = await untouched();

  await upgrade();

  const newCore = await query(`${documents} WHERE home_issue_id is null ORDER BY id`);
  expect(newCore).toEqual(oldCore);
  expect(
    await query(`${revisions}, note FROM project_document_revisions
    WHERE document_id IN (SELECT id FROM project_documents WHERE home_issue_id is null)${orderedRevisions}`),
  ).toEqual(oldCoreRevisions.map((row) => ({ ...row, note: null })));
  const sharedIssue =
    await query(`SELECT id, organisation_id, home_issue_id as issue_id, type_id as document_type_id,
    author_id, version, revision_number as current_revision, cast(archived_at as text) as archived_at,
    cast(created_at as text) as created_at, archived_by_id FROM project_documents
    WHERE home_issue_id is not null ORDER BY id`);
  expect(byId(sharedIssue)).toEqual(
    byId(oldIssue.map((row) => ({ ...row, version: row.current_revision, archived_by_id: null }))),
  );
  expect(await query(`${metadata} FROM issue_documents doc ORDER BY id`)).toEqual(oldMetadata);
  const newIssueRevisions = await query(`${revisions}, note FROM project_document_revisions
    WHERE document_id IN (SELECT id FROM issue_documents)${orderedRevisions}`);
  for (const row of newIssueRevisions)
    expect(row.id).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  expect(newIssueRevisions.map(({ id: _id, ...row }) => row)).toEqual(
    oldIssueRevisions.map((row) => ({ ...row, restored_from_number: null })),
  );
  expect(await query("SELECT * FROM document_drafts ORDER BY token")).toEqual(oldDrafts);
  expect(await untouched()).toEqual(before);

  const first = oldIssue.find(({ id }) =>
    oldMetadata.some((row) => row.id === id && row.type === "spec"),
  )!;
  await expect(
    query(
      "UPDATE project_documents SET home_initiative_id = $1 WHERE id = $2",
      String(oldCore[0]!.home_initiative_id),
      String(first.id),
    ),
  ).rejects.toThrow(/project_documents_one_home/);
  await query("DELETE FROM project_decision_issues WHERE issue_id = $1", String(first.issue_id));
  await query("DELETE FROM issues WHERE id = $1", String(first.issue_id));
  for (const table of [
    "issue_documents",
    "project_document_revisions",
    "document_drafts",
    "issue_reviews",
  ]) {
    const column = table === "issue_documents" ? "id" : "document_id";
    expect(await query(`SELECT * FROM ${table} WHERE ${column} = $1`, String(first.id))).toEqual(
      [],
    );
  }
  expect(await query(`${documents} WHERE home_issue_id is null ORDER BY id`)).toEqual(oldCore);
}

async function verifyNesting(query: Query, upgrade: () => Promise<void>, sqlite = false) {
  const [original] = await query(
    "SELECT id FROM project_documents WHERE home_issue_id IS NULL ORDER BY id",
  );
  const tied = id();
  const earliest = id();
  await query(
    `INSERT INTO project_documents (id, organisation_id, home_initiative_id, author_id, created_at)
     SELECT $1, organisation_id, home_initiative_id, author_id, created_at
     FROM project_documents WHERE id = $2`,
    tied,
    String(original!.id),
  );
  await query(
    `INSERT INTO project_documents (id, organisation_id, home_initiative_id, author_id, created_at)
     SELECT $1, organisation_id, home_initiative_id, author_id,
        ${sqlite ? "created_at - 1000" : "created_at - interval '1 second'"}
     FROM project_documents WHERE id = $2`,
    earliest,
    String(original!.id),
  );

  const tables = [
    "project_document_revisions",
    "issue_documents",
    "document_drafts",
    "issue_reviews",
    "project_document_references",
    "issue_document_references",
  ];
  const dependants = () => Promise.all(tables.map((table) => query(`SELECT * FROM ${table}`)));
  const before = await query("SELECT * FROM project_documents ORDER BY id");
  const existing = await dependants();
  await upgrade();
  const after = await query("SELECT * FROM project_documents ORDER BY id");
  expect(
    after.map(({ rank: _rank, parent_id, ...row }) => {
      expect(parent_id).toBeNull();
      return row;
    }),
  ).toEqual(before);
  expect(await dependants()).toEqual(existing);
  const siblings = await query(
    `SELECT id, cast(rank as integer) as rank FROM project_documents
     WHERE home_initiative_id = (SELECT home_initiative_id FROM project_documents WHERE id = $1)
     ORDER BY rank`,
    earliest,
  );
  expect(siblings).toEqual(
    [earliest, ...[String(original!.id), tied].sort()].map((id, i) => ({
      id,
      rank: (i + 1) * 1_048_576,
    })),
  );
  const issueRanks = await query(
    "SELECT DISTINCT cast(rank as integer) as rank FROM project_documents WHERE home_issue_id IS NOT NULL",
  );
  expect(issueRanks).toEqual([{ rank: 0 }]);
  await expect(
    query("UPDATE project_documents SET parent_id = $1 WHERE id = $2", id(), earliest),
  ).rejects.toThrow(/foreign key/i);
}

async function verifyLibrary(query: Query, upgrade: () => Promise<void>) {
  const snapshot = () =>
    Promise.all([
      query("SELECT * FROM project_documents ORDER BY id"),
      query("SELECT * FROM project_document_revisions ORDER BY id"),
      query("SELECT * FROM project_document_types ORDER BY id"),
      query("SELECT * FROM issue_documents ORDER BY id"),
    ]);
  const before = await snapshot();
  await upgrade();
  expect(await snapshot()).toEqual(before);
  expect(await query("SELECT * FROM document_templates")).toEqual([]);
  expect(await query("SELECT * FROM document_favourites")).toEqual([]);
  const [doc] = await query(
    "SELECT id, organisation_id, author_id FROM project_documents WHERE home_issue_id IS NULL ORDER BY id",
  );
  expect(doc).toBeDefined();
  const documentId = String(doc!.id);
  const org = String(doc!.organisation_id);
  const user = String(doc!.author_id);
  const template = id();
  await query(
    "INSERT INTO document_templates (id, organisation_id, title, content) VALUES ($1, $2, 'Guide', 'One')",
    template,
    org,
  );
  await query(
    "INSERT INTO document_favourites (organisation_id, user_id, document_id, rank) VALUES ($1, $2, $3, 10)",
    org,
    user,
    documentId,
  );
  expect(
    await query("SELECT title, version FROM document_templates WHERE id = $1", template),
  ).toEqual([{ title: "Guide", version: 1 }]);
  expect(
    await query(
      "SELECT document_id AS id FROM document_favourites WHERE organisation_id = $1 AND user_id = $2",
      org,
      user,
    ),
  ).toEqual([{ id: documentId }]);
  await expect(
    query(
      "INSERT INTO document_favourites (organisation_id, user_id, document_id, rank) VALUES ($1, $2, $3, 10)",
      org,
      user,
      id(),
    ),
  ).rejects.toThrow(/foreign key/i);
}

async function verifyTemplateDates(query: Query, upgrade: () => Promise<void>, sqlite: boolean) {
  const archived = "2026-12-27T20:45:00.456Z";
  const archivedId = id();
  await query(
    `INSERT INTO document_templates (id, organisation_id, title, content, version, archived_at)
     SELECT $1, organisation_id, 'Old guide', 'Draft', 3, $2 FROM document_templates`,
    archivedId,
    sqlite ? Date.parse(archived) : archived,
  );
  const rows = () => query("SELECT * FROM document_templates ORDER BY id");
  const before = await rows();
  expect(before).toHaveLength(2);
  const start = Date.now();
  await upgrade();
  const after = await rows();
  expect(after).toMatchObject(before);
  for (const { id: rowId, updated_at } of after) {
    const time = new Date(updated_at as number | Date).getTime();
    if (rowId === archivedId) expect(time).toBe(Date.parse(archived));
    else expect(time).toBeGreaterThanOrEqual(start - 1000);
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `preserves documents and their dependants through storage, nesting, library and template date upgrades on ${engine}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "subspace-issue-document-storage-"));
      const folder = join(root, "migrations");
      try {
        const source = engine === "sqlite" ? sqliteMigrationsFolder : postgresMigrationsFolder;
        const entries = await readdir(source);
        const migration = entries.find((name) => name.endsWith("_issue_document_storage"));
        const nesting = entries.find((name) => name.endsWith("_document_nesting"));
        const library = entries.find((name) => name.endsWith("_document_library"));
        const templateDate = entries.find((name) => name.endsWith("_document_template_updated_at"));
        if (!migration || !nesting || !library || !templateDate)
          throw new Error("Missing document migration.");
        await mkdir(folder);
        const add = (name: string) => symlink(join(source, name), join(folder, name), "dir");
        await Promise.all(entries.filter((name) => name < migration || name === "legacy").map(add));
        if (engine === "postgres") {
          const fixture = await isolatedDatabase("issue_doc_storage", false);
          try {
            await applyMigrations(fixture.url, folder);
            const query: Query = async (statement, ...args) =>
              (await fixture.client.query(statement, args)).rows;
            await seed(query, false);
            await verify(query, async () => {
              await add(migration);
              await applyMigrations(fixture.url, folder);
            });
            await verifyNesting(query, async () => {
              await add(nesting);
              await applyMigrations(fixture.url, folder);
            });
            await verifyLibrary(query, async () => {
              await add(library);
              await applyMigrations(fixture.url, folder);
            });
            await verifyTemplateDates(
              query,
              async () => {
                await add(templateDate);
                await applyMigrations(fixture.url, folder);
              },
              false,
            );
          } finally {
            await fixture.drop();
          }
          return;
        }

        const path = join(root, "subspace.db");
        await Effect.runPromise(migrateSqlite(path, folder));
        using db = new Sqlite(path);
        db.run("PRAGMA foreign_keys = ON");
        const sqliteQuery =
          (client: Sqlite): Query =>
          async (statement, ...args) =>
            client.query<Row, Arg[]>(statement).all(...args);
        await seed(sqliteQuery(db), true);
        const copy = join(root, "enforced.db");
        db.run("VACUUM INTO ?", [copy]);
        await verify(sqliteQuery(db), async () => {
          await add(migration);
          await Effect.runPromise(migrateSqlite(path, folder));
          expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        });

        await verifyNesting(
          sqliteQuery(db),
          async () => {
            await add(nesting);
            await Effect.runPromise(migrateSqlite(path, folder));
            expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
          },
          true,
        );

        await verifyLibrary(sqliteQuery(db), async () => {
          await add(library);
          await Effect.runPromise(migrateSqlite(path, folder));
          expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
        });
        await verifyTemplateDates(
          sqliteQuery(db),
          async () => {
            await add(templateDate);
            await Effect.runPromise(migrateSqlite(path, folder));
            expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
          },
          true,
        );

        using enforced = new Sqlite(copy);
        enforced.run("PRAGMA foreign_keys = ON");
        const script = await readFile(join(folder, migration, "migration.sql"), "utf8");
        await verify(sqliteQuery(enforced), async () => {
          enforced.transaction(() => enforced.exec(script)).immediate();
          expect(enforced.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
          expect(enforced.query("PRAGMA foreign_key_check").all()).toEqual([]);
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
}
