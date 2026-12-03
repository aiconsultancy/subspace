import { describe, expect, test } from "bun:test";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { Storage, storage, uploadObjectKey } from "../src/storage";
import { chatUploadStorePostgres } from "../src/stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "../src/stores/chat-uploads/sqlite";
import { purgeUploadsPostgres } from "../src/stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "../src/stores/upload-cleanup/sqlite";
import { localDatabase } from "./local-database";
import { withSqlite } from "./local-sqlite";

const hour = 3_600_000;
const testDatabase = process.env.TEST_DATABASE_URL;
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

type BlobStore = (typeof Storage)["Service"];
type Spec = {
  readonly fileName: string;
  readonly state: "ready" | "pending" | "deleted";
  readonly ageMs: number;
  readonly expired?: boolean;
  readonly purged?: boolean;
};
type Fixture = ReturnType<typeof fixture>;
type Row = {
  id: string;
  organisationId: string;
  fileName: string;
  state: string;
  purgedAt: Date | null;
};
type Snapshot = Record<string, { state: string; purged: boolean; blob: boolean }>;
type Harness = {
  readonly insert: (data: Fixture) => Effect.Effect<void, unknown>;
  readonly rows: Effect.Effect<readonly Row[], unknown>;
  readonly purge: Effect.Effect<void, unknown, Storage>;
  readonly finalise: (row: Pick<Row, "id" | "organisationId">) => Effect.Effect<boolean, unknown>;
};

function fixture(specs: readonly Spec[]) {
  const organisationId = crypto.randomUUID();
  const uploadedById = crypto.randomUUID();
  const now = Date.now();
  return {
    organisation: { id: organisationId, provider: "dev" as const, externalId: organisationId },
    member: { id: uploadedById, organisationId, subject: "ada", displayName: "Ada" },
    uploads: specs.map(({ fileName, state, ageMs, expired = false, purged = false }) => ({
      id: crypto.randomUUID(),
      clientId: crypto.randomUUID(),
      organisationId,
      uploadedById,
      kind: "chat" as const,
      fileName,
      contentType: "text/plain",
      sizeBytes: 1,
      sha256: "01".repeat(32),
      state,
      expiresAt: new Date(now + (expired ? -hour : hour)),
      createdAt: new Date(now - ageMs),
      purgedAt: purged ? new Date(now - hour) : null,
    })),
  };
}

const byName = (data: Fixture, fileName: string) =>
  data.uploads.find((row) => row.fileName === fileName)!;

const putBlobs = (blobs: BlobStore, data: Fixture) =>
  Effect.forEach(
    data.uploads,
    (row) => Effect.promise(() => blobs.put(uploadObjectKey(row), Uint8Array.of(1))),
    { discard: true },
  );

const hasBlob = (blobs: BlobStore, key: string) =>
  blobs.get(key).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    },
  );

const snapshot = (harness: Harness, blobs: BlobStore) =>
  Effect.gen(function* () {
    const rows = yield* harness.rows;
    const entries = yield* Effect.forEach(rows, (row) =>
      Effect.promise(() => hasBlob(blobs, uploadObjectKey(row))).pipe(
        Effect.map(
          (blob) =>
            [row.fileName, { state: row.state, purged: row.purgedAt !== null, blob }] as const,
        ),
      ),
    );
    return Object.fromEntries(entries) as Snapshot;
  });

const withBlobs = <A, E>(use: (blobs: BlobStore) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "subspace-upload-cleanup-"))),
    (directory) => use(storage({ STORAGE_PATH: directory })),
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );

const sqliteHarness = (db: SqliteDatabase): Harness => ({
  insert: (data) =>
    Effect.gen(function* () {
      yield* db.insert(sqlite.organisations).values(data.organisation);
      yield* db.insert(sqlite.users).values(data.member);
      yield* db.insert(sqlite.uploads).values(data.uploads);
    }),
  rows: db.select().from(sqlite.uploads),
  purge: purgeUploadsSqlite(db),
  finalise: (row) =>
    chatUploadStoreSqlite(db)
      .markReady(row)
      .pipe(Effect.map((ready) => ready !== undefined)),
});

