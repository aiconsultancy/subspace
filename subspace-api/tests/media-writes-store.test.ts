import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import { sqliteComparisonKey } from "../src/db/sqlite-lowercase";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member } from "../src/identity";
import {
  addFileWith,
  addImageWith,
  digest,
  issueBytesWith,
  listFilesWith,
  listRemovedFilesWith,
} from "../src/media";
import * as postgres from "../src/schema";
import { Storage, storage } from "../src/storage";
import { type MediaReadStore } from "../src/stores/media-reads/contract";
import { mediaReadStorePostgres } from "../src/stores/media-reads/postgres";
import { mediaReadStoreSqlite } from "../src/stores/media-reads/sqlite";
import { type MediaWriteStore } from "../src/stores/media-writes/contract";
import { mediaWriteStorePostgres } from "../src/stores/media-writes/postgres";
import { mediaWriteStoreSqlite } from "../src/stores/media-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type BlobStore = (typeof Storage)["Service"];
type Stores = { readonly writes: MediaWriteStore; readonly reads: MediaReadStore };
type Members = { readonly uploader: Member; readonly foreign: Member };
type UploadView = {
  readonly id: string;
  readonly kind: string;
  readonly state: string;
  readonly fileName: string;
};
type Store = {
  readonly path?: string;
  readonly blobs: BlobStore;
  readonly blobDirectory: string;
  readonly sources: string;
  seed(data: Plan): Promise<Members>;
  run<A>(
    program: (stores: Stores) => Effect.Effect<A, unknown, Storage>,
    blobStore?: BlobStore,
  ): Promise<A>;
  rows(issueId: string): Promise<UploadView[]>;
  close(): Promise<void>;
};

type UploadPlan = {
  readonly id: string;
  readonly organisationId: string;
  readonly uploadedById: string;
  readonly issueId: string;
  readonly kind: "image" | "file";
  readonly state: "ready" | "pending" | "removed" | "deleted";
  readonly fileName: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly createdAt: Date;
};

const id = () => crypto.randomUUID();
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 1, 9, 0, seconds));
const blobKey = (organisationId: string, uploadId: string) => `${organisationId}-${uploadId}`;

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const notesText = Buffer.from(`Field notes\n${"Plain text line for uploads.\n".repeat(20)}`);
const markdownText = Buffer.from("# Linked\n\nReferenced from the issue description.\n");
const freeText = Buffer.from("Unlinked file.\n");
const oldText = Buffer.from("Removed file.\n");
const draft = Buffer.from("Draft text that is not ready.\n");
const gone = Buffer.from("Deleted file.\n");
const archivedText = Buffer.from("Archived file.\n");
const archivedOld = Buffer.from("Archived removed file.\n");
const outsideText = Buffer.from("Other organisation file.\n");
const failedText = Buffer.from("Upload whose blob write fails.\n");

