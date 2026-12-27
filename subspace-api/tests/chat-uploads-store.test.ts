import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { inArray } from "drizzle-orm";
import {
  chatUploadWith,
  createChatUploadWith,
  deleteChatWith,
  digest,
  readChatUploadWith,
  resolveChatUploadWith,
} from "../src/media";
import { type Member } from "../src/identity";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { type ChatUploadInput } from "../src/media-contract";
import { type ChatUploadStore, type UploadIdentity } from "../src/stores/chat-uploads/contract";
import { chatUploadStorePostgres } from "../src/stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "../src/stores/chat-uploads/sqlite";
import { type MediaReadStore } from "../src/stores/media-reads/contract";
import { mediaReadStorePostgres } from "../src/stores/media-reads/postgres";
import { mediaReadStoreSqlite } from "../src/stores/media-reads/sqlite";
import { Storage, storage } from "../src/storage";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;
type BlobStore = (typeof Storage)["Service"];
type Upload = typeof ChatUploadInput.Type;
type ChatStores = { readonly chats: ChatUploadStore; readonly reads: MediaReadStore };

type Fixture = {
  readonly org: string;
  readonly uploader: Member;
  readonly colleague: Member;
  readonly foreign: Member;
};

type Store = {
  readonly blobs: BlobStore;
  readonly keys: string[];
  seed(): Promise<Fixture>;
  run<A>(
    program: (stores: ChatStores) => Effect.Effect<A, unknown, Storage>,
    blobs?: BlobStore,
  ): Promise<A>;
  close(): Promise<void>;
};

const id = () => crypto.randomUUID();
const dayMilliseconds = 86_400_000;

const input = (uploadId: string, overrides: Partial<Upload> = {}): Upload => ({
  uploadId,
  fileName: "example.txt",
  contentType: "text/plain",
  base64: Buffer.from("Example chat file").toString("base64"),
  ...overrides,
});

const contents = (page: Effect.Success<ReturnType<typeof readChatUploadWith>>) =>
  "base64" in page ? Buffer.from(page.base64, "base64").toString() : page.text;

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const uploader = id();
    const colleague = id();
    const foreign = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `chat-${org}` },
      { id: otherOrg, provider: "dev", externalId: `chat-${otherOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: uploader,
        organisationId: org,
        subject: `${uploader}@example.com`,
        displayName: "Ada Human",
        role: "admin",
      },
      {
        id: colleague,
        organisationId: org,
        subject: `${colleague}@example.com`,
        displayName: "Grace Human",
        role: "member",
      },
      {
        id: foreign,
        organisationId: otherOrg,
        subject: `${foreign}@example.com`,
        displayName: "Sam Foreign",
        role: "admin",
      },
    ]);
    const rows = yield* db
      .select()
      .from(sqlite.users)
      .where(inArray(sqlite.users.id, [uploader, colleague, foreign]));
    const member = (memberId: string) => rows.find((row) => row.id === memberId)!;
    return {
      org,
      uploader: member(uploader),
      colleague: member(colleague),
      foreign: member(foreign),
    } satisfies Fixture;
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    const uploader = id();
    const colleague = id();
    const foreign = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `chat-${org}` },
      { id: otherOrg, provider: "dev", externalId: `chat-${otherOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: uploader,
        organisationId: org,
        subject: `${uploader}@example.com`,
        displayName: "Ada Human",
        role: "admin",
      },
      {
        id: colleague,
        organisationId: org,
        subject: `${colleague}@example.com`,
        displayName: "Grace Human",
        role: "member",
      },
      {
        id: foreign,
        organisationId: otherOrg,
        subject: `${foreign}@example.com`,
        displayName: "Sam Foreign",
        role: "admin",
      },
    ]);
    const rows = yield* db
      .select()
      .from(postgres.users)
      .where(inArray(postgres.users.id, [uploader, colleague, foreign]));
    const member = (memberId: string) => rows.find((row) => row.id === memberId)!;
    return {
      org,
      uploader: member(uploader),
      colleague: member(colleague),
      foreign: member(foreign),
    } satisfies Fixture;
  });
}

async function isolatedBlobs() {
  const directory = await mkdtemp(join(tmpdir(), "subspace-chat-blobs-"));
  const local = storage({ STORAGE_PATH: directory });
  const keys: string[] = [];
  const blobs: BlobStore = {
    ...local,
    async put(key, bytes, deadline) {
      keys.push(key);
      return local.put(key, bytes, deadline);
    },
  };
  return { blobs, keys, drop: () => rm(directory, { recursive: true, force: true }) };
}