const postgresHarness = (db: EffectPgDatabase): Harness => ({
  insert: (data) =>
    Effect.gen(function* () {
      yield* db.insert(postgres.organisations).values(data.organisation);
      yield* db.insert(postgres.users).values(data.member);
      yield* db.insert(postgres.uploads).values(data.uploads);
    }),
  rows: db.select().from(postgres.uploads),
  purge: purgeUploadsPostgres(db),
  finalise: (row) =>
    chatUploadStorePostgres(db)
      .markReady(row)
      .pipe(Effect.map((ready) => ready !== undefined)),
});

/** A fresh database with the API's migrations applied, dropped after use. */
async function isolatedPostgres() {
  const local = localDatabase(testDatabase!);
  const name = `upload_cleanup_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client(local.settings(local.database));
  await admin.connect();
  const drop = async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  };
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    const url = local.urlFor(name);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* migrate(yield* Database, { migrationsFolder });
      }).pipe(Effect.provide(databaseLayer(url, 2))),
    );
    return { url, drop };
  } catch (error) {
    await drop();
    throw error;
  }
}

async function withPostgres(use: (harness: Harness) => Effect.Effect<void, unknown>) {
  const database = await isolatedPostgres();
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* use(postgresHarness(yield* Database));
      }).pipe(Effect.provide(databaseLayer(database.url))),
    );
  } finally {
    await database.drop();
  }
}

function scenarios(
  run: (use: (harness: Harness) => Effect.Effect<void, unknown>) => Promise<void>,
) {
  test("scans only the oldest 100 eligible uploads before retrying the remainder", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture(
            Array.from({ length: 101 }, (_, index) => ({
              fileName: `deleted-${index}`,
              state: "deleted" as const,
              ageMs: index * hour,
            })),
          );
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          const removed: string[] = [];
          const recordingRemoval = {
            ...blobs,
            delete: async (name: string) => {
              removed.push(name);
              await blobs.delete(name);
            },
          };
          const purge = harness.purge.pipe(Effect.provideService(Storage, recordingRemoval));
          yield* purge;
          expect(removed).toEqual(data.uploads.slice(1).reverse().map(uploadObjectKey));
          expect((yield* harness.rows).filter((row) => row.purgedAt !== null)).toHaveLength(100);
          yield* purge;
          expect(removed).toEqual(data.uploads.toReversed().map(uploadObjectKey));
          expect((yield* harness.rows).every((row) => row.purgedAt !== null)).toBe(true);
        }),
      ),
    ));

  test("purges eligible uploads and retries failed blob removals", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            { fileName: "expired", state: "ready", ageMs: 3 * hour, expired: true },
            { fileName: "old-pending", state: "pending", ageMs: 2 * hour },
            { fileName: "deleted", state: "deleted", ageMs: hour },
            { fileName: "recent-pending", state: "pending", ageMs: 0 },
            { fileName: "ready", state: "ready", ageMs: 0 },
            { fileName: "already-purged", state: "deleted", ageMs: 2 * hour, purged: true },
          ]);
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          const expiredKey = uploadObjectKey(byName(data, "expired"));
          const failing = {
            ...blobs,
            delete: async (name: string) => {
              if (name === expiredKey) throw new Error("Temporary storage failure.");
              await blobs.delete(name);
            },
          };
          yield* harness.purge.pipe(Effect.provideService(Storage, failing));
          expect(yield* snapshot(harness, blobs)).toEqual({
            expired: { state: "deleted", purged: false, blob: true },
            "old-pending": { state: "deleted", purged: true, blob: false },
            deleted: { state: "deleted", purged: true, blob: false },
            "recent-pending": { state: "pending", purged: false, blob: true },
            ready: { state: "ready", purged: false, blob: true },
            "already-purged": { state: "deleted", purged: true, blob: true },
          });
          yield* harness.purge.pipe(Effect.provideService(Storage, blobs));
          expect(yield* snapshot(harness, blobs)).toEqual({
            expired: { state: "deleted", purged: true, blob: false },
            "old-pending": { state: "deleted", purged: true, blob: false },
            deleted: { state: "deleted", purged: true, blob: false },
            "recent-pending": { state: "pending", purged: false, blob: true },
            ready: { state: "ready", purged: false, blob: true },
            "already-purged": { state: "deleted", purged: true, blob: true },
          });
        }),
      ),
    ));

  test("does not purge an upload finalised after the purge listed it", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            { fileName: "listed-first", state: "pending", ageMs: 3 * hour },
            { fileName: "finalised-later", state: "pending", ageMs: 2 * hour },
          ]);
          const first = uploadObjectKey(byName(data, "listed-first"));
          const later = byName(data, "finalised-later");
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          let finalised: boolean | undefined;
          const finalisingDuringRemoval = {
            ...blobs,
            delete: async (name: string) => {
              if (name === first) finalised = await Effect.runPromise(harness.finalise(later));
              await blobs.delete(name);
            },
          };
          yield* harness.purge.pipe(Effect.provideService(Storage, finalisingDuringRemoval));
          expect(finalised).toBe(true);
          expect(yield* snapshot(harness, blobs)).toEqual({
            "listed-first": { state: "deleted", purged: true, blob: false },
            "finalised-later": { state: "ready", purged: false, blob: true },
          });
        }),
      ),
    ));

  test("claims an upload before removing its blob and stamps the purge afterwards", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([{ fileName: "stale", state: "pending", ageMs: 2 * hour }]);
          const stale = byName(data, "stale");
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          let during: { state: string; purged: boolean } | undefined;
          let finalised: boolean | undefined;
          const inspectingRemoval = {
            ...blobs,
            delete: async (name: string) => {
              if (name === uploadObjectKey(stale)) {
                const rows = await Effect.runPromise(harness.rows);
                const row = rows.find(({ id }) => id === stale.id)!;
                during = { state: row.state, purged: row.purgedAt !== null };
                finalised = await Effect.runPromise(harness.finalise(stale));
              }
              await blobs.delete(name);
            },
          };
          yield* harness.purge.pipe(Effect.provideService(Storage, inspectingRemoval));
          expect(during).toEqual({ state: "deleted", purged: false });
          expect(finalised).toBe(false);
          expect(yield* snapshot(harness, blobs)).toEqual({
            stale: { state: "deleted", purged: true, blob: false },
          });
        }),
      ),
    ));

  test("concurrent finalisation and purge agree on each upload's outcome", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture(
            Array.from({ length: 20 }, (_, index) => ({
              fileName: `stale-${index}`,
              state: "pending" as const,
              ageMs: 2 * hour,
            })),
          );
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          const [finalised] = yield* Effect.all(
            [
              Effect.forEach(data.uploads, (row) => harness.finalise(row), {
                concurrency: "unbounded",
              }),
              harness.purge.pipe(Effect.provideService(Storage, blobs)),
            ],
            { concurrency: "unbounded" },
          );
          const final = yield* snapshot(harness, blobs);
          data.uploads.forEach((row, index) => {
            expect(final[row.fileName]).toEqual(
              finalised[index]
                ? { state: "ready", purged: false, blob: true }
                : { state: "deleted", purged: true, blob: false },
            );
          });
        }),
      ),
    ));

  test("overlapping purge runs leave every eligible upload purged", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture(
            Array.from({ length: 10 }, (_, index) => ({
              fileName: `stale-${index}`,
              state: "pending" as const,
              ageMs: 2 * hour,
            })),
          );
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          const purge = harness.purge.pipe(Effect.provideService(Storage, blobs));
          yield* Effect.all([purge, purge], { concurrency: "unbounded" });
          expect(yield* snapshot(harness, blobs)).toEqual(
            Object.fromEntries(
              data.uploads.map(({ fileName }) => [
                fileName,
                { state: "deleted", purged: true, blob: false },
              ]),
            ),
          );
        }),
      ),
    ));
}

describe("SQLite upload cleanup", () =>
  scenarios((use) => withSqlite((db) => use(sqliteHarness(db)))));

describe.skipIf(!testDatabase)("PostgreSQL upload cleanup", () => scenarios(withPostgres));
