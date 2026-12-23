import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { lockIssues } from "../src/issues";
import { changeLabel } from "../src/planning";
import { createLabel, listLabels } from "../src/projects";
import * as postgres from "../src/schema";
import {
  changeLabelWith,
  createLabelWith,
  listLabelsWith,
  type LabelChanges,
} from "../src/stores/labels/policy";
import { labelChangesPostgres } from "../src/stores/labels/postgres";
import { labelChangesSqlite, labelInventorySqlite } from "../src/stores/labels/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type LabelInput = { name: string; color: string; state?: "active" | "archived" };
type Label = LabelInput & { id: string };
type Backend = {
  admin: Member;
  editor: Member;
  foreign: Member;
  create: (member: Member, input: LabelInput) => Effect.Effect<Label, unknown>;
  list: (
    member: Member,
    query: import("../src/stores/labels/policy").LabelQuery,
  ) => Effect.Effect<{ items: readonly Label[]; nextCursor: string | null }, unknown>;
  change: (
    member: Member,
    id: string,
    input: LabelInput,
    failAudit?: boolean,
  ) => Effect.Effect<Label, unknown>;
  auditCount: (member: Member) => Effect.Effect<number, unknown>;
};

const label = (name: string, state?: LabelInput["state"]): LabelInput => ({
  name,
  state,
  color: "#123456",
});

function fixture(archived: boolean) {
  const org = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  const admin = crypto.randomUUID();
  return {
    orgs: [org, foreign].map((id) => ({ id, provider: "dev" as const, externalId: id })),
    members: [
      {
        id: admin,
        organisationId: org,
        subject: "admin",
        role: "admin" as const,
        displayName: "Admin",
      },
      { organisationId: org, subject: "editor", displayName: "Editor" },
      { organisationId: foreign, subject: "foreign", displayName: "Other Editor" },
    ],
    project: {
      organisationId: org,
      key: "WEB",
      name: "Web",
      leadId: admin,
      createdByUserId: admin,
      defaultStateId: crypto.randomUUID(),
      requireFrontendDesignApproval: true,
      archivedAt: archived ? new Date() : null,
      archivedByUserId: archived ? admin : null,
    },
  };
}

function auditFailure(store: LabelChanges): LabelChanges {
  return {
    ...store,
    audit: (member, fields) =>
      Effect.andThen(
        store.audit(member, fields),
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "test audit",
            params: undefined,
            cause: new Error("failed before commit"),
          }),
        ),
      ),
  };
}

function sqliteBackend(db: SqliteDatabase, archived = false) {
  return Effect.gen(function* () {
    const data = fixture(archived);
    yield* db.insert(sqlite.organisations).values(data.orgs);
    const [admin, editor, foreign] = yield* db
      .insert(sqlite.users)
      .values(data.members)
      .returning();
    const [project] = yield* db.insert(sqlite.projects).values(data.project).returning();
    expect(project).toMatchObject({
      archivedAt: data.project.archivedAt,
      archivedByUserId: data.project.archivedByUserId,
    });
    const inventory = labelInventorySqlite(db);
    return {
      admin: admin!,
      editor: editor!,
      foreign: foreign!,
      create: (member, fields) => createLabelWith(inventory, member, fields),
      list: (member, query) => listLabelsWith(inventory, member, query),
      change: (member, id, fields, failAudit) =>
        db.transaction((tx) => {
          const changes = labelChangesSqlite(tx);
          return changeLabelWith(failAudit ? auditFailure(changes) : changes, member, id, fields);
        }),
      auditCount: (member) =>
        db
          .select({ id: sqlite.auditLogs.id })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, member.organisationId))
          .pipe(Effect.map((rows) => rows.length)),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb, archived = false) {
  return Effect.gen(function* () {
    const data = fixture(archived);
    yield* db.insert(postgres.organisations).values(data.orgs);
    const [admin, editor, foreign] = yield* db
      .insert(postgres.users)
      .values(data.members)
      .returning();
    const [project] = yield* db.insert(postgres.projects).values(data.project).returning();
    expect(project).toMatchObject({
      archivedAt: data.project.archivedAt,
      archivedByUserId: data.project.archivedByUserId,
    });
    return {
      admin: admin!,
      editor: editor!,
      foreign: foreign!,
      create: (member, fields) =>
        createLabel(member, fields).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      list: (member, query) =>
        listLabels(member, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      change: (member, id, fields, failAudit) =>
        failAudit
          ? db.transaction((tx) =>
              Effect.andThen(
                lockIssues(tx, member),
                changeLabelWith(auditFailure(labelChangesPostgres(tx)), member, id, fields),
              ),
            )
          : changeLabel(member, id, fields).pipe(
              Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
            ),
      auditCount: (member) =>
        db
          .select({ id: postgres.auditLogs.id })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, member.organisationId))
          .pipe(Effect.map((rows) => rows.length)),
    } satisfies Backend;
  });
}