async function sqliteStore(): Promise<Store> {
  const database = await isolatedSqliteDatabase();
  const { blobs, keys, drop: dropBlobs } = await isolatedBlobs();
  const withDatabase = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(database.path), use)));
  return {
    blobs,
    keys,
    seed: () => withDatabase(seedSqlite),
    run: (program, store = blobs) =>
      withDatabase((db) =>
        program({ chats: chatUploadStoreSqlite(db), reads: mediaReadStoreSqlite(db) }).pipe(
          Effect.provideService(Storage, store),
        ),
      ),
    close: async () => {
      await database.drop();
      await dropBlobs();
    },
  };
}

async function postgresStore(database: PostgresDatabase): Promise<Store> {
  const layer = databaseLayer(database.url, 4);
  const { blobs, keys, drop: dropBlobs } = await isolatedBlobs();
  return {
    blobs,
    keys,
    seed: () =>
      Effect.runPromise(Effect.flatMap(Database, seedPostgres).pipe(Effect.provide(layer))),
    run: (program, store = blobs) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          program({ chats: chatUploadStorePostgres(db), reads: mediaReadStorePostgres(db) }),
        ).pipe(Effect.provideService(Storage, store), Effect.provide(layer)),
      ),
    close: async () => {
      await database.drop();
      await dropBlobs();
    },
  };
}