function plan() {
  const org = id();
  const other = id();
  const uploader = id();
  const outsider = id();
  const home = id();
  const retired = id();
  const foreign = id();
  const homeState = id();
  const retiredState = id();
  const foreignState = id();
  const issue = id();
  const plain = id();
  const archived = id();
  const retiredIssue = id();
  const foreignIssue = id();
  const linked = id();
  const free = id();
  const image = id();
  const removedFile = id();
  const pendingFile = id();
  const deletedFile = id();
  const archivedFile = id();
  const archivedRemoved = id();
  const foreignFile = id();
  const upload = (row: UploadPlan) => row;
  return {
    org,
    other,
    uploader,
    outsider,
    issue,
    plain,
    archived,
    retiredIssue,
    foreignIssue,
    linked,
    free,
    image,
    removedFile,
    pendingFile,
    deletedFile,
    archivedFile,
    archivedRemoved,
    foreignFile,
    organisations: [
      { id: org, provider: "dev" as const, externalId: `media-${org}` },
      { id: other, provider: "dev" as const, externalId: `media-${other}` },
    ],
    users: [
      {
        id: uploader,
        organisationId: org,
        subject: `${uploader}@example.com`,
        displayName: "Ada Human",
        role: "admin" as const,
      },
      {
        id: outsider,
        organisationId: other,
        subject: `${outsider}@example.com`,
        displayName: "Sam Foreign",
        role: "admin" as const,
      },
    ],
    projects: [
      {
        id: home,
        organisationId: org,
        key: "MED",
        name: "Media",
        leadId: uploader,
        createdByUserId: uploader,
        defaultStateId: homeState,
      },
      {
        id: retired,
        organisationId: org,
        key: "OLD",
        name: "Retired",
        leadId: uploader,
        createdByUserId: uploader,
        defaultStateId: retiredState,
        archivedAt: at(8),
        archivedByUserId: uploader,
      },
      {
        id: foreign,
        organisationId: other,
        key: "OTH",
        name: "Other",
        leadId: outsider,
        createdByUserId: outsider,
        defaultStateId: foreignState,
      },
    ],
    states: [
      {
        id: homeState,
        organisationId: org,
        projectId: home,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
      },
      {
        id: retiredState,
        organisationId: org,
        projectId: retired,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
      },
      {
        id: foreignState,
        organisationId: other,
        projectId: foreign,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
      },
    ],
    issues: [
      {
        id: issue,
        organisationId: org,
        projectId: home,
        createdById: uploader,
        stateId: homeState,
        number: 1,
        identifier: "MED-1",
        title: "Spec",
        summary: "Links a file",
        description: `Spec: [linked](nett-media:${linked})`,
      },
      {
        id: plain,
        organisationId: org,
        projectId: home,
        createdById: uploader,
        stateId: homeState,
        number: 2,
        identifier: "MED-2",
        title: "Attachments",
        summary: "Files without links",
        description: null,
      },
      {
        id: archived,
        organisationId: org,
        projectId: home,
        createdById: uploader,
        stateId: homeState,
        number: 3,
        identifier: "MED-3",
        title: "Archived",
        summary: "Archived issue",
        description: null,
        archivedAt: at(7),
        archivedById: uploader,
      },
      {
        id: retiredIssue,
        organisationId: org,
        projectId: retired,
        createdById: uploader,
        stateId: retiredState,
        number: 1,
        identifier: "OLD-1",
        title: "Retired",
        summary: "In an archived project",
        description: null,
      },
      {
        id: foreignIssue,
        organisationId: other,
        projectId: foreign,
        createdById: outsider,
        stateId: foreignState,
        number: 1,
        identifier: "OTH-1",
        title: "Foreign",
        summary: "Other organisation",
        description: null,
      },
    ],
    aliases: [{ organisationId: org, identifier: "MED-9", issueId: plain }],
    uploads: [
      upload({
        id: linked,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "ready",
        fileName: "linked.md",
        contentType: "text/markdown",
        bytes: markdownText,
        createdAt: at(1),
      }),
      upload({
        id: free,
        organisationId: org,
        uploadedById: uploader,
        issueId: plain,
        kind: "file",
        state: "ready",
        fileName: "free.txt",
        contentType: "text/plain",
        bytes: freeText,
        createdAt: at(2),
      }),
      upload({
        id: image,
        organisationId: org,
        uploadedById: uploader,
        issueId: plain,
        kind: "image",
        state: "ready",
        fileName: "photo.png",
        contentType: "image/png",
        bytes: png,
        createdAt: at(3),
      }),
      upload({
        id: removedFile,
        organisationId: org,
        uploadedById: uploader,
        issueId: plain,
        kind: "file",
        state: "removed",
        fileName: "old.txt",
        contentType: "text/plain",
        bytes: oldText,
        createdAt: at(4),
      }),
      upload({
        id: pendingFile,
        organisationId: org,
        uploadedById: uploader,
        issueId: plain,
        kind: "file",
        state: "pending",
        fileName: "draft.txt",
        contentType: "text/plain",
        bytes: draft,
        createdAt: at(5),
      }),
      upload({
        id: deletedFile,
        organisationId: org,
        uploadedById: uploader,
        issueId: plain,
        kind: "file",
        state: "deleted",
        fileName: "gone.txt",
        contentType: "text/plain",
        bytes: gone,
        createdAt: at(6),
      }),
      upload({
        id: archivedFile,
        organisationId: org,
        uploadedById: uploader,
        issueId: archived,
        kind: "file",
        state: "ready",
        fileName: "archived.txt",
        contentType: "text/plain",
        bytes: archivedText,
        createdAt: at(1),
      }),
      upload({
        id: archivedRemoved,
        organisationId: org,
        uploadedById: uploader,
        issueId: archived,
        kind: "file",
        state: "removed",
        fileName: "archived-old.txt",
        contentType: "text/plain",
        bytes: archivedOld,
        createdAt: at(2),
      }),
      upload({
        id: foreignFile,
        organisationId: other,
        uploadedById: outsider,
        issueId: foreignIssue,
        kind: "file",
        state: "ready",
        fileName: "outside.txt",
        contentType: "text/plain",
        bytes: outsideText,
        createdAt: at(1),
      }),
    ],
  };
}

