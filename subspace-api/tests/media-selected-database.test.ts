import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Fiber } from "effect";
import type { HttpServerResponse } from "effect/http";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member } from "../src/identity";
import {
  addFile,
  addImage,
  chatBytes,
  chatUpload,
  createChatUpload,
  deleteChat,
  deleteMedia,
  digest,
  issueBytes,
  listFiles,
  listImages,
  listRemovedFiles,
  purgeUploads,
  readChatUpload,
  restoreFile,
} from "../src/media";
import { resolveReferences } from "../src/references";
import * as postgres from "../src/schema";
import { Storage, storage, uploadObjectKey } from "../src/storage";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Run = <A, E>(program: Effect.Effect<A, E, SelectedDatabase | Storage>) => Promise<A>;

type Harness = {
  readonly uploader: Member;
  readonly blobs: (typeof Storage)["Service"];
  readonly run: Run;
  source(name: string, bytes: Buffer): Promise<string>;
  insertExpiredUpload(uploadId: string, bytes: Buffer): Promise<void>;
  deleteReservation(uploadId: string): Promise<void>;
  purgeState(uploadId: string): Promise<{ state: string; purged: boolean }>;
  close(): Promise<void>;
};

const id = () => crypto.randomUUID();
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const notesText = Buffer.from("Field notes\nPlain text for the selected database.\n");
const deleted = { state: "deleted" } as const;

function plan() {
  const org = id();
  const uploader = id();
  const project = id();
  const state = id();
  const issue = id();
  return {
    organisation: { id: org, provider: "dev" as const, externalId: `media-${org}` },
    user: {
      id: uploader,
      organisationId: org,
      subject: `${uploader}@example.com`,
      displayName: "Ada Human",
      role: "admin" as const,
    },
    project: {
      id: project,
      organisationId: org,
      key: "MED",
      name: "Media",
      leadId: uploader,
      createdByUserId: uploader,
      defaultStateId: state,
    },
    state: {
      id: state,
      organisationId: org,
      projectId: project,
      name: "Backlog",
      type: "backlog" as const,
      position: 0,
    },
    issue: {
      id: issue,
      organisationId: org,
      projectId: project,
      createdById: uploader,
      stateId: state,
      number: 2,
      identifier: "MED-2",
      title: "Attachments",
      summary: "Files for the selected database",
      description: null,
    },
  };
}

type Plan = ReturnType<typeof plan>;

function seedSqlite(db: SqliteDatabase, data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisation);
    yield* db.insert(sqlite.users).values(data.user);
    yield* db.insert(sqlite.projects).values(data.project);
    yield* db
      .insert(sqlite.states)
      .values({ ...data.state, ...workflowStateNameValues(data.state) });
    yield* db.insert(sqlite.issues).values({ ...data.issue, ...issueTextValues(data.issue) });
    const [uploader] = yield* db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, data.user.id));
    return uploader!;
  });
}

function seedPostgres(db: (typeof Database)["Service"], data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(data.organisation);
    yield* db.insert(postgres.users).values(data.user);
    yield* db.insert(postgres.projects).values(data.project);
    yield* db.insert(postgres.states).values(data.state);
    yield* db.insert(postgres.issues).values(data.issue);
    const [uploader] = yield* db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, data.user.id));
    return uploader!;
  });
}

const expiredUpload = (uploader: Member, uploadId: string, bytes: Buffer) => ({
  id: uploadId,
  organisationId: uploader.organisationId,
  uploadedById: uploader.id,
  kind: "chat" as const,
  clientId: uploadId,
  state: "ready" as const,
  fileName: "expired.txt",
  contentType: "text/plain",
  sizeBytes: bytes.length,
  sha256: digest(bytes),
  expiresAt: new Date(Date.now() - 3_600_000),
});

async function isolatedBlobs() {
  const root = await mkdtemp(join(tmpdir(), "subspace-media-selected-"));
  const blobs = storage({ STORAGE_PATH: join(root, "blobs") });
  const source = async (name: string, bytes: Buffer) => {
    const path = join(root, name);
    await writeFile(path, bytes);
    return path;
  };
  return { blobs, source, drop: () => rm(root, { recursive: true, force: true }) };
}

async function sqliteHarness(): Promise<Harness> {
  const database = await isolatedSqliteDatabase();
  const { blobs, source, drop } = await isolatedBlobs();
  const withDb = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(database.path), use)));
  const uploader = await withDb((db) => seedSqlite(db, plan()));
  return {
    uploader,
    blobs,
    source,
    run: (program) =>
      withDb((db) =>
        program.pipe(
          Effect.provideService(SelectedDatabase, {
            backend: "sqlite",
            ...sqliteIssueActivity(db, () => Effect.void),
          }),
          Effect.provideService(Storage, blobs),
        ),
      ),
    insertExpiredUpload: async (uploadId, bytes) => {
      await withDb((db) =>
        db.insert(sqlite.uploads).values(expiredUpload(uploader, uploadId, bytes)),
      );
      await blobs.put(
        uploadObjectKey({ organisationId: uploader.organisationId, id: uploadId }),
        bytes,
      );
    },
    deleteReservation: (uploadId) =>
      withDb((db) =>
        db.update(sqlite.uploads).set(deleted).where(eq(sqlite.uploads.id, uploadId)),
      ).then(() => {}),
    purgeState: (uploadId) =>
      withDb((db) =>
        db
          .select({ state: sqlite.uploads.state, purgedAt: sqlite.uploads.purgedAt })
          .from(sqlite.uploads)
          .where(eq(sqlite.uploads.id, uploadId)),
      ).then(([row]) => ({ state: row!.state, purged: row!.purgedAt !== null })),
    close: async () => {
      await database.drop();
      await drop();
    },
  };
}

