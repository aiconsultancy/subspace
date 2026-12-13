import { describe, expect, setSystemTime, test } from "bun:test";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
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
import type { Member } from "../src/identity";
import { createChatUploadWith, digest } from "../src/media";
import { createProjectAttachmentWith } from "../src/project-media";
import * as postgres from "../src/schema";
import {
  Storage,
  storage,
  UNCERTAIN_WRITE_WINDOW,
  uploadObjectKey,
  uploadWriteDeadline,
  uploadWriteLease,
} from "../src/storage";
import type { ChatUploadStore } from "../src/stores/chat-uploads/contract";
import { chatUploadStorePostgres } from "../src/stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "../src/stores/chat-uploads/sqlite";
import type { MediaReadStore } from "../src/stores/media-reads/contract";
import { mediaReadStorePostgres } from "../src/stores/media-reads/postgres";
import { mediaReadStoreSqlite } from "../src/stores/media-reads/sqlite";
import type { MediaWriteStore } from "../src/stores/media-writes/contract";
import { mediaWriteStorePostgres } from "../src/stores/media-writes/postgres";
import { mediaWriteStoreSqlite } from "../src/stores/media-writes/sqlite";
import { purgeUploadsPostgres } from "../src/stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "../src/stores/upload-cleanup/sqlite";
import { writeReservedUploads } from "../src/upload-write";
import { localDatabase } from "./local-database";
import { withSqlite } from "./local-sqlite";

const hour = 3_600_000;
const fixtureBytes = Buffer.from("a");
const testDatabase = process.env.TEST_DATABASE_URL;
const migrationsFolder = fileURLToPath(new URL("../drizzle", import.meta.url));

type BlobStore = (typeof Storage)["Service"];
type Spec = {
  readonly fileName: string;
  readonly state: "ready" | "pending" | "deleted";
  readonly ageMs: number;
  readonly expired?: boolean;
  readonly purged?: boolean;
  readonly writeLeaseUntil?: Date;
};
type Fixture = ReturnType<typeof fixture> & {
  readonly project?: ReturnType<typeof projectFixture>;
};
type Row = {
  id: string;
  clientId: string | null;
  organisationId: string;
  projectId: string | null;
  kind: string;
  fileName: string;
  state: string;
  purgedAt: Date | null;
  writeLeaseUntil: Date | null;
};
type Snapshot = Record<string, { state: string; purged: boolean; blob: boolean }>;
type Harness = {
  readonly insert: (data: Fixture) => Effect.Effect<Member, unknown>;
  readonly rows: Effect.Effect<readonly Row[], unknown>;
  readonly purge: Effect.Effect<void, unknown, Storage>;
  readonly chats: ChatUploadStore;
  readonly reads: MediaReadStore;
  readonly writes: MediaWriteStore;
};

function fixture(specs: readonly Spec[]) {
  const organisationId = crypto.randomUUID();
  const uploadedById = crypto.randomUUID();
  const now = Date.now();
  return {
    organisation: { id: organisationId, provider: "dev" as const, externalId: organisationId },
    member: { id: uploadedById, organisationId, subject: "ada", displayName: "Ada" },
    uploads: specs.map(
      ({ fileName, state, ageMs, expired = false, purged = false, writeLeaseUntil }) => ({
        id: crypto.randomUUID(),
        clientId: crypto.randomUUID(),
        organisationId,
        uploadedById,
        kind: "chat" as const,
        chatSourceVerified: true,
        fileName,
        contentType: "text/plain" as const,
        sizeBytes: fixtureBytes.length,
        sha256: digest(fixtureBytes),
        state,
        expiresAt: new Date(now + (expired ? -hour : hour)),
        createdAt: new Date(now - ageMs),
        purgedAt: purged ? new Date(now - hour) : null,
        writeLeaseUntil: writeLeaseUntil ?? null,
      }),
    ),
  };
}

function projectFixture({ member }: ReturnType<typeof fixture>) {
  return {
    id: crypto.randomUUID(),
    organisationId: member.organisationId,
    key: "DOC",
    name: "Documents",
    createdByUserId: member.id,
    leadId: member.id,
    defaultStateId: crypto.randomUUID(),
  };
}

function uploadProjectFile(harness: Harness, store: BlobStore) {
  return Effect.gen(function* () {
    const data = fixture([]);
    const project = projectFixture(data);
    const member = yield* harness.insert({ ...data, project });
    return yield* createProjectAttachmentWith(harness.writes, member, project.id, {
      fileName: "notes.txt",
      contentType: "text/plain",
      base64: fixtureBytes.toString("base64"),
    }).pipe(Effect.provideService(Storage, store));
  });
}

const byName = (data: Fixture, fileName: string) =>
  data.uploads.find((row) => row.fileName === fileName)!;