type Plan = ReturnType<typeof plan>;

const uploadRow = ({
  id,
  organisationId,
  uploadedById,
  issueId,
  kind,
  state,
  fileName,
  contentType,
  bytes,
  createdAt,
}: UploadPlan) => ({
  id,
  organisationId,
  uploadedById,
  issueId,
  kind,
  state,
  fileName,
  contentType,
  createdAt,
  sizeBytes: bytes.length,
  sha256: digest(bytes),
});

async function writeBlobs(blobs: BlobStore, data: Plan) {
  for (const row of data.uploads) {
    await blobs.put(blobKey(row.organisationId, row.id), row.bytes);
  }
}

function memberRows<T extends Member>(rows: readonly T[], data: Plan) {
  const member = (memberId: string) => rows.find((row) => row.id === memberId)!;
  return {
    uploader: member(data.uploader),
    foreign: member(data.outsider),
  } satisfies Members;
}

function seedSqlite(db: SqliteDatabase, data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(data.states.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
    yield* db
      .insert(sqlite.issues)
      .values(data.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* db.insert(sqlite.issueAliases).values(data.aliases);
    yield* db.insert(sqlite.uploads).values(data.uploads.map(uploadRow));
    const rows = yield* db
      .select()
      .from(sqlite.users)
      .where(inArray(sqlite.users.id, [data.uploader, data.outsider]));
    return memberRows(rows, data);
  });
}

function seedPostgres(db: (typeof Database)["Service"], data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.issues).values(data.issues);
    yield* db.insert(postgres.issueAliases).values(data.aliases);
    yield* db.insert(postgres.uploads).values(data.uploads.map(uploadRow));
    const rows = yield* db
      .select()
      .from(postgres.users)
      .where(inArray(postgres.users.id, [data.uploader, data.outsider]));
    return memberRows(rows, data);
  });
}

async function isolatedBlobs() {
  const root = await mkdtemp(join(tmpdir(), "subspace-media-writes-"));
  const blobDirectory = join(root, "blobs");
  const sources = join(root, "sources");
  await mkdir(sources);
  return {
    root,
    blobDirectory,
    sources,
    blobs: storage({ STORAGE_PATH: blobDirectory }),
  };
}

const withPut = (base: BlobStore, put: BlobStore["put"]): BlobStore => ({ ...base, put });