async function postgresHarness(
  database: Awaited<ReturnType<typeof isolatedDatabase>>,
): Promise<Harness> {
  const layer = databaseLayer(database.url, 4);
  const { blobs, source, drop } = await isolatedBlobs();
  const uploader = await Effect.runPromise(
    Effect.flatMap(Database, (db) => seedPostgres(db, plan())).pipe(Effect.provide(layer)),
  );
  return {
    uploader,
    blobs,
    source,
    run: (program) =>
      Effect.runPromise(program.pipe(Effect.provide(layer), Effect.provideService(Storage, blobs))),
    insertExpiredUpload: async (uploadId, bytes) => {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.insert(postgres.uploads).values(expiredUpload(uploader, uploadId, bytes)),
        ).pipe(Effect.provide(layer)),
      );
      await blobs.put(
        uploadObjectKey({ organisationId: uploader.organisationId, id: uploadId }),
        bytes,
      );
    },
    deleteReservation: (uploadId) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.update(postgres.uploads).set(deleted).where(eq(postgres.uploads.id, uploadId)),
        ).pipe(Effect.asVoid, Effect.provide(layer)),
      ),
    purgeState: (uploadId) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db
            .select({ state: postgres.uploads.state, purgedAt: postgres.uploads.purgedAt })
            .from(postgres.uploads)
            .where(eq(postgres.uploads.id, uploadId)),
        ).pipe(Effect.provide(layer)),
      ).then(([row]) => ({ state: row!.state, purged: row!.purgedAt !== null })),
    close: async () => {
      await database.drop();
      await drop();
    },
  };
}

function bodyBytes(response: HttpServerResponse.HttpServerResponse) {
  if (response.body._tag !== "Uint8Array") throw new Error("The response does not carry bytes.");
  return Buffer.from(response.body.body);
}