function cases(
  run: (
    use: (backend: Backend) => Effect.Effect<void, unknown>,
    archived?: boolean,
  ) => Promise<void>,
) {
  test("lists and pages active labels, preserving exact names and organisation scope", () =>
    run(({ admin, foreign, create, list }) =>
      Effect.gen(function* () {
        const exact = yield* create(admin, label("Café"));
        const lowercase = yield* create(admin, label("café"));
        yield* create(admin, label("Archived", "archived"));
        yield* create(foreign, label("Café"));
        expect(yield* Effect.flip(create(admin, label("Café")))).toMatchObject({ status: 409 });

        expect(
          (yield* list(admin, { state: "archived", q: "RCH", includeArchived: false })).items.map(
            (item) => item.name,
          ),
        ).toEqual(["Archived"]);
        expect(
          (yield* list(admin, { state: "active", includeArchived: true, q: "FÉ" })).items,
        ).toHaveLength(2);
        expect((yield* list(admin, { q: "%" })).items).toHaveLength(0);
        const first = yield* list(admin, { limit: 1 });
        expect(
          yield* Effect.flip(list(admin, { q: "café", cursor: first.nextCursor! })),
        ).toMatchObject({ status: 400 });
        const second = yield* list(admin, { limit: 1, cursor: first.nextCursor! });
        expect(first.nextCursor).toBeString();
        expect(second.nextCursor).toBeNull();
        expect(new Set([...first.items, ...second.items].map(({ id }) => id))).toEqual(
          new Set([exact.id, lowercase.id]),
        );
        expect(yield* Effect.flip(list(foreign, { cursor: first.nextCursor! }))).toMatchObject({
          status: 400,
        });
        expect(
          (yield* list(admin, { includeArchived: true })).items.map(({ name }) => name),
        ).toContain("Archived");
      }),
    ));

  for (const archived of [false, true]) {
    test(`enforces frontend rename authority and audit rollback with project archived=${archived}`, () =>
      run(
        ({ admin, editor, foreign, create, list, change, auditCount }) =>
          Effect.gen(function* () {
            const { id } = yield* create(admin, label("Frontend"));
            yield* create(admin, label("Existing"));
            expect(yield* Effect.flip(change(foreign, id, label("Other")))).toMatchObject({
              status: 404,
            });
            expect(yield* Effect.flip(change(editor, id, label("Other")))).toMatchObject({
              status: 403,
            });
            expect(yield* Effect.flip(change(admin, id, label("Existing")))).toMatchObject({
              status: 409,
            });
            expect(yield* Effect.flip(change(admin, id, label("Changed"), true))).toBeInstanceOf(
              EffectDrizzleQueryError,
            );
            expect((yield* list(admin, {})).items.find((row) => row.id === id)?.name).toBe(
              "Frontend",
            );
            expect(yield* auditCount(admin)).toBe(0);
            expect(yield* change(admin, id.toUpperCase(), label("Changed"))).toMatchObject({
              id,
              name: "Changed",
            });
            expect(yield* auditCount(admin)).toBe(1);
          }),
        archived,
      ));
  }

  test("rename preflights preserve exact names, current-ID exclusion and organisation scope", () =>
    run(({ admin, foreign, create, change }) =>
      Effect.gen(function* () {
        const current = yield* create(admin, label("Café"));
        yield* create(admin, label("café"));
        yield* create(foreign, label("Foreign"));
        const frontend = yield* create(foreign, label("Frontend"));

        expect(yield* change(admin, current.id.toUpperCase(), label("Café"))).toMatchObject({
          id: current.id,
          name: "Café",
        });
        expect(yield* Effect.flip(change(admin, current.id, label("café")))).toMatchObject({
          status: 409,
        });
        expect(yield* change(admin, current.id, label("CAFÉ"))).toMatchObject({ name: "CAFÉ" });
        expect(yield* change(admin, current.id, label("Foreign"))).toMatchObject({
          name: "Foreign",
        });
        expect(yield* change(foreign, frontend.id, label("Other"))).toMatchObject({
          name: "Other",
        });
      }),
    ));
}

describe("SQLite labels", () => {
  cases((use, archived) => withSqlite((db) => Effect.flatMap(sqliteBackend(db, archived), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL labels", () => {
  cases(async (use, archived) => {
    const database = await isolatedDatabase("labels_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db, archived), use)).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});