async function sqliteStore(): Promise<Store & { path: string }> {
  const database = await isolatedSqliteDatabase();
  const { root, blobDirectory, sources, blobs } = await isolatedBlobs();
  const withDatabase = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(database.path), use)));
  return {
    path: database.path,
    blobs,
    blobDirectory,
    sources,
    seed: async (data) => {
      await writeBlobs(blobs, data);
      return withDatabase((db) => seedSqlite(db, data));
    },
    run: (program, blobStore = blobs) =>
      withDatabase((db) =>
        program({ writes: mediaWriteStoreSqlite(db), reads: mediaReadStoreSqlite(db) }).pipe(
          Effect.provideService(Storage, blobStore),
        ),
      ),
    rows: async (issueId) => {
      const connection = new SqliteFile(database.path);
      try {
        return connection
          .query<UploadView, [string]>(
            "select id, kind, state, file_name as fileName from uploads where issue_id = ? order by created_at, id",
          )
          .all(issueId);
      } finally {
        connection.close();
      }
    },
    close: async () => {
      await database.drop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function postgresStore(
  database: Awaited<ReturnType<typeof isolatedDatabase>>,
): Promise<Store> {
  const layer = databaseLayer(database.url, 4);
  const { root, blobDirectory, sources, blobs } = await isolatedBlobs();
  return {
    blobs,
    blobDirectory,
    sources,
    seed: async (data) => {
      await writeBlobs(blobs, data);
      return Effect.runPromise(
        Effect.flatMap(Database, (db) => seedPostgres(db, data)).pipe(Effect.provide(layer)),
      );
    },
    run: (program, blobStore = blobs) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          program({ writes: mediaWriteStorePostgres(db), reads: mediaReadStorePostgres(db) }),
        ).pipe(Effect.provideService(Storage, blobStore), Effect.provide(layer)),
      ),
    rows: async (issueId) => {
      const result = await database.client.query<UploadView>(
        'select id, kind, state, file_name as "fileName" from uploads where issue_id = $1 order by created_at, id',
        [issueId],
      );
      return result.rows;
    },
    close: async () => {
      await database.drop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function bodyBytes(response: HttpServerResponse.HttpServerResponse) {
  if (response.body._tag !== "Uint8Array") throw new Error("The response does not carry bytes.");
  return Buffer.from(response.body.body);
}

// Holds a write lock for a moment, then commits a link to the given file.
const linkHolder = `
  import { Database } from "bun:sqlite";
  const db = new Database(process.env.HOLDER_PATH);
  db.run("BEGIN IMMEDIATE");
  db.run("UPDATE issues SET description = ?, description_key = ? WHERE id = ?", [
    process.env.LINK_TEXT,
    process.env.LINK_KEY,
    process.env.LINK_ID,
  ]);
  console.log("locked");
  setTimeout(() => {
    db.run("COMMIT");
    db.close();
  }, 300);
`;

async function readUntil(stream: ReadableStream<Uint8Array>, text: string) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes(text)) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`The process ended before printing "${text}".`);
    seen += decoder.decode(chunk.value);
  }
  reader.releaseLock();
}

