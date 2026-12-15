import { describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { validateHumanApprovalTypes } from "../src/document-approval-policy";
import type { Member } from "../src/identity";
import { listTypes, readType, readTypeWith, writeType } from "../src/project-documents/types";
import * as postgres from "../src/schema";
import type {
  ChangeDocumentType,
  DocumentType,
  DocumentTypeQuery,
} from "../src/stores/document-types/contract";
import {
  documentTypeStoreSqlite,
  lookupDocumentTypeSqlite,
} from "../src/stores/document-types/sqlite";
import { validateHumanApprovalTypesSqlite } from "../src/stores/review-settings/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Backend = {
  admin: Member;
  editor: Member;
  foreign: Member;
  write: (member: Member, input: ChangeDocumentType) => Effect.Effect<DocumentType, unknown>;
  list: (
    member: Member,
    query: DocumentTypeQuery,
  ) => Effect.Effect<
    { items: DocumentType[]; canManage: boolean; nextCursor: string | null },
    unknown
  >;
  active: (member: Member, id: string) => Effect.Effect<DocumentType, unknown>;
  validate: (
    member: Member,
    types: readonly string[],
    previous?: readonly string[],
  ) => Effect.Effect<string[], unknown>;
  /** Makes the organisation scoped, so people see only the projects they hold a grant on. */
  scope: () => Effect.Effect<void, unknown>;
};

function fixture() {
  const org = crypto.randomUUID();
  const foreign = crypto.randomUUID();
  return {
    organisations: [org, foreign].map((id) => ({ id, provider: "dev" as const, externalId: id })),
    members: [
      { organisationId: org, subject: "admin", displayName: "Admin", role: "admin" as const },
      { organisationId: org, subject: "editor", displayName: "Editor" },
      {
        organisationId: foreign,
        subject: "other",
        displayName: "Other Admin",
        role: "admin" as const,
      },
    ],
  };
}