function chatUploadStoreTests(open: () => Promise<Store>) {
  let store: Store;
  let fixture: Fixture;

  beforeAll(async () => {
    store = await open();
    fixture = await store.seed();
  });
  afterAll(async () => {
    await store.close();
  });

  const create = (member: Member, data: Upload, blobs?: BlobStore) =>
    store.run(({ chats, reads }) => createChatUploadWith(reads, chats, member, data), blobs);
  const read = (member: Member, reference: string, offset = 0) =>
    store.run(({ chats, reads }) => readChatUploadWith(reads, chats, member, reference, offset));
  const lookup = (member: Member, reference: string) =>
    store.run(({ chats, reads }) => chatUploadWith(reads, chats, member, reference));
  const remove = (member: Member, reference: string) =>
    store.run(({ chats, reads }) => deleteChatWith(reads, chats, member, reference));

  test("reads and deletes upload state by organisation and normalised row ID", async () => {
    await store.run(({ chats }) =>
      Effect.gen(function* () {
        const row = yield* chats.reserve({
          organisationId: fixture.org,
          uploadedById: fixture.uploader.id,
          clientId: id(),
          fileName: "state.txt",
          contentType: "text/plain",
          sizeBytes: 1,
          sha256: digest(Buffer.from("a")),
          sourceIssueId: null,
          chatSourceVerified: false,
          expiresAt: new Date(Date.now() + dayMilliseconds),
        });
        expect(row).toBeDefined();
        const identity = { organisationId: fixture.org, id: row!.id.toUpperCase() };
        const foreign = { ...identity, organisationId: fixture.foreign.organisationId };
        expect(yield* chats.stateOf(identity)).toBe("pending");
        expect(yield* chats.stateOf(foreign)).toBeUndefined();
        expect(yield* chats.stateOf({ ...identity, id: id() })).toBeUndefined();
        yield* chats.markDeleted(foreign);
        expect(yield* chats.stateOf(identity)).toBe("pending");
        yield* chats.markReady(identity);
        expect(yield* chats.stateOf(identity)).toBe("ready");
        yield* chats.markDeleted(identity);
        expect(yield* chats.stateOf(identity)).toBe("deleted");
        yield* chats.markDeleted(identity);
        expect(yield* chats.stateOf(identity)).toBe("deleted");
      }),
    );
  });

  test("writes a chat upload and reads it whole and in ranges", async () => {
    const long = `${"a".repeat(32_768)}tail`;
    const created = await create(
      fixture.uploader,
      input(id(), { base64: Buffer.from(long).toString("base64") }),
    );
    expect(created).toMatchObject({
      fileName: "example.txt",
      contentType: "text/plain",
      sizeBytes: Buffer.byteLength(long),
      sha256: digest(Buffer.from(long)),
      uploadedByUserId: fixture.uploader.id,
      url: `/api/v1/chat/uploads/${created.reference}/content`,
    });
    expect(created.reference).toMatch(/^UPL-[A-Za-z0-9_-]{22}$/u);

    const head = await read(fixture.uploader, created.reference);
    expect(head).toMatchObject({
      offset: 0,
      nextOffset: 32_768,
      sizeBytes: Buffer.byteLength(long),
    });
    expect(contents(head)).toBe(long.slice(0, 32_768));

    const tail = await read(fixture.uploader, created.reference, 32_768);
    expect(tail).toMatchObject({ offset: 32_768, nextOffset: null });
    expect(contents(tail)).toBe("tail");

    const small = await create(fixture.uploader, input(id()));
    expect(await read(fixture.uploader, small.reference)).toMatchObject({
      offset: 0,
      nextOffset: null,
      text: "Example chat file",
    });
    await expect(read(fixture.uploader, created.reference, 40_000)).rejects.toMatchObject({
      status: 400,
      detail: "The byte offset exceeds the file size.",
    });
  });

  test("repeats an identical upload and refuses a conflicting one", async () => {
    const uploadId = id();
    const first = await create(fixture.uploader, input(uploadId));
    expect(await create(fixture.uploader, input(uploadId))).toEqual(first);

    const conflict = { status: 409, detail: "An upload with that ID already exists." };
    await expect(
      create(fixture.uploader, input(uploadId, { fileName: "other.txt" })),
    ).rejects.toMatchObject(conflict);
    await expect(
      create(
        fixture.uploader,
        input(uploadId, { base64: Buffer.from("Other bytes").toString("base64") }),
      ),
    ).rejects.toMatchObject(conflict);
    await expect(create(fixture.colleague, input(uploadId))).rejects.toMatchObject(conflict);
  });

  test("treats an upper-case UUID as the same upload", async () => {
    const uploadId = id();
    const created = await create(fixture.uploader, input(uploadId.toUpperCase()));
    expect(created.id).toBe(uploadId);
    expect(await create(fixture.uploader, input(uploadId))).toEqual(created);
    expect(await lookup(fixture.uploader, uploadId.toUpperCase())).toEqual(created);
  });

  test("keeps each organisation's uploads apart", async () => {
    const uploadId = id();
    const home = await create(fixture.uploader, input(uploadId, { fileName: "home.txt" }));
    const foreign = await create(fixture.foreign, input(uploadId, { fileName: "foreign.txt" }));
    expect(foreign).toMatchObject({
      id: uploadId,
      fileName: "foreign.txt",
      uploadedByUserId: fixture.foreign.id,
    });
    expect(await lookup(fixture.uploader, home.reference)).toMatchObject({ fileName: "home.txt" });
    expect(await lookup(fixture.foreign, home.reference)).toMatchObject({
      fileName: "foreign.txt",
    });

    const homeOnly = await create(fixture.uploader, input(id()));
    await expect(lookup(fixture.foreign, homeOnly.reference)).rejects.toMatchObject({
      status: 404,
      detail: "Upload not found.",
    });
    await expect(remove(fixture.foreign, homeOnly.reference)).rejects.toMatchObject({
      status: 404,
    });
  });

  test("keeps a refused upload unavailable and allows retrying its UUID", async () => {
    const uploadId = id();
    const unavailable: BlobStore = {
      ...store.blobs,
      put: async () => "refused",
    };
    await expect(create(fixture.uploader, input(uploadId), unavailable)).rejects.toThrow(
      "Object storage operation failed",
    );
    await expect(lookup(fixture.uploader, uploadId)).rejects.toMatchObject({
      status: 404,
      detail: "Upload not found.",
    });
    expect(await create(fixture.uploader, input(uploadId))).toMatchObject({ id: uploadId });
  });

  test("discards a chat upload interrupted after reservation commits and releases its UUID", async () => {
    const uploadId = id();
    const { uploader, org } = fixture;
    const keysBefore = store.keys.length;
    await store.run(({ chats, reads }) =>
      Effect.gen(function* () {
        const reserved = yield* Deferred.make<UploadIdentity>();
        const release = yield* Deferred.make<void>();
        const writer = yield* Effect.forkChild(
          createChatUploadWith(
            reads,
            {
              ...chats,
              reserve: (reservation) =>
                chats
                  .reserve(reservation)
                  .pipe(
                    Effect.tap((row) =>
                      row
                        ? Deferred.succeed(reserved, row).pipe(
                            Effect.andThen(Deferred.await(release)),
                          )
                        : Effect.die("Expected a fresh reservation"),
                    ),
                  ),
            },
            uploader,
            input(uploadId),
          ),
        );
        const row = yield* Effect.raceFirst(
          Deferred.await(reserved),
          Fiber.join(writer).pipe(Effect.andThen(Effect.die("Upload finished before pausing"))),
        );
        const interrupt = yield* Effect.forkChild(Fiber.interrupt(writer), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(interrupt);
        expect(Exit.hasInterrupts(yield* Fiber.await(writer))).toBe(true);
        expect(yield* chats.stateOf(row)).toBe("deleted");
        expect(yield* chats.findByClientId(org, uploadId)).toBeUndefined();
      }),
    );
    expect(store.keys).toHaveLength(keysBefore);
    expect(await create(uploader, input(uploadId))).toMatchObject({ id: uploadId });
  });

  test("refuses to mark ready an upload that changed while its bytes were written", async () => {
    const uploadId = id();
    const changed = {
      ...store.blobs,
      put: async (key: string, bytes: Uint8Array, deadline?: Date) => {
        const outcome = await store.blobs.put(key, bytes, deadline);
        await store.run(({ chats }) =>
          Effect.gen(function* () {
            const row = yield* chats.findByClientId(fixture.org, uploadId);
            if (row) yield* chats.markDeleted(row);
          }),
        );
        return outcome;
      },
    };
    await expect(create(fixture.uploader, input(uploadId), changed)).rejects.toMatchObject({
      status: 409,
      detail: "The pending upload changed before it could be saved.",
    });
    await expect(lookup(fixture.uploader, uploadId)).rejects.toMatchObject({ status: 404 });
    // The row was deleted while its bytes were in flight, so the bytes written for it are released.
    const key = store.keys.at(-1)!;
    await expect(store.blobs.get(key)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("refuses stored bytes that no longer match their digest", async () => {
    const created = await create(fixture.uploader, input(id()));
    const key = store.keys.at(-1)!;
    await store.blobs.delete(key);
    await store.blobs.put(key, Buffer.from("Examplf chat file"));
    await expect(read(fixture.uploader, created.reference)).rejects.toMatchObject({
      status: 503,
      detail: "The file could not be verified.",
    });
  });

  test("rejects bytes that do not match the name, type or canonical base64", async () => {
    await expect(
      create(fixture.uploader, input(id(), { fileName: "example.png", contentType: "image/png" })),
    ).rejects.toMatchObject({
      status: 400,
      detail: "The upload must contain supported file bytes matching its name and media type.",
    });
    await expect(create(fixture.uploader, input(id(), { base64: "QUI" }))).rejects.toMatchObject({
      status: 400,
      detail: "Supply canonical base64 file bytes.",
    });
  });

  test("resolves references as available, missing or expired", async () => {
    const created = await create(fixture.uploader, input(id()));
    const resolve = () =>
      store.run(({ chats, reads }) =>
        Effect.forEach([created.reference, "missing"], (reference) =>
          resolveChatUploadWith(reads, chats, fixture.uploader, reference),
        ),
      );
    expect((await resolve()).map(({ status }) => status)).toEqual(["available", "missing"]);

    setSystemTime(new Date(Date.now() + 31 * dayMilliseconds));
    try {
      expect((await resolve()).map(({ status }) => status)).toEqual(["expired", "missing"]);
      await expect(lookup(fixture.uploader, created.reference)).rejects.toMatchObject({
        status: 410,
        detail: "This upload has expired.",
      });
      await expect(read(fixture.uploader, created.reference)).rejects.toMatchObject({
        status: 410,
        detail: "This upload has expired.",
      });
      await expect(create(fixture.uploader, input(created.id))).rejects.toMatchObject({
        status: 410,
        detail: "This upload has expired.",
      });
    } finally {
      setSystemTime();
    }
  });

  test("lets only the uploader delete a chat upload", async () => {
    const created = await create(fixture.uploader, input(id()));
    await expect(remove(fixture.colleague, created.reference)).rejects.toMatchObject({
      status: 403,
      detail: "Only the uploader may delete this upload.",
    });
    expect(await remove(fixture.uploader, created.reference)).toBe(true);
    await expect(lookup(fixture.uploader, created.reference)).rejects.toMatchObject({
      status: 404,
    });
    await expect(remove(fixture.uploader, created.reference)).rejects.toMatchObject({
      status: 404,
    });
  });
}

describe("chat upload store on a migrated SQLite file", () => {
  chatUploadStoreTests(sqliteStore);
});

describe.skipIf(!testDatabase)("chat upload store on a fresh PostgreSQL database", () => {
  chatUploadStoreTests(async () => postgresStore(await isolatedDatabase("chat_uploads_store")));
});
