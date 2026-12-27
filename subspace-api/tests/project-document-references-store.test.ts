import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { ProjectDocumentStore } from "../src/stores/project-document-references/contract";
import {
  changeReferencesWith,
  createProjectDocumentWith,
  listProjectDocumentsWith,
  projectRevisionsWith,
  readProjectDocumentWith,
  recentProjectDocumentsWith,
} from "../src/stores/project-document-references/policy";
import { projectDocumentStorePostgres } from "../src/stores/project-document-references/postgres";
import { projectDocumentStoreSqlite } from "../src/stores/project-document-references/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Role = "admin" | "lead" | "editor" | "foreignAdmin";
type ProjectName = "web" | "archived" | "other" | "foreign";
type Counts = { documents: number; revisions: number; links: number };

const id = () => crypto.randomUUID();

function fixture() {
  const ids = {
    org: id(),
    foreignOrg: id(),
    members: { admin: id(), lead: id(), editor: id(), foreignAdmin: id() },
    projects: { web: id(), archived: id(), other: id(), foreign: id() },
    types: { runbook: id(), retired: id(), foreign: id() },
    initiatives: { open: id() },
  };
  const { org, foreignOrg, members, projects, types, initiatives } = ids;
  return {
    ids,
    organisations: [org, foreignOrg].map((organisation) => ({
      id: organisation,
      provider: "dev" as const,
      externalId: organisation,
    })),
    users: [
      {
        id: members.admin,
        organisationId: org,
        subject: `${members.admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin" as const,
      },
      {
        id: members.lead,
        organisationId: org,
        subject: `${members.lead}@example.com`,
        displayName: "Lee Lead",
      },
      {
        id: members.editor,
        organisationId: org,
        subject: `${members.editor}@example.com`,
        displayName: "Eve Editor",
      },
      {
        id: members.foreignAdmin,
        organisationId: foreignOrg,
        subject: `${members.foreignAdmin}@example.com`,
        displayName: "Fay Foreign",
        role: "admin" as const,
      },
    ],
    projects: [
      {
        id: projects.web,
        organisationId: org,
        key: "WEB",
        name: "Web",
        leadId: members.lead,
        createdByUserId: members.admin,
        defaultStateId: id(),
        initiativeId: initiatives.open,
      },
      {
        id: projects.archived,
        organisationId: org,
        key: "OLD",
        name: "Old",
        leadId: members.admin,
        createdByUserId: members.admin,
        defaultStateId: id(),
        archivedAt: new Date("2026-11-01T00:00:00.000Z"),
        archivedByUserId: members.admin,
      },
      {
        id: projects.other,
        organisationId: org,
        key: "API",
        name: "API",
        leadId: members.admin,
        createdByUserId: members.admin,
        defaultStateId: id(),
      },
      {
        id: projects.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: members.foreignAdmin,
        createdByUserId: members.foreignAdmin,
        defaultStateId: id(),
      },
    ],
    initiatives: [
      {
        id: initiatives.open,
        organisationId: org,
        name: "Open",
        ownerId: members.admin,
      },
    ],
    initiativeMemberships: [
      {
        organisationId: org,
        initiativeId: initiatives.open,
        userId: members.lead,
        role: "contributor" as const,
      },
    ],
    types: [
      { id: types.runbook, organisationId: org, name: "Runbook", isActive: true, version: 1 },
      { id: types.retired, organisationId: org, name: "Retired", isActive: false, version: 2 },
      {
        id: types.foreign,
        organisationId: foreignOrg,
        name: "Foreign",
        isActive: true,
        version: 1,
      },
    ],
  };
}

type Fixture = ReturnType<typeof fixture>;

type Backend = {
  readonly store: ProjectDocumentStore;
  readonly ids: Fixture["ids"];
  readonly members: Record<Role, Member>;
  readonly version: (project: ProjectName) => Effect.Effect<number, unknown>;
  readonly counts: (project: ProjectName) => Effect.Effect<Counts, unknown>;
  readonly archive: (documentId: string) => Effect.Effect<void, unknown>;
  readonly revise: (documentId: string) => Effect.Effect<void, unknown>;
  readonly setCreatedAt: (documentId: string, at: Date) => Effect.Effect<void, unknown>;
  /** Makes the organisation scoped, so people see only the projects they hold a grant on. */
  readonly scope: () => Effect.Effect<void, unknown>;
  readonly location: (
    documentId: string,
  ) => Effect.Effect<{ sources: string[]; homeProjectId: string | null }, unknown>;
  readonly setLegacySources: (
    documentId: string,
    sources: string[],
  ) => Effect.Effect<void, unknown>;
};

function membersById(rows: readonly Member[], ids: Record<Role, string>): Record<Role, Member> {
  const at = (id: string) => rows.find((row) => row.id === id)!;
  return {
    admin: at(ids.admin),
    lead: at(ids.lead),
    editor: at(ids.editor),
    foreignAdmin: at(ids.foreignAdmin),
  };
}

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.initiatives).values(data.initiatives);
    yield* db.insert(sqlite.initiativeMemberships).values(data.initiativeMemberships);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.projectDocumentTypes)
      .values(data.types.map((type) => ({ ...type, nameKey: type.name.toLowerCase() })));
    const project = (name: ProjectName) => data.ids.projects[name];
    const counts = (name: ProjectName) =>
      Effect.gen(function* () {
        const documents = yield* db
          .select({ id: sqlite.projectDocuments.id })
          .from(sqlite.projectDocuments)
          .where(eq(sqlite.projectDocuments.organisationId, data.ids.org));
        const revisions = yield* db
          .select({ documentId: sqlite.projectDocumentRevisions.documentId })
          .from(sqlite.projectDocumentRevisions)
          .where(eq(sqlite.projectDocumentRevisions.organisationId, data.ids.org));
        const links = yield* db
          .select({ documentId: sqlite.projectDocumentReferences.documentId })
          .from(sqlite.projectDocumentReferences)
          .where(eq(sqlite.projectDocumentReferences.projectId, project(name)));
        return { documents: documents.length, revisions: revisions.length, links: links.length };
      });
    return {
      store: projectDocumentStoreSqlite(sqliteIssueActivity(db, () => Effect.void)),
      ids: data.ids,
      members: membersById(rows, data.ids.members),
      version: (name: ProjectName) =>
        db
          .select({ version: sqlite.projects.version })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, project(name)))
          .pipe(Effect.map(([row]) => row!.version)),
      counts,
      archive: (documentId: string) =>
        db
          .update(sqlite.projectDocuments)
          .set({ archivedAt: new Date() })
          .where(eq(sqlite.projectDocuments.id, documentId))
          .pipe(Effect.asVoid),
      revise: (documentId) =>
        Effect.gen(function* () {
          yield* db.insert(sqlite.projectDocumentRevisions).values({
            organisationId: data.ids.org,
            documentId,
            number: 2,
            title: "Later title",
            content: "Later content",
          });
          yield* db
            .update(sqlite.projectDocuments)
            .set({ revisionNumber: 2, version: 3 })
            .where(eq(sqlite.projectDocuments.id, documentId));
        }),
      setCreatedAt: (documentId: string, at: Date) =>
        db
          .update(sqlite.projectDocumentRevisions)
          .set({ createdAt: at })
          .where(eq(sqlite.projectDocumentRevisions.documentId, documentId))
          .pipe(Effect.asVoid),
      scope: () =>
        db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(sqlite.organisations.id, data.ids.org))
          .pipe(Effect.asVoid),
      location: (documentId) =>
        db
          .select({
            sources: sqlite.projectDocuments.sourceProjectIds,
            homeProjectId: sqlite.projectDocuments.homeProjectId,
          })
          .from(sqlite.projectDocuments)
          .where(eq(sqlite.projectDocuments.id, documentId))
          .pipe(Effect.map(([row]) => row!)),
      setLegacySources: (documentId, sources) =>
        db
          .update(sqlite.projectDocuments)
          .set({ homeProjectId: null, sourceProjectIds: sources })
          .where(eq(sqlite.projectDocuments.id, documentId))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.initiatives).values(data.initiatives);
    yield* db.insert(postgres.initiativeMemberships).values(data.initiativeMemberships);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.projectDocumentTypes).values(data.types);
    const project = (name: ProjectName) => data.ids.projects[name];
    const counts = (name: ProjectName) =>
      Effect.gen(function* () {
        const documents = yield* db
          .select({ id: postgres.projectDocuments.id })
          .from(postgres.projectDocuments)
          .where(eq(postgres.projectDocuments.organisationId, data.ids.org));
        const revisions = yield* db
          .select({ documentId: postgres.projectDocumentRevisions.documentId })
          .from(postgres.projectDocumentRevisions)
          .where(eq(postgres.projectDocumentRevisions.organisationId, data.ids.org));
        const links = yield* db
          .select({ documentId: postgres.projectDocumentReferences.documentId })
          .from(postgres.projectDocumentReferences)
          .where(eq(postgres.projectDocumentReferences.projectId, project(name)));
        return { documents: documents.length, revisions: revisions.length, links: links.length };
      });
    return {
      store: projectDocumentStorePostgres(db),
      ids: data.ids,
      members: membersById(rows, data.ids.members),
      version: (name: ProjectName) =>
        db
          .select({ version: postgres.projects.version })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, project(name)))
          .pipe(Effect.map(([row]) => row!.version)),
      counts,
      archive: (documentId: string) =>
        db
          .update(postgres.projectDocuments)
          .set({ archivedAt: new Date() })
          .where(eq(postgres.projectDocuments.id, documentId))
          .pipe(Effect.asVoid),
      revise: (documentId) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.projectDocumentRevisions).values({
            organisationId: data.ids.org,
            documentId,
            number: 2,
            title: "Later title",
            content: "Later content",
          });
          yield* db
            .update(postgres.projectDocuments)
            .set({ revisionNumber: 2, version: 3 })
            .where(eq(postgres.projectDocuments.id, documentId));
        }),
      setCreatedAt: (documentId: string, at: Date) =>
        db
          .update(postgres.projectDocumentRevisions)
          .set({ createdAt: at })
          .where(eq(postgres.projectDocumentRevisions.documentId, documentId))
          .pipe(Effect.asVoid),
      scope: () =>
        db
          .update(postgres.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(postgres.organisations.id, data.ids.org))
          .pipe(Effect.asVoid),
      location: (documentId) =>
        db
          .select({
            sources: postgres.projectDocuments.sourceProjectIds,
            homeProjectId: postgres.projectDocuments.homeProjectId,
          })
          .from(postgres.projectDocuments)
          .where(eq(postgres.projectDocuments.id, documentId))
          .pipe(Effect.map(([row]) => row!)),
      setLegacySources: (documentId, sources) =>
        db
          .update(postgres.projectDocuments)
          .set({ homeProjectId: null, sourceProjectIds: sources })
          .where(eq(postgres.projectDocuments.id, documentId))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

const create = (
  b: Backend,
  project: ProjectName,
  title: string,
  options: { by?: Role; documentTypeId?: string | null } = {},
) =>
  Effect.gen(function* () {
    const version = yield* b.version(project);
    return yield* createProjectDocumentWith(
      b.store,
      b.members[options.by ?? "admin"],
      b.ids.projects[project],
      { title, content: `${title} content`, version, documentTypeId: options.documentTypeId },
    );
  });

const attach = (b: Backend, project: ProjectName, version: number, documentIds: string[]) =>
  changeReferencesWith(
    b.store,
    b.members.admin,
    b.ids.projects[project],
    { version, documentIds },
    true,
  );

const detach = (b: Backend, project: ProjectName, version: number, documentIds: string[]) =>
  changeReferencesWith(
    b.store,
    b.members.admin,
    b.ids.projects[project],
    { version, documentIds },
    false,
  );

const rollbackError = () =>
  new EffectDrizzleQueryError({
    query: "project document references rollback",
    params: undefined,
    cause: new Error("failed before commit"),
  });

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function cases(run: Run) {
  test("lists linked and candidate documents only within the project's organisation", () =>
    run((b) =>
      Effect.gen(function* () {
        const runbook = yield* create(b, "web", "Runbook", {
          documentTypeId: b.ids.types.runbook,
        });
        yield* create(b, "web", "Note");
        const old = yield* create(b, "web", "Old note");
        yield* b.archive(old.id);
        const elsewhere = yield* create(b, "other", "Elsewhere");
        yield* create(b, "foreign", "Foreign note", { by: "foreignAdmin" });
        const version = yield* b.version("web");

        const linked = yield* listProjectDocumentsWith(b.store, b.members.editor, "WEB", {}, false);
        expect(linked).toMatchObject({ version, canChangeReferences: false, canCreate: false });
        expect(linked.items.map(({ title }) => title)).toEqual(["Note", "Old note", "Runbook"]);
        expect(linked.items.map(({ alreadyReferenced }) => alreadyReferenced)).toEqual([
          true,
          true,
          true,
        ]);
        expect(linked.items[2]).toMatchObject({
          id: runbook.id,
          documentType: { id: b.ids.types.runbook, name: "Runbook", isActive: true },
        });
        expect(linked.items[1]?.archivedAt).toEqual(expect.any(String));

        expect(
          yield* listProjectDocumentsWith(b.store, b.members.lead, "WEB", {}, false),
        ).toMatchObject({ canChangeReferences: true, canCreate: true });

        const candidates = yield* listProjectDocumentsWith(
          b.store,
          b.members.editor,
          "WEB",
          {},
          true,
        );
        expect(
          candidates.items.map(({ title, alreadyReferenced }) => [title, alreadyReferenced]),
        ).toEqual([
          ["Elsewhere", false],
          ["Note", true],
          ["Runbook", true],
        ]);

        const other = yield* listProjectDocumentsWith(b.store, b.members.admin, "API", {}, false);
        expect(other.items.map(({ id }) => id)).toEqual([elsewhere.id]);

        expect(
          yield* Effect.flip(
            listProjectDocumentsWith(b.store, b.members.foreignAdmin, "WEB", {}, false),
          ),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(
          yield* Effect.flip(listProjectDocumentsWith(b.store, b.members.admin, "FOR", {}, false)),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        const foreign = yield* listProjectDocumentsWith(
          b.store,
          b.members.foreignAdmin,
          "FOR",
          {},
          false,
        );
        expect(foreign.items.map(({ title }) => title)).toEqual(["Foreign note"]);
      }),
    ));

  test("keeps an archived project readable but refuses changes to its documents", () =>
    run((b) =>
      Effect.gen(function* () {
        const candidate = yield* create(b, "other", "Candidate");
        const version = yield* b.version("archived");
        expect(
          yield* listProjectDocumentsWith(b.store, b.members.admin, "OLD", {}, false),
        ).toMatchObject({ items: [], version, canChangeReferences: false, canCreate: false });
        const candidates = yield* listProjectDocumentsWith(
          b.store,
          b.members.admin,
          "OLD",
          {},
          true,
        );
        expect(candidates.items.map(({ id }) => id)).toEqual([candidate.id]);
        expect(yield* Effect.flip(create(b, "archived", "Blocked"))).toMatchObject({
          status: 409,
          detail: "Unarchive the project before changing documents.",
        });
        expect(yield* Effect.flip(attach(b, "archived", version, [candidate.id]))).toMatchObject({
          status: 409,
          detail: "Unarchive the project before changing documents.",
        });
      }),
    ));

  test("searches visible document titles literally before paging and binds the cursor to the search", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* create(b, "web", "Release 100% A");
        yield* create(b, "web", "Release 100% B");
        yield* create(b, "web", "Release 1000");
        yield* create(b, "other", "Release 100% C");
        const search = (q: string, cursor?: string) =>
          listProjectDocumentsWith(b.store, b.members.lead, "WEB", { q, limit: 1, cursor }, false);
        const first = yield* search("ease 100%");
        expect(first.items.map((row) => row.title)).toEqual(["Release 100% A"]);
        const cursor = first.nextCursor ?? undefined;
        const second = yield* search("ease 100%", cursor);
        expect(second.items.map((row) => row.title)).toEqual(["Release 100% B"]);
        expect(second.nextCursor).toBeNull();
        expect(yield* Effect.flip(search("Release", cursor))).toMatchObject({ status: 400 });
      }),
    ));

  test("pages titles case-insensitively, breaks ties by ID and refuses a cursor from another listing", () =>
    run((b) =>
      Effect.gen(function* () {
        const docs = yield* Effect.all(
          ["beta", "Alpha", "alpha"].map((title) => create(b, "web", title)),
        );
        const expected = docs
          .map(({ id, title }) => ({ id, key: `${title.toLowerCase()}:${id}` }))
          .sort((left, right) => (left.key < right.key ? -1 : 1))
          .map(({ id }) => id);

        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = yield* listProjectDocumentsWith(
            b.store,
            b.members.lead,
            "WEB",
            { limit: 1, cursor },
            false,
          );
          seen.push(...page.items.map(({ id }) => id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(expected);

        const first = yield* listProjectDocumentsWith(
          b.store,
          b.members.lead,
          "WEB",
          { limit: 1 },
          false,
        );
        expect(
          yield* Effect.flip(
            listProjectDocumentsWith(
              b.store,
              b.members.lead,
              "WEB",
              { limit: 1, cursor: first.nextCursor ?? undefined },
              true,
            ),
          ),
        ).toMatchObject({ status: 400, detail: "The cursor is invalid for these filters." });
      }),
    ));

  test("reads a linked document by its ID in either letter case and hides unlinked or foreign ones", () =>
    run((b) =>
      Effect.gen(function* () {
        const linked = yield* create(b, "web", "Runbook");
        const elsewhere = yield* create(b, "other", "Elsewhere");
        const foreign = yield* create(b, "foreign", "Foreign note", { by: "foreignAdmin" });
        yield* b.archive(linked.id);

        expect(
          yield* readProjectDocumentWith(b.store, b.members.editor, "WEB", linked.id.toUpperCase()),
        ).toMatchObject({
          id: linked.id,
          title: "Runbook",
          content: "Runbook content",
          revisionNumber: 1,
          archivedAt: expect.any(String),
        });
        for (const document of [elsewhere.id, foreign.id, id()]) {
          expect(
            yield* Effect.flip(readProjectDocumentWith(b.store, b.members.editor, "WEB", document)),
          ).toMatchObject({ status: 404, detail: "Document not found on this project." });
        }
        expect(
          yield* readProjectDocumentWith(b.store, b.members.foreignAdmin, "FOR", foreign.id),
        ).toMatchObject({ id: foreign.id, title: "Foreign note" });
        expect(
          yield* Effect.flip(
            readProjectDocumentWith(b.store, b.members.foreignAdmin, "WEB", linked.id),
          ),
        ).toMatchObject({ status: 404, detail: "Project not found." });
      }),
    ));

  test("pages published revisions and reads a snapshot with current link and archive state", () =>
    run((b) =>
      Effect.gen(function* () {
        const first = yield* create(b, "web", "Original");
        const other = yield* create(b, "web", "Unrelated");
        const reader = b.members.editor;
        yield* b.revise(first.id);
        yield* b.archive(first.id);
        const latest = yield* readProjectDocumentWith(b.store, reader, "WEB", first.id);
        expect(latest).toMatchObject({
          title: "Later title",
          content: "Later content",
          revisionNumber: 2,
        });
        const old = yield* readProjectDocumentWith(b.store, reader, "WEB", first.id, 1);
        expect(old).toMatchObject({
          title: "Original",
          content: "Original content",
          revisionNumber: 1,
          latestRevisionNumber: 2,
          version: latest.version,
          archivedAt: expect.any(String),
          authorUserId: b.members.admin.id,
        });
        const page = yield* projectRevisionsWith(b.store, reader, "WEB", first.id.toUpperCase(), {
          limit: 1,
        });
        expect(page.items).toMatchObject([
          { number: 2, title: "Later title", authorUserId: null, createdAt: expect.any(String) },
        ]);
        expect(page.items[0]).not.toHaveProperty("content");
        const cursor = page.nextCursor!;
        const last = yield* projectRevisionsWith(b.store, reader, "WEB", first.id, { cursor });
        expect(last).toMatchObject({
          items: [
            {
              number: 1,
              title: "Original",
              authorUserId: b.members.admin.id,
              createdAt: old.createdAt,
            },
          ],
          nextCursor: null,
        });
        expect(
          yield* Effect.flip(projectRevisionsWith(b.store, reader, "WEB", other.id, { cursor })),
        ).toMatchObject({ status: 400 });
        expect(
          yield* Effect.flip(readProjectDocumentWith(b.store, reader, "WEB", first.id, 3)),
        ).toMatchObject({ status: 404 });
        yield* detach(b, "web", yield* b.version("web"), [first.id]);
        expect(
          yield* Effect.flip(projectRevisionsWith(b.store, reader, "WEB", first.id, { cursor })),
        ).toMatchObject({ status: 404 });
      }),
    ));

  test("lists the ten latest revisions linked to the project, newest first, breaking ties by ID", () =>
    run((b) =>
      Effect.gen(function* () {
        const base = Date.parse("2026-11-20T12:00:00.000Z");
        const times = new Map<string, number>();
        const dated = (document: { id: string }, time: number) =>
          Effect.andThen(
            b.setCreatedAt(document.id, new Date(time)),
            Effect.sync(() => times.set(document.id, time)),
          );
        for (let i = 0; i < 12; i++) {
          const doc = yield* create(b, "web", `Runbook ${i}`);
          yield* dated(doc, base + (i < 3 ? 0 : i) * 60_000);
        }
        const shared = yield* create(b, "other", "Shared");
        yield* dated(shared, base);
        yield* attach(b, "web", yield* b.version("web"), [shared.id]);
        const unlinked = yield* create(b, "other", "Unlinked");
        yield* b.setCreatedAt(unlinked.id, new Date(base + 120 * 60_000));

        const recent = yield* recentProjectDocumentsWith(b.store, b.members.editor, "WEB");
        const expected = [...times]
          .sort(
            ([leftId, left], [rightId, right]) =>
              right - left || (leftId < rightId ? 1 : leftId > rightId ? -1 : 0),
          )
          .slice(0, 10);
        expect(recent.items.map(({ id }) => id)).toEqual(
          expected.map(([documentId]) => documentId),
        );
        expect(recent.items.map(({ lastEditedAt }) => Date.parse(lastEditedAt))).toEqual(
          expected.map(([, time]) => time),
        );
      }),
    ));

  test("bumps the project version once per change that alters a link, and never for a no-op", () =>
    run((b) =>
      Effect.gen(function* () {
        const alpha = yield* create(b, "other", "Alpha");
        const beta = yield* create(b, "other", "Beta");
        const gamma = yield* create(b, "other", "Gamma");
        const start = yield* b.version("web");
        const before = yield* b.counts("web");

        expect(yield* attach(b, "web", start, [alpha.id])).toEqual({ version: start + 1 });
        expect(yield* attach(b, "web", start + 1, [alpha.id])).toEqual({ version: start + 1 });
        expect(yield* attach(b, "web", start + 1, [alpha.id, beta.id])).toEqual({
          version: start + 2,
        });
        expect(yield* detach(b, "web", start + 2, [gamma.id])).toEqual({ version: start + 2 });
        expect(yield* detach(b, "web", start + 2, [alpha.id, gamma.id])).toEqual({
          version: start + 3,
        });
        expect(yield* detach(b, "web", start + 3, [alpha.id])).toEqual({ version: start + 3 });
        expect(yield* b.version("web")).toBe(start + 3);
        expect(yield* b.counts("web")).toEqual({ ...before, links: 1 });
      }),
    ));

  test("refuses to attach an archived document but still detaches it when linked", () =>
    run((b) =>
      Effect.gen(function* () {
        const linked = yield* create(b, "other", "Linked then archived");
        const fresh = yield* create(b, "other", "Archived before linking");
        const start = yield* b.version("web");
        yield* attach(b, "web", start, [linked.id]);
        yield* b.archive(linked.id);
        yield* b.archive(fresh.id);

        expect(yield* Effect.flip(attach(b, "web", start + 1, [linked.id]))).toMatchObject({
          status: 404,
          detail: "A document was not found.",
        });
        expect(yield* Effect.flip(attach(b, "web", start + 1, [fresh.id]))).toMatchObject({
          status: 404,
          detail: "A document was not found.",
        });
        expect(yield* b.version("web")).toBe(start + 1);
        expect(yield* detach(b, "web", start + 1, [linked.id])).toEqual({ version: start + 2 });
        expect(
          yield* Effect.flip(readProjectDocumentWith(b.store, b.members.editor, "WEB", linked.id)),
        ).toMatchObject({ status: 404 });
      }),
    ));

  test("refuses stale, unauthorised, foreign and unknown changes without moving the version", () =>
    run((b) =>
      Effect.gen(function* () {
        const candidate = yield* create(b, "other", "Candidate");
        const foreign = yield* create(b, "foreign", "Foreign", { by: "foreignAdmin" });
        const version = yield* b.version("web");
        const before = yield* b.counts("web");

        expect(yield* Effect.flip(attach(b, "web", version - 1, [candidate.id]))).toMatchObject({
          status: 409,
          currentVersion: version,
        });
        expect(
          yield* Effect.flip(
            changeReferencesWith(
              b.store,
              b.members.editor,
              b.ids.projects.web,
              { version, documentIds: [candidate.id] },
              true,
            ),
          ),
        ).toMatchObject({
          status: 403,
          detail: "Project documents require the project lead or an organisation admin.",
        });
        expect(yield* Effect.flip(attach(b, "web", version, [id()]))).toMatchObject({
          status: 404,
          detail: "A document was not found.",
        });
        expect(
          yield* Effect.flip(attach(b, "web", version, [candidate.id, foreign.id])),
        ).toMatchObject({ status: 404, detail: "A document was not found." });
        expect(
          yield* Effect.flip(
            changeReferencesWith(
              b.store,
              b.members.admin,
              b.ids.projects.foreign,
              { version, documentIds: [candidate.id] },
              true,
            ),
          ),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(
          yield* Effect.flip(
            createProjectDocumentWith(b.store, b.members.admin, b.ids.projects.web, {
              title: "Stale",
              content: "Stale",
              version: version - 1,
            }),
          ),
        ).toMatchObject({ status: 409, currentVersion: version });
        expect(yield* b.version("web")).toBe(version);
        expect(yield* b.counts("web")).toEqual(before);
      }),
    ));

  test("creates documents with an active type from the same organisation, or with none", () =>
    run((b) =>
      Effect.gen(function* () {
        const typed = yield* create(b, "web", "Typed", {
          documentTypeId: b.ids.types.runbook,
        });
        expect(typed).toMatchObject({
          title: "Typed",
          content: "Typed content",
          revisionNumber: 1,
          version: 1,
          archivedAt: null,
          documentType: { id: b.ids.types.runbook, name: "Runbook", isActive: true },
        });
        const upper = yield* create(b, "web", "Upper", {
          documentTypeId: b.ids.types.runbook.toUpperCase(),
        });
        expect(upper.documentType?.id).toBe(b.ids.types.runbook);
        expect((yield* create(b, "web", "Plain")).documentType).toBeNull();
        for (const documentTypeId of [b.ids.types.retired, b.ids.types.foreign, id()]) {
          expect(yield* Effect.flip(create(b, "web", "Refused", { documentTypeId }))).toMatchObject(
            { status: 404, detail: "Active document type not found." },
          );
        }
        expect(yield* b.counts("web")).toEqual({ documents: 3, revisions: 3, links: 3 });
      }),
    ));

  test("records the source project and hides a document whose sources a person cannot read", () =>
    run((b) =>
      Effect.gen(function* () {
        const lead = b.members.lead;
        const web = b.ids.projects.web;
        const other = b.ids.projects.other;
        const created = yield* createProjectDocumentWith(b.store, lead, "WEB", {
          title: "Runbook",
          content: "Steps",
          version: yield* b.version("web"),
        });
        expect(yield* b.location(created.id)).toEqual({ sources: [web], homeProjectId: web });
        const unlinked = yield* createProjectDocumentWith(b.store, b.members.admin, "API", {
          title: "Other",
          content: "Elsewhere",
          version: yield* b.version("other"),
        });
        yield* b.scope();
        expect(
          (yield* listProjectDocumentsWith(b.store, lead, "WEB", {}, false)).items.map(
            (row) => row.id,
          ),
        ).toEqual([created.id]);
        yield* b.setLegacySources(created.id, [web, other]);
        expect((yield* listProjectDocumentsWith(b.store, lead, "WEB", {}, false)).items).toEqual(
          [],
        );
        expect(
          yield* Effect.flip(readProjectDocumentWith(b.store, lead, "WEB", created.id)),
        ).toMatchObject({ status: 404, detail: "Document not found on this project." });
        expect(
          yield* Effect.flip(projectRevisionsWith(b.store, lead, "WEB", created.id, {})),
        ).toMatchObject({ status: 404 });
        expect(
          yield* Effect.flip(readProjectDocumentWith(b.store, lead, "WEB", created.id, 1)),
        ).toMatchObject({ status: 404 });
        yield* b.setLegacySources(created.id, []);
        expect((yield* recentProjectDocumentsWith(b.store, lead, "WEB")).items).toEqual([]);
        expect(
          yield* Effect.flip(
            changeReferencesWith(
              b.store,
              lead,
              "WEB",
              { version: yield* b.version("web"), documentIds: [unlinked.id] },
              true,
            ),
          ),
        ).toMatchObject({ status: 404, detail: "A document was not found." });
      }),
    ));

  test("a scoped organisation hides a project from a person without a grant on it", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.scope();
        expect(
          yield* Effect.flip(listProjectDocumentsWith(b.store, b.members.editor, "WEB", {}, false)),
        ).toMatchObject({ status: 404, detail: "Project not found." });
        expect(
          yield* Effect.flip(recentProjectDocumentsWith(b.store, b.members.editor, "WEB")),
        ).toMatchObject({ status: 404, detail: "Project not found." });
      }),
    ));

  test("rolls back the document, revision, link and version when the change fails after writing them", () =>
    run((b) =>
      Effect.gen(function* () {
        const failing: ProjectDocumentStore = {
          ...b.store,
          transaction: (member, work) =>
            b.store.transaction(member, (tx) =>
              work({
                ...tx,
                bumpProject: (projectId, version) =>
                  Effect.andThen(tx.bumpProject(projectId, version), Effect.fail(rollbackError())),
              }),
            ),
        };
        const version = yield* b.version("web");
        const other = yield* create(b, "other", "Not linked");
        const before = yield* b.counts("web");

        expect(
          yield* Effect.flip(
            createProjectDocumentWith(failing, b.members.admin, b.ids.projects.web, {
              title: "Lost",
              content: "Lost",
              version,
            }),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(
          yield* Effect.flip(
            changeReferencesWith(
              failing,
              b.members.admin,
              b.ids.projects.web,
              { version, documentIds: [other.id] },
              true,
            ),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* b.version("web")).toBe(version);
        expect(yield* b.counts("web")).toEqual(before);
        expect(yield* attach(b, "web", version, [other.id])).toEqual({ version: version + 1 });
      }),
    ));

  test("lets one of two concurrent attaches at the same version win", () =>
    run((b) =>
      Effect.gen(function* () {
        const first = yield* create(b, "other", "First");
        const second = yield* create(b, "other", "Second");
        const version = yield* b.version("web");
        const race = yield* Effect.all(
          [attach(b, "web", version, [first.id]), attach(b, "web", version, [second.id])].map(
            (change) => Effect.result(change),
          ),
          { concurrency: "unbounded" },
        );
        const winners = race.filter(Result.isSuccess);
        const losers = race.filter(Result.isFailure);
        expect(winners).toHaveLength(1);
        expect(losers.map((result) => result.failure)).toMatchObject([
          { status: 409, currentVersion: version + 1 },
        ]);
        expect(yield* b.version("web")).toBe(version + 1);
        expect((yield* b.counts("web")).links).toBe(1);
      }),
    ));
}

describe("SQLite project document references", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL project document references", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  beforeAll(async () => {
    database = await isolatedDatabase("project_document_references");
  });
  afterAll(async () => {
    await database.drop();
  });
  cases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db), use)).pipe(
        Effect.provide(databaseLayer(database.url, 4)),
      ),
    ),
  );
});