function sqliteBackend(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const rows = fixture();
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    const [admin, editor, foreign] = yield* db
      .insert(sqlite.users)
      .values(rows.members)
      .returning();
    const selected = {
      backend: "sqlite" as const,
      ...sqliteIssueActivity(db, () => Effect.void),
    };
    const selectedOn = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
      effect.pipe(Effect.provideService(SelectedDatabase, selected));
    return {
      admin: admin!,
      editor: editor!,
      foreign: foreign!,
      write: (member, input) => selectedOn(writeType(member, input)),
      list: (member, query) => selectedOn(listTypes(member, query)),
      active: (member, id) => readTypeWith(lookupDocumentTypeSqlite(db), member, id),
      validate: (member, types, previous) =>
        db.transaction((tx) => validateHumanApprovalTypesSqlite(tx, member, types, previous)),
      scope: () =>
        db
          .update(sqlite.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(sqlite.organisations.id, rows.organisations[0]!.id))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb) {
  return Effect.gen(function* () {
    const rows = fixture();
    yield* db.insert(postgres.organisations).values(rows.organisations);
    const [admin, editor, foreign] = yield* db
      .insert(postgres.users)
      .values(rows.members)
      .returning();
    return {
      admin: admin!,
      editor: editor!,
      foreign: foreign!,
      write: (member, input) =>
        writeType(member, input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      list: (member, query) =>
        listTypes(member, query).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      active: (member, id) => db.transaction((tx) => readType(tx, member, id)),
      validate: (member, types, previous) =>
        db.transaction((tx) => validateHumanApprovalTypes(tx, member, types, previous)),
      scope: () =>
        db
          .update(postgres.organisations)
          .set({ initiativeAccessMode: "scoped" })
          .where(eq(postgres.organisations.id, rows.organisations[0]!.id))
          .pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
  test("a scoped organisation refuses a person waiting for access and a stale administrator's write", () =>
    run((b) =>
      Effect.gen(function* () {
        yield* b.scope();
        expect(yield* Effect.flip(b.list(b.editor, {}))).toMatchObject({ status: 403 });
        expect(
          yield* Effect.flip(b.write({ ...b.editor, role: "admin" as const }, { name: "Runbook" })),
        ).toMatchObject({
          status: 403,
          detail: "This operation requires a human organisation administrator.",
        });
        expect(yield* b.list(b.admin, {})).toMatchObject({ canManage: true });
      }),
    ));

  test("permits retaining a retired approval type but not adding retired or foreign types", () =>
    run(({ admin, foreign, write, validate }) =>
      Effect.gen(function* () {
        const local = yield* write(admin, { name: "Safety checklist" });
        const unrelated = yield* write(foreign, { name: "Foreign type" });
        expect(yield* validate(admin, ["spec", local.id.toUpperCase()])).toEqual([
          local.id,
          "spec",
        ]);
        expect(yield* Effect.flip(validate(admin, [local.id, unrelated.id]))).toMatchObject({
          status: 400,
        });
        yield* write(admin, { id: local.id, input: { version: 1, isActive: false } });
        expect(yield* Effect.flip(validate(admin, [local.id]))).toMatchObject({ status: 400 });
        expect(yield* validate(admin, [local.id], [local.id])).toEqual([local.id]);
      }),
    ));

  test("reserves names regardless of case within one organisation, even after retirement", () =>
    run(({ admin, editor, foreign, write, list, active }) =>
      Effect.gen(function* () {
        const catalogue = yield* list(admin, {});
        expect(catalogue.items).toMatchObject([
          { name: "Delivery Plan", isActive: true, version: 1 },
        ]);
        const plan = catalogue.items[0]!;
        expect(yield* Effect.flip(active(foreign, plan.id))).toMatchObject({ status: 404 });
        expect(yield* Effect.flip(write(admin, { name: "delivery plan" }))).toMatchObject({
          status: 409,
        });
        const type = yield* write(admin, { name: "Älpha" });
        expect(type).toEqual({
          id: expect.any(String),
          organisationId: admin.organisationId,
          name: "Älpha",
          isActive: true,
          version: 1,
        });
        expect(yield* Effect.flip(write(admin, { name: "älPHA" }))).toMatchObject({ status: 409 });
        expect(yield* Effect.flip(write(editor, { name: "Other" }))).toMatchObject({ status: 403 });
        expect(yield* write(foreign, { name: "älPHA" })).toMatchObject({
          name: "älPHA",
          version: 1,
        });
        expect(yield* Effect.flip(active(foreign, type.id))).toMatchObject({ status: 404 });
        expect((yield* list(editor, {})).canManage).toBe(false);

        yield* write(admin, { id: type.id.toUpperCase(), input: { version: 1, isActive: false } });
        expect(yield* Effect.flip(write(admin, { name: "älPHA" }))).toMatchObject({ status: 409 });
        expect(yield* Effect.flip(active(admin, type.id))).toMatchObject({ status: 404 });
        expect(yield* list(admin, {})).toEqual({
          items: [plan],
          canManage: true,
          nextCursor: null,
        });
        const all = (yield* list(admin, { includeRetired: true })).items;
        expect(all).toHaveLength(2);
        expect(all).toContainEqual(plan);
        expect(all.filter((item) => item.id === type.id)).toMatchObject([
          { id: type.id, isActive: false, version: 2 },
        ]);
      }),
    ));

  test("lets one versioned rename win and swaps the reserved name with it", () =>
    run(({ admin, write, active }) =>
      Effect.gen(function* () {
        const type = yield* write(admin, { name: "Earlier" });
        const race = yield* Effect.all(
          ["Ömega", "Äther"].map((name) =>
            Effect.result(write(admin, { id: type.id, input: { version: 1, name } })),
          ),
          { concurrency: "unbounded" },
        );
        const winners = race.filter(Result.isSuccess);
        const losers = race.filter(Result.isFailure);
        expect(winners).toHaveLength(1);
        expect(losers.map((result) => result.failure)).toMatchObject([
          { status: 409, currentVersion: 2 },
        ]);
        const name = winners[0]!.success.name;
        expect(yield* active(admin, type.id)).toMatchObject({ name, version: 2 });
        expect(yield* write(admin, { name: "EARLIER" })).toMatchObject({
          name: "EARLIER",
          version: 1,
        });
        expect(yield* Effect.flip(write(admin, { name: name.toLowerCase() }))).toMatchObject({
          status: 409,
        });
      }),
    ));
}

describe("SQLite document types", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));

  test("the unique key survives a rolled-back rename and rejects direct duplicate inserts", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { admin, write, active } = yield* sqliteBackend(db);
        const type = yield* write(admin, { name: "İzmir" });
        const org = admin.organisationId;
        const beforeCommit = yield* Effect.flip(
          documentTypeStoreSqlite(db).transaction(
            (tx) =>
              Effect.gen(function* () {
                yield* tx.update(org, type.id, { name: "Changed", version: 2 });
                return yield* Effect.fail("roll back");
              }),
            org,
          ),
        );
        expect(beforeCommit).toBe("roll back");
        expect(yield* active(admin, type.id)).toEqual(type);
        expect(yield* Effect.flip(write(admin, { name: "izmir" }))).toMatchObject({ status: 409 });
        const duplicate = yield* db
          .insert(sqlite.projectDocumentTypes)
          .values({ organisationId: org, name: "IZMIR", nameKey: "izmir" })
          .onConflictDoNothing()
          .returning();
        expect(duplicate).toEqual([]);
        expect(yield* write(admin, { name: "Changed" })).toMatchObject({ version: 1 });
      }),
    ));
});

describe.skipIf(!testDatabase)("PostgreSQL document types", () => {
  cases(async (use) => {
    const fixture = await isolatedDatabase("document_types_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db), use)).pipe(
          Effect.provide(databaseLayer(fixture.url)),
        ),
      );
    } finally {
      await fixture.drop();
    }
  });
});