const putBlobs = (blobs: BlobStore, data: Fixture) =>
  Effect.forEach(
    data.uploads,
    (row) => Effect.promise(() => blobs.put(uploadObjectKey(row), fixtureBytes)),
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
      const [member] = yield* db.insert(sqlite.users).values(data.member).returning();
      if (data.project) yield* db.insert(sqlite.projects).values(data.project);
      if (data.uploads.length) yield* db.insert(sqlite.uploads).values(data.uploads);
      return member!;
    }),
  rows: db.select().from(sqlite.uploads),
  purge: purgeUploadsSqlite(db),
  chats: chatUploadStoreSqlite(db),
  reads: mediaReadStoreSqlite(db),
  writes: mediaWriteStoreSqlite(db),
});

const postgresHarness = (db: EffectPgDatabase): Harness => ({
  insert: (data) =>
    Effect.gen(function* () {
      yield* db.insert(postgres.organisations).values(data.organisation);
      const [member] = yield* db.insert(postgres.users).values(data.member).returning();
      if (data.project) yield* db.insert(postgres.projects).values(data.project);
      if (data.uploads.length) yield* db.insert(postgres.uploads).values(data.uploads);
      return member!;
    }),
  rows: db.select().from(postgres.uploads),
  purge: purgeUploadsPostgres(db),
  chats: chatUploadStorePostgres(db),
  reads: mediaReadStorePostgres(db),
  writes: mediaWriteStorePostgres(db),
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
  test("holds an uncertain project attachment PUT for reconciliation and retries deletion", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const attempts: string[] = [];
          let put: { row: Row | undefined; key: string; deadline: Date | undefined } | undefined;
          const store: BlobStore = {
            ...blobs,
            put: async (key, _bytes, deadline) => {
              const [row] = await Effect.runPromise(harness.rows);
              put = { row, key, deadline };
              if (deadline) setSystemTime(deadline.valueOf());
              return "unknown";
            },
            delete: async (key) => {
              attempts.push(key);
              if (attempts.length === 1) throw new Error("Temporary storage failure.");
              await blobs.delete(key);
            },
          };
          try {
            expect(yield* Effect.result(uploadProjectFile(harness, store))).toMatchObject({
              _tag: "Failure",
              failure: new Error("Object storage operation failed"),
            });
            const pending = put?.row;
            expect(pending).toMatchObject({ kind: "project", state: "pending", purgedAt: null });
            expect(pending!.projectId).not.toBeNull();
            expect(pending!.writeLeaseUntil).not.toBeNull();
            expect(put?.key).toBe(uploadObjectKey(pending!));
            expect(put?.deadline).toEqual(uploadWriteDeadline(pending!.writeLeaseUntil!));

            const [row] = yield* harness.rows;
            const holdUntil = Date.now() + UNCERTAIN_WRITE_WINDOW;
            expect(row).toMatchObject({
              state: "deleted",
              purgedAt: null,
              writeLeaseUntil: new Date(holdUntil),
            });
            const key = uploadObjectKey(row!);
            // The object arrives after the writer reports an unknown outcome.
            expect(yield* Effect.promise(() => blobs.put(key, fixtureBytes))).toBe("written");
            const sweep = harness.purge.pipe(Effect.provideService(Storage, store));
            setSystemTime(holdUntil - 1);
            yield* sweep;
            expect(attempts).toEqual([]);

            setSystemTime(holdUntil);
            yield* sweep;
            expect(attempts).toEqual([key]);
            expect(yield* snapshot(harness, blobs)).toEqual({
              "notes.txt": { state: "deleted", purged: false, blob: true },
            });
            yield* sweep;
            yield* sweep;
            expect(attempts).toEqual([key, key]);
            expect(yield* snapshot(harness, blobs)).toEqual({
              "notes.txt": { state: "deleted", purged: true, blob: false },
            });
          } finally {
            setSystemTime();
          }
        }),
      ),
    ));

  test("discards a refused project attachment PUT and acknowledges deletion immediately", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const store: BlobStore = {
            ...blobs,
            put: async () => "refused",
            delete: async (key) => {
              const [row] = await Effect.runPromise(harness.rows);
              expect(key).toBe(uploadObjectKey(row!));
              expect(row).toMatchObject({
                state: "deleted",
                writeLeaseUntil: null,
                purgedAt: null,
              });
              await blobs.delete(key);
            },
          };
          expect(yield* Effect.result(uploadProjectFile(harness, store))).toMatchObject({
            _tag: "Failure",
            failure: new Error("Object storage operation failed"),
          });
          expect(yield* snapshot(harness, blobs)).toEqual({
            "notes.txt": { state: "deleted", purged: true, blob: false },
          });
        }),
      ),
    ));

  test.each(["lease updated", "lease update failed"] as const)(
    "reconciles an unknown PUT that commits after an early delete and releases its chat UUID (%s)",
    (result) =>
      run((harness) =>
        withBlobs((blobs) =>
          Effect.gen(function* () {
            const lease = uploadWriteLease();
            const data = fixture([
              { fileName: "late.txt", state: "pending", ageMs: 2 * hour, writeLeaseUntil: lease },
            ]);
            const row = byName(data, "late.txt");
            const key = uploadObjectKey(row);
            const removed: string[] = [];
            const store: BlobStore = {
              ...blobs,
              delete: async (name) => {
                removed.push(name);
                await blobs.delete(name);
              },
              put: async (_key, _bytes, deadline) => {
                expect(deadline).toEqual(uploadWriteDeadline(lease));
                // The client has timed out. Let a sweep run before the writer reports it.
                setSystemTime(deadline!.valueOf() + 250);
                await Effect.runPromise(sweep);
                return "unknown";
              },
            };
            const sweep = harness.purge.pipe(Effect.provideService(Storage, store));
            const cleanup =
              result === "lease updated"
                ? harness.chats.cleanup
                : {
                    ...harness.chats.cleanup,
                    discard: () =>
                      Effect.fail(
                        new EffectDrizzleQueryError({
                          query: "update uploads",
                          params: undefined,
                          cause: "Test: lease update failed",
                        }),
                      ),
                  };
            const member = yield* harness.insert(data);
            try {
              const write = writeReservedUploads(
                Effect.succeed({
                  kind: "reserved" as const,
                  pending: [{ row, loadBytes: Effect.succeed(fixtureBytes) }],
                  publish: Effect.die("An uncertain PUT must not be published"),
                }),
                cleanup,
              );
              const outcome = yield* Effect.result(
                write.pipe(Effect.provideService(Storage, store)),
              );
              expect(outcome).toMatchObject({
                _tag: "Failure",
                failure: new Error("Object storage operation failed"),
              });
              expect(removed).toEqual([]);
              const holdUntil =
                result === "lease updated" ? new Date(Date.now() + UNCERTAIN_WRITE_WINDOW) : lease;
              expect((yield* harness.rows)[0]).toMatchObject({
                state: result === "lease updated" ? "deleted" : "pending",
                clientId: result === "lease updated" ? null : row.clientId,
                purgedAt: null,
                writeLeaseUntil: holdUntil,
              });

              // An early object deletion succeeds while the endpoint is still processing the PUT.
              yield* Effect.promise(() => blobs.delete(key));
              expect(yield* Effect.promise(() => hasBlob(blobs, key))).toBe(false);
              expect(yield* Effect.promise(() => blobs.put(key, fixtureBytes))).toBe("written");

              setSystemTime(holdUntil.valueOf() - 1);
              yield* sweep;
              expect(removed).toEqual([]);
              expect((yield* harness.rows)[0]?.purgedAt).toBeNull();
              expect(yield* Effect.promise(() => hasBlob(blobs, key))).toBe(true);

              setSystemTime(holdUntil);
              yield* sweep;
              yield* sweep;
              expect(removed).toEqual([key]);
              expect(yield* snapshot(harness, blobs)).toEqual({
                "late.txt": { state: "deleted", purged: true, blob: false },
              });
              const retry = yield* createChatUploadWith(harness.reads, harness.chats, member, {
                uploadId: row.clientId,
                fileName: row.fileName,
                contentType: row.contentType,
                base64: fixtureBytes.toString("base64"),
              }).pipe(Effect.provideService(Storage, blobs));
              expect(retry.id).toBe(row.clientId);
              const ready = yield* harness.chats.findByClientId(row.organisationId, row.clientId);
              expect(ready).toMatchObject({ state: "ready" });
              expect(ready?.id).not.toBe(row.id);
            } finally {
              setSystemTime();
            }
          }),
        ),
      ),
  );

  test("clears the lease and acknowledges a settled refusal immediately", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            {
              fileName: "refused",
              state: "pending",
              ageMs: 0,
              writeLeaseUntil: uploadWriteLease(),
            },
          ]);
          const row = byName(data, "refused");
          const removed: string[] = [];
          const store: BlobStore = {
            ...blobs,
            put: async () => "refused",
            delete: async (name) => {
              removed.push(name);
              await blobs.delete(name);
            },
          };
          yield* harness.insert(data);
          const write = writeReservedUploads(
            Effect.succeed({
              kind: "reserved" as const,
              pending: [{ row, loadBytes: Effect.succeed(Uint8Array.of(1)) }],
              publish: Effect.die("A refused PUT must not be published"),
            }),
            harness.chats.cleanup,
          );
          expect(
            yield* Effect.result(write.pipe(Effect.provideService(Storage, store))),
          ).toMatchObject({
            _tag: "Failure",
            failure: new Error("Object storage operation failed"),
          });
          expect((yield* harness.rows)[0]?.writeLeaseUntil).toBeNull();
          expect(yield* snapshot(harness, blobs)).toEqual({
            refused: { state: "deleted", purged: true, blob: false },
          });
          yield* harness.purge.pipe(Effect.provideService(Storage, store));
          expect(removed).toEqual([uploadObjectKey(row)]);
        }),
      ),
    ));

  test("rechecks the lease when claiming a row listed before its lease was extended", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            { fileName: "first", state: "deleted", ageMs: 3 * hour },
            { fileName: "protected", state: "deleted", ageMs: 2 * hour },
          ]);
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          const first = uploadObjectKey(byName(data, "first"));
          const protectedRow = byName(data, "protected");
          const extendDuringSweep: BlobStore = {
            ...blobs,
            delete: async (name) => {
              if (name === first) {
                await Effect.runPromise(
                  harness.chats.cleanup.discard(protectedRow, uploadWriteLease()),
                );
              }
              await blobs.delete(name);
            },
          };
          yield* harness.purge.pipe(Effect.provideService(Storage, extendDuringSweep));
          expect(yield* snapshot(harness, blobs)).toEqual({
            first: { state: "deleted", purged: true, blob: false },
            protected: { state: "deleted", purged: false, blob: true },
          });
        }),
      ),
    ));

  test("rechecks the lease when acknowledging a purge claimed before its lease was extended", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            {
              fileName: "late.txt",
              state: "pending",
              ageMs: 2 * hour,
              writeLeaseUntil: new Date(Date.now() - 1),
            },
          ]);
          const row = byName(data, "late.txt");
          const key = uploadObjectKey(row);
          const holdUntil = new Date(Date.now() + UNCERTAIN_WRITE_WINDOW);
          const extendDuringRemoval: BlobStore = {
            ...blobs,
            delete: async (name) => {
              expect((await Effect.runPromise(harness.rows))[0]?.state).toBe("deleted");
              expect(await Effect.runPromise(harness.chats.cleanup.discard(row, holdUntil))).toBe(
                true,
              );
              await blobs.delete(name);
              // The acknowledgement must use the claim's cutoff even after the lease expires.
              setSystemTime(holdUntil.valueOf());
            },
          };
          yield* harness.insert(data);
          yield* putBlobs(blobs, data);
          try {
            yield* harness.purge.pipe(Effect.provideService(Storage, extendDuringRemoval));
            expect((yield* harness.rows)[0]).toMatchObject({
              state: "deleted",
              purgedAt: null,
              writeLeaseUntil: holdUntil,
            });
            expect(yield* Effect.promise(() => hasBlob(blobs, key))).toBe(false);
            expect(yield* Effect.promise(() => blobs.put(key, fixtureBytes))).toBe("written");

            yield* harness.purge.pipe(Effect.provideService(Storage, blobs));
            expect(yield* snapshot(harness, blobs)).toEqual({
              "late.txt": { state: "deleted", purged: true, blob: false },
            });
          } finally {
            setSystemTime();
          }
        }),
      ),
    ));

  test("scans only the oldest 100 eligible uploads before retrying the remainder", () =>
    run((harness) =>
      withBlobs((blobs) =>
        Effect.gen(function* () {
          const data = fixture([
            ...Array.from({ length: 101 }, (_, index) => ({
              fileName: `deleted-${index}`,
              state: "deleted" as const,
              ageMs: index * hour,
            })),
            {
              fileName: "leased",
              state: "deleted",
              ageMs: 102 * hour,
              writeLeaseUntil: uploadWriteLease(),
            },
          ]);
          const eligible = data.uploads.slice(0, -1);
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
          expect(removed).toEqual(eligible.slice(1).reverse().map(uploadObjectKey));
          expect((yield* harness.rows).filter((row) => row.purgedAt !== null)).toHaveLength(100);
          yield* purge;
          expect(removed).toEqual(eligible.toReversed().map(uploadObjectKey));
          expect(
            (yield* harness.rows).filter((row) => row.purgedAt === null).map((row) => row.fileName),
          ).toEqual(["leased"]);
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
          const expired = byName(data, "expired");
          const expiredKey = uploadObjectKey(expired);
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
          expect((yield* harness.rows).find((row) => row.id === expired.id)).toMatchObject({
            clientId: expired.clientId,
          });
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
              if (name === first)
                finalised = (await Effect.runPromise(harness.chats.markReady(later))) !== undefined;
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
                finalised = (await Effect.runPromise(harness.chats.markReady(stale))) !== undefined;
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
              Effect.forEach(data.uploads, (row) => harness.chats.markReady(row), {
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