function selectedDatabaseTests(open: () => Promise<Harness>) {
  let harness: Harness;

  beforeAll(async () => {
    harness = await open();
  });
  afterAll(async () => {
    await harness.close();
  });

  test("creates, reads, shares and deletes chat uploads", async () => {
    const { uploader, run } = harness;
    const uploadId = id();
    const text = Buffer.from("Shared notes.\n");
    const created = await run(
      createChatUpload(uploader, {
        uploadId,
        fileName: "notes.txt",
        contentType: "text/plain",
        base64: text.toString("base64"),
      }),
    );
    expect(created).toMatchObject({
      id: uploadId,
      sizeBytes: text.length,
      sha256: digest(text),
      uploadedByUserId: uploader.id,
    });
    expect(await run(chatUpload(uploader, created.reference))).toEqual(created);
    expect(await run(readChatUpload(uploader, created.reference, 0))).toMatchObject({
      text: text.toString(),
      nextOffset: null,
    });
    expect(bodyBytes(await run(chatBytes(uploader, created.reference)))).toEqual(text);
    expect(await run(resolveReferences(uploader, [created.reference]))).toEqual({
      items: [
        {
          reference: created.reference,
          kind: "chatUpload",
          status: "available",
          upload: created,
        },
      ],
    });
    expect(await run(deleteChat(uploader, created.reference))).toBe(true);
    await expect(run(chatUpload(uploader, created.reference))).rejects.toMatchObject({
      status: 404,
      detail: "Upload not found.",
    });
  });

  test("adds, lists, reads, removes and restores issue images and files", async () => {
    const { uploader, run } = harness;
    const picture = await harness.source("diagram.png", png);
    const image = await run(
      addImage(uploader, "MED-2", { path: picture, name: "diagram.png", contentType: "image/png" }),
    );
    expect(image).toMatchObject({ fileName: "diagram.png", sizeBytes: png.length });
    expect((await run(listImages(uploader, "MED-2", {}))).items.map(({ id }) => id)).toEqual([
      image.id,
    ]);
    expect(bodyBytes(await run(issueBytes(uploader, image.id, "image")))).toEqual(png);

    const notes = await harness.source("notes.txt", notesText);
    const file = await run(
      addFile(uploader, "MED-2", { path: notes, name: "notes.txt", contentType: "text/plain" }),
    );
    expect(await run(listFiles(uploader, "MED-2", {}))).toMatchObject({
      items: [{ mediaId: file.mediaId, removal: "available" }],
    });
    expect(bodyBytes(await run(issueBytes(uploader, file.mediaId, "file")))).toEqual(notesText);

    expect(await run(deleteMedia(uploader, file.mediaId, "file", true))).toBe(true);
    expect(
      (await run(listRemovedFiles(uploader, "MED-2", {}))).items.map(({ mediaId }) => mediaId),
    ).toEqual([file.mediaId]);
    expect(await run(restoreFile(uploader, "MED-2", file.mediaId))).toBe(true);
    expect(
      (await run(listFiles(uploader, "MED-2", {}))).items.map(({ mediaId }) => mediaId),
    ).toEqual([file.mediaId]);
  });

  test("purges expired chat uploads and their bytes", async () => {
    const { uploader, run } = harness;
    const uploadId = id();
    const bytes = Buffer.from("Expired upload.\n");
    await harness.insertExpiredUpload(uploadId, bytes);

    await run(purgeUploads);

    expect(await harness.purgeState(uploadId)).toEqual({ state: "deleted", purged: true });
    const key = uploadObjectKey({ organisationId: uploader.organisationId, id: uploadId });
    expect(
      await harness.blobs.get(key).then(
        () => "present",
        () => "missing",
      ),
    ).toBe("missing");
  });

  test.each(["issue image", "chat upload"] as const)(
    "retries a failed late delete for a %s",
    async (kind) => {
      const { uploader, blobs, run } = harness;
      const path = await harness.source("late.png", png);
      const upload: Effect.Effect<unknown, unknown, SelectedDatabase | Storage> =
        kind === "issue image"
          ? addImage(uploader, "MED-2", { path, name: "late.png", contentType: "image/png" })
          : createChatUpload(uploader, {
              uploadId: id(),
              fileName: "late.png",
              contentType: "image/png",
              base64: png.toString("base64"),
            });
      let writtenKey: string | undefined;
      let purgedBeforeWrite: Awaited<ReturnType<Harness["purgeState"]>> | undefined;
      let lateDeleteAttempted = false;
      const duringWrite = {
        ...blobs,
        put: async (key: string, bytes: Uint8Array, deadline?: Date) => {
          writtenKey = key;
          const uploadId = key.slice(-36);
          await harness.deleteReservation(uploadId);
          await run(purgeUploads);
          purgedBeforeWrite = await harness.purgeState(uploadId);
          return blobs.put(key, bytes, deadline);
        },
        delete: async () => {
          lateDeleteAttempted = true;
          throw new Error("Late delete failed");
        },
      };
      await expect(
        run(upload.pipe(Effect.provideService(Storage, duringWrite))),
      ).rejects.toMatchObject({
        status: 409,
        detail: "The pending upload changed before it could be saved.",
      });
      expect(purgedBeforeWrite).toEqual({ state: "deleted", purged: false });
      expect(lateDeleteAttempted).toBe(true);
      const key = writtenKey!;
      expect(await harness.purgeState(key.slice(-36))).toEqual({ state: "deleted", purged: false });
      expect(await blobs.get(key)).toEqual(png);
      await run(purgeUploads);
      expect(await harness.purgeState(key.slice(-36))).toEqual({ state: "deleted", purged: true });
      await expect(blobs.get(key)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test.each(["issue image", "chat upload"] as const)(
    "interrupts a %s before publication after its outstanding write settles",
    async (kind) => {
      const { uploader, blobs, run } = harness;
      const writing = Promise.withResolvers<string>();
      const release = Promise.withResolvers<void>();
      const duringWrite: typeof blobs = {
        ...blobs,
        put: async (key, bytes, deadline) => {
          writing.resolve(key);
          await release.promise;
          return blobs.put(key, bytes, deadline);
        },
      };
      const path = await harness.source("interrupted.png", png);
      const upload: Effect.Effect<unknown, unknown, SelectedDatabase | Storage> =
        kind === "issue image"
          ? addImage(uploader, "MED-2", { path, name: "interrupted.png", contentType: "image/png" })
          : createChatUpload(uploader, {
              uploadId: id(),
              fileName: "interrupted.png",
              contentType: "image/png",
              base64: png.toString("base64"),
            });
      const { key, exit } = await run(
        Effect.gen(function* () {
          const writer = yield* Effect.forkChild(
            Effect.provideService(upload, Storage, duringWrite),
          );
          const key = yield* Effect.raceFirst(
            Effect.promise(() => writing.promise),
            Fiber.join(writer).pipe(Effect.andThen(Effect.die("Upload finished before pausing"))),
          );
          const interrupt = yield* Effect.forkChild(Fiber.interrupt(writer), {
            startImmediately: true,
          });
          release.resolve();
          yield* Fiber.join(interrupt);
          return { key, exit: yield* Fiber.await(writer) };
        }),
      );
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(await harness.purgeState(key.slice(-36))).toEqual({ state: "deleted", purged: true });
      await expect(blobs.get(key)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}

describe("media through the selected SQLite database", () => {
  selectedDatabaseTests(sqliteHarness);
});

describe.skipIf(!testDatabase)("media through the selected PostgreSQL database", () => {
  selectedDatabaseTests(async () => postgresHarness(await isolatedDatabase("media_selected")));
});