function mediaWriteTests(open: () => Promise<Store>, sqliteEngine: boolean) {
  let store: Store;
  let data: Plan;
  let members: Members;

  beforeAll(async () => {
    data = plan();
    store = await open();
    members = await store.seed(data);
  });
  afterAll(async () => {
    await store.close();
  });

  const run = <A>(program: (stores: Stores) => Effect.Effect<A, unknown, Storage>) =>
    store.run(program);
  const source = async (name: string, bytes: Buffer) => {
    const path = join(store.sources, name);
    await writeFile(path, bytes);
    return path;
  };
  const stored = (uploadId: string, organisationId: string = data.org) =>
    readFile(join(store.blobDirectory, blobKey(organisationId, uploadId)));
  const rowOf = async (issueId: string, uploadId: string) =>
    (await store.rows(issueId)).find(({ id: found }) => found === uploadId);

  test("adds an image and a file, storing each as a local file that reads back", async () => {
    const { uploader } = members;
    const picture = await source("diagram.png", png);
    const image = await run(({ writes }) =>
      addImageWith(writes, uploader, "MED-2", {
        path: picture,
        name: "diagram.png",
        contentType: "image/png",
      }),
    );
    expect(image).toEqual({
      id: expect.any(String),
      issueId: data.plain,
      fileName: "diagram.png",
      contentType: "image/png",
      sizeBytes: png.length,
      sha256: digest(png),
      url: `/api/v1/issues/media/${image.id}`,
      markdownReference: `subspace-media:${image.id}`,
      uploadedBy: expect.objectContaining({ userId: uploader.id }),
      createdAt: expect.any(String),
      relayedCrew: null,
    });
    expect(await stored(image.id, uploader.organisationId)).toEqual(png);
    expect(await rowOf(data.plain, image.id)).toEqual({
      id: image.id,
      kind: "image",
      state: "ready",
      fileName: "diagram.png",
    });
    expect(
      bodyBytes(await run(({ reads }) => issueBytesWith(reads, uploader, image.id, "image"))),
    ).toEqual(png);

    const notes = await source("notes.txt", notesText);
    const file = await run(({ writes }) =>
      addFileWith(writes, uploader, "med-9", {
        path: notes,
        name: "notes.txt",
        contentType: "text/plain",
      }),
    );
    expect(file).toEqual({
      fileName: "notes.txt",
      contentType: "text/plain",
      sizeBytes: notesText.length,
      sha256: digest(notesText),
      url: `/api/v1/issues/attachments/${file.mediaId}`,
      mediaId: file.mediaId,
      markdownReference: `subspace-media:${file.mediaId}`,
      version: 1,
      kind: "file",
      expiresAt: null,
      publicFileId: file.mediaId,
    });
    expect(await stored(file.mediaId)).toEqual(notesText);
    const listed = await run(({ reads }) => listFilesWith(reads, uploader, "MED-2", {}));
    expect(listed.items.map(({ mediaId, removal }) => [mediaId, removal])).toContainEqual([
      file.mediaId,
      "available",
    ]);
  });

  test("refuses unsupported or mismatched files before writing a row", async () => {
    const { uploader } = members;
    const before = await store.rows(data.plain);
    const picture = await source("refused.png", png);
    await expect(
      run(({ writes }) =>
        addFileWith(writes, uploader, "MED-2", {
          path: picture,
          name: "refused.exe",
          contentType: "application/x-msdownload",
        }),
      ),
    ).rejects.toMatchObject({
      status: 400,
      detail: "This file type or size is not supported.",
    });
    await expect(
      run(({ writes }) =>
        addImageWith(writes, uploader, "MED-2", {
          path: picture,
          name: "notes.txt",
          contentType: "image/png",
        }),
      ),
    ).rejects.toMatchObject({
      status: 400,
      detail: "The file does not match its name and media type.",
    });
    expect(await store.rows(data.plain)).toEqual(before);
  });

  test("deleting a project file during an import prevents publication", async () => {
    const { uploader } = members;
    const file = {
      name: "project-copy.txt",
      contentType: "text/plain",
      sizeBytes: notesText.length,
      sha256: digest(notesText),
    };
    const source = await run(({ writes }) => writes.reserveProject(uploader, "MED", file, false));
    if (source.kind !== "reserved") throw new Error("Expected a new reservation.");
    const { id } = source.row;
    const reserve = () =>
      run(({ writes }) => writes.reserve(uploader, "MED-2", "file", file, true, id));
    await expect(reserve()).rejects.toMatchObject({ status: 404 });
    await run(({ writes }) => writes.publishProject(uploader, source.row));
    const copy = await reserve();
    if (copy.kind !== "reserved") throw new Error("Expected a new reservation.");
    await run(({ writes }) => writes.removeProject(uploader, id));
    await expect(run(({ writes }) => writes.publish(uploader, copy.row, id))).rejects.toMatchObject(
      { status: 404 },
    );
    await run(({ writes }) => writes.cleanup.discard(copy.row, null));
    expect(await rowOf(data.plain, copy.row.id)).toMatchObject({ state: "deleted" });
  });

  test("an original copy can retry a discarded reservation and reuse a completed attachment", async () => {
    const { uploader } = members;
    const file = {
      name: "original.txt",
      contentType: "text/plain",
      sizeBytes: notesText.length,
      sha256: digest(notesText),
    };
    const reserve = () =>
      run(({ writes }) => writes.reserve(uploader, "MED-2", "file", file, true));
    const firstReservation = await reserve();
    if (firstReservation.kind !== "reserved") throw new Error("Expected a new reservation.");
    const first = firstReservation.row;
    await expect(reserve()).rejects.toMatchObject({
      status: 409,
      detail: "This attachment is already being saved.",
    });
    await run(({ writes }) =>
      writes.cleanup.discard({ ...first, organisationId: data.other }, null),
    );
    expect(await rowOf(data.plain, first.id)).toMatchObject({ state: "pending" });
    await run(({ writes }) =>
      writes.cleanup.discard({ ...first, id: first.id.toUpperCase() }, null),
    );
    expect(await rowOf(data.plain, first.id)).toMatchObject({ state: "deleted" });
    await run(({ writes }) =>
      writes.cleanup.discard({ organisationId: data.org, id: data.removedFile }, null),
    );
    expect(await rowOf(data.plain, data.removedFile)).toMatchObject({ state: "removed" });

    const retryReservation = await reserve();
    if (retryReservation.kind !== "reserved") throw new Error("Expected a new reservation.");
    const retry = retryReservation.row;
    expect(retry.id).not.toBe(first.id);
    expect(await run(({ writes }) => writes.publish(uploader, retry))).toMatchObject({
      state: "ready",
    });
    await run(({ writes }) => writes.cleanup.discard(retry, null));
    expect(await reserve()).toMatchObject({
      kind: "replay",
      published: { id: retry.id, state: "ready" },
    });
  });

  test("refuses unknown, foreign, archived and retired targets without writing", async () => {
    const { uploader, foreign } = members;
    const notes = await source("target.txt", notesText);
    const file = { path: notes, name: "target.txt", contentType: "text/plain" };
    const before = [
      await store.rows(data.archived),
      await store.rows(data.retiredIssue),
      await store.rows(data.plain),
    ];

    await expect(
      run(({ writes }) => addFileWith(writes, foreign, "MED-2", file)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      run(({ writes }) => addFileWith(writes, uploader, "OTH-1", file)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      run(({ writes }) => addFileWith(writes, uploader, "MED-404", file)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      run(({ writes }) => addFileWith(writes, uploader, "MED-3", file)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue and project before uploading files.",
    });
    await expect(
      run(({ writes }) => addFileWith(writes, uploader, "OLD-1", file)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue and project before uploading files.",
    });
    expect([
      await store.rows(data.archived),
      await store.rows(data.retiredIssue),
      await store.rows(data.plain),
    ]).toEqual(before);
  });

  test("discards a refused upload and keeps it unreadable", async () => {
    const { uploader } = members;
    const note = await source("failed.txt", failedText);
    let seen: UploadView | undefined;
    const blobs = withPut(store.blobs, async () => {
      seen = (await store.rows(data.plain)).find(({ fileName }) => fileName === "failed.txt");
      return "refused";
    });
    await expect(
      store.run(
        ({ writes }) =>
          addFileWith(writes, uploader, "MED-2", {
            path: note,
            name: "failed.txt",
            contentType: "text/plain",
          }),
        blobs,
      ),
    ).rejects.toThrow("Object storage operation failed");
    // The reservation was committed before the bytes were written.
    expect(seen).toEqual({
      id: expect.any(String),
      kind: "file",
      state: "pending",
      fileName: "failed.txt",
    });
    const reserved = (await store.rows(data.plain)).find(
      ({ fileName }) => fileName === "failed.txt",
    )!;
    expect(reserved.state).toBe("deleted");
    await expect(
      run(({ reads }) => issueBytesWith(reads, uploader, reserved.id, "file")),
    ).rejects.toMatchObject({ status: 404, detail: "Issue file not found." });
    const listed = await run(({ reads }) => listFilesWith(reads, uploader, "MED-2", {}));
    expect(listed.items.map(({ mediaId }) => mediaId)).not.toContain(reserved.id);
    await expect(stored(reserved.id)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("removes an unlinked file to the bin, restores it, and deletes it for good", async () => {
    const { uploader } = members;
    await expect(
      run(({ writes }) => writes.remove(uploader, data.linked, "file", false)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "The file is referenced by an issue, comment or document.",
    });
    expect(await rowOf(data.issue, data.linked)).toMatchObject({ state: "ready" });

    expect(await run(({ writes }) => writes.remove(uploader, data.free, "file", true))).toBe(true);
    expect(await run(({ writes }) => writes.remove(uploader, data.free, "file", true))).toBe(false);
    const removed = await run(({ reads }) => listRemovedFilesWith(reads, uploader, "MED-2", {}));
    expect(removed.items.map(({ mediaId }) => mediaId)).toContain(data.free);
    const listed = await run(({ reads }) => listFilesWith(reads, uploader, "MED-2", {}));
    expect(listed.items.map(({ mediaId }) => mediaId)).not.toContain(data.free);

    expect(await run(({ writes }) => writes.restore(uploader, "MED-2", data.free))).toBe(true);
    expect(await run(({ writes }) => writes.restore(uploader, "MED-2", data.free))).toBe(false);

    expect(await run(({ writes }) => writes.remove(uploader, data.free, "file", false))).toBe(true);
    expect(await run(({ writes }) => writes.remove(uploader, data.free, "file", false))).toBe(
      false,
    );
    await expect(
      run(({ writes }) => writes.restore(uploader, "MED-2", data.free)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue attachment not found." });
    expect(await rowOf(data.plain, data.free)).toMatchObject({ state: "deleted" });
  });

  test("refuses files of another kind, another organisation and pending uploads", async () => {
    const { uploader, foreign } = members;
    const missing = { status: 404, detail: "Issue file not found." };
    await expect(
      run(({ writes }) => writes.remove(uploader, data.pendingFile, "file", false)),
    ).rejects.toMatchObject(missing);
    await expect(
      run(({ writes }) => writes.remove(uploader, data.image, "file", false)),
    ).rejects.toMatchObject(missing);
    await expect(
      run(({ writes }) => writes.remove(foreign, data.image, "image", false)),
    ).rejects.toMatchObject(missing);
    await expect(
      run(({ writes }) => writes.remove(uploader, data.foreignFile, "file", false)),
    ).rejects.toMatchObject(missing);
    expect(
      await run(({ writes }) => writes.remove(uploader, data.deletedFile, "file", false)),
    ).toBe(false);
    expect(await rowOf(data.plain, data.pendingFile)).toMatchObject({ state: "pending" });
  });

  test("restores only in the file's own issue, and only while the issue is unarchived", async () => {
    const { uploader, foreign } = members;
    await expect(
      run(({ writes }) => writes.restore(uploader, "MED-3", data.archivedRemoved)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue before restoring attachments.",
    });
    expect(await run(({ writes }) => writes.restore(uploader, "MED-3", data.archivedFile))).toBe(
      false,
    );
    await expect(
      run(({ writes }) => writes.restore(uploader, "MED-2", data.archivedRemoved)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue attachment not found." });
    await expect(
      run(({ writes }) => writes.restore(foreign, "MED-2", data.removedFile)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      run(({ writes }) => writes.restore(uploader, "MED-404", data.removedFile)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      run(({ writes }) => writes.remove(uploader, data.archivedFile, "file", true)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue before deleting its files.",
    });
    await expect(
      run(({ writes }) => writes.remove(uploader, data.archivedFile, "file", false)),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue before deleting its files.",
    });

    expect(
      await run(({ writes }) => writes.restore(uploader, "MED-2", data.removedFile.toUpperCase())),
    ).toBe(true);
    expect(await rowOf(data.plain, data.removedFile)).toMatchObject({ state: "ready" });
  });

  if (sqliteEngine) {
    test("holds no write lock while the bytes are stored", async () => {
      const { uploader } = members;
      const notes = await source("probe.txt", notesText);
      let writable: boolean | undefined;
      const probe = new SqliteFile(store.path!);
      probe.run("PRAGMA busy_timeout = 30");
      const blobs = withPut(store.blobs, async (key, bytes, deadline) => {
        try {
          probe.run("BEGIN IMMEDIATE");
          probe.run("ROLLBACK");
          writable = true;
        } catch {
          writable = false;
        }
        return store.blobs.put(key, bytes, deadline);
      });
      try {
        await store.run(
          ({ writes }) =>
            addFileWith(writes, uploader, "MED-2", {
              path: notes,
              name: "probe.txt",
              contentType: "text/plain",
            }),
          blobs,
        );
      } finally {
        probe.close();
      }
      expect(writable).toBe(true);
    });

    test("removal waits for a concurrent link to commit, then refuses the file", async () => {
      const { uploader } = members;
      const linkedText = `Linked nett-media:${data.image}`;
      // bun:sqlite blocks the thread while it waits for a lock, so the link holder is another process.
      const holder = Bun.spawn([process.execPath, "-e", linkHolder], {
        env: {
          HOLDER_PATH: store.path!,
          LINK_TEXT: linkedText,
          LINK_KEY: sqliteComparisonKey(linkedText),
          LINK_ID: data.plain,
        },
        stdout: "pipe",
        stderr: "inherit",
      });
      await readUntil(holder.stdout, "locked");
      const removal = store.run(({ writes }) =>
        writes.remove(uploader, data.image, "image", false),
      );
      await expect(removal).rejects.toMatchObject({
        status: 409,
        detail: "The file is referenced by an issue, comment or document.",
      });
      expect(await holder.exited).toBe(0);
      expect(await rowOf(data.plain, data.image)).toMatchObject({ state: "ready" });
    });

    test("leaves no dangling foreign keys", () => {
      const connection = new SqliteFile(store.path!);
      try {
        expect(connection.query("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        connection.close();
      }
    });
  }
}

describe("media writes on a migrated SQLite file", () => {
  mediaWriteTests(sqliteStore, true);
});

describe.skipIf(!testDatabase)("media writes on a fresh PostgreSQL database", () => {
  mediaWriteTests(async () => postgresStore(await isolatedDatabase("media_writes")), false);
});
