import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { HttpServerResponse } from "effect/http";
import { inArray } from "drizzle-orm";
import {
  digest,
  issueBytesWith,
  listAttachmentsWith,
  listFilesWith,
  listImagesWith,
  listRemovedFilesWith,
  mediaTextRangeWith,
  readChatUploadWith,
  shareAttachmentWith,
  viewImageWith,
} from "../src/media";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member } from "../src/identity";
import * as postgres from "../src/schema";
import { Storage, storage } from "../src/storage";
import { type ChatUploadStore } from "../src/stores/chat-uploads/contract";
import { chatUploadStorePostgres } from "../src/stores/chat-uploads/postgres";
import { chatUploadStoreSqlite } from "../src/stores/chat-uploads/sqlite";
import { type MediaReadStore } from "../src/stores/media-reads/contract";
import { mediaReadStorePostgres } from "../src/stores/media-reads/postgres";
import { mediaReadStoreSqlite } from "../src/stores/media-reads/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type BlobStore = (typeof Storage)["Service"];
type Stores = { readonly media: MediaReadStore; readonly chats: ChatUploadStore };
type Query = { limit?: number; cursor?: string };
type UploadPlan = {
  readonly id: string;
  readonly organisationId: string;
  readonly uploadedById: string;
  readonly issueId: string;
  readonly kind: "image" | "file";
  readonly state: "ready" | "pending" | "removed";
  readonly fileName: string;
  readonly contentType: string;
  readonly bytes: Buffer;
  readonly createdAt: Date;
};
type Members = { readonly uploader: Member; readonly colleague: Member; readonly foreign: Member };
type Store = {
  readonly blobs: BlobStore;
  seed(data: Plan): Promise<Members>;
  run<A>(
    program: (stores: Stores) => Effect.Effect<A, unknown, Storage>,
    blobStore?: BlobStore,
  ): Promise<A>;
  close(): Promise<void>;
};

const id = () => crypto.randomUUID();
const at = (seconds: number) => new Date(Date.UTC(2026, 10, 1, 9, 0, seconds));
const blobKey = (organisationId: string, uploadId: string) => `${organisationId}-${uploadId}`;

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const notesText = Buffer.from(`Field notes\n${"Plain text line for range reads.\n".repeat(120)}`);
const markdownText = Buffer.from("# Notes\n\nMarkdown body for the reader.\n");
const pdf = Buffer.from("%PDF-1.4\n% Example document for reads.\n");
const draft = Buffer.from("Draft text that is not ready.\n");
const removedText = Buffer.from("Removed file.\n");
const logText = Buffer.from("Log line for the truncated fixture.\n".repeat(8));
const original = Buffer.from("Original contents, checked by digest.\n");
const altered = Buffer.from("Modified contents, checked by digest.\n");
const outsideText = Buffer.from("Other organisation file.\n");

function plan(scope?: "placed" | "unplaced" | "hidden" | "waiting") {
  const org = id();
  const other = id();
  const uploader = id();
  const colleague = id();
  const outsider = id();
  const homeProject = id();
  const otherProject = id();
  const homeState = id();
  const otherState = id();
  const issue = id();
  const elsewhere = id();
  const otherIssue = id();
  const image = id();
  const notes = id();
  const report = id();
  const markdown = id();
  const removed = id();
  const pending = id();
  const truncated = id();
  const tampered = id();
  const outside = id();
  const initiative = id();
  const otherInitiative = id();
  const upload = (row: UploadPlan) => row;
  return {
    org,
    other,
    uploader,
    colleague,
    outsider,
    issue,
    elsewhere,
    otherIssue,
    image,
    notes,
    report,
    markdown,
    removed,
    pending,
    truncated,
    tampered,
    outside,
    organisations: [
      {
        id: org,
        provider: "dev" as const,
        externalId: `media-${org}`,
        initiativeAccessMode: scope ? ("scoped" as const) : ("organisation" as const),
      },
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
        id: colleague,
        organisationId: org,
        subject: `${colleague}@example.com`,
        displayName: "Grace Human",
        role: "member" as const,
      },
      {
        id: outsider,
        organisationId: other,
        subject: `${outsider}@example.com`,
        displayName: "Sam Foreign",
        role: "admin" as const,
      },
    ],
    initiatives: scope
      ? [
          { id: initiative, organisationId: org, ownerId: uploader, name: "Media scope" },
          { id: otherInitiative, organisationId: org, ownerId: uploader, name: "Other scope" },
        ]
      : [],
    memberships:
      scope && scope !== "waiting"
        ? [
            {
              organisationId: org,
              initiativeId: scope === "placed" ? initiative : otherInitiative,
              userId: colleague,
              role: "viewer" as const,
            },
          ]
        : [],
    projects: [
      {
        id: homeProject,
        organisationId: org,
        key: "MED",
        name: "Media",
        leadId: uploader,
        createdByUserId: uploader,
        defaultStateId: homeState,
        initiativeId: scope && scope !== "unplaced" ? initiative : null,
        archivedAt: scope === "placed" ? at(9) : null,
      },
      {
        id: otherProject,
        organisationId: other,
        key: "MED",
        name: "Other media",
        leadId: outsider,
        createdByUserId: outsider,
        defaultStateId: otherState,
      },
    ],
    states: [
      {
        id: homeState,
        organisationId: org,
        projectId: homeProject,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
      },
      {
        id: otherState,
        organisationId: other,
        projectId: otherProject,
        name: "Backlog",
        type: "backlog" as const,
        position: 0,
      },
    ],
    issues: [
      {
        id: issue,
        organisationId: org,
        projectId: homeProject,
        createdById: uploader,
        stateId: homeState,
        number: 1,
        identifier: "MED-1",
        title: "Media",
        summary: "Files on the issue",
        description: `Spec: [notes](nett-media:${markdown})`,
      },
      {
        id: elsewhere,
        organisationId: org,
        projectId: homeProject,
        createdById: uploader,
        stateId: homeState,
        number: 2,
        identifier: "MED-2",
        title: "Logs",
        summary: "Log files",
        description: null,
      },
      {
        id: otherIssue,
        organisationId: other,
        projectId: otherProject,
        createdById: outsider,
        stateId: otherState,
        number: 1,
        identifier: "MED-1",
        title: "Foreign media",
        summary: "Other organisation",
        description: null,
      },
    ],
    aliases: [{ organisationId: org, identifier: "MED-9", issueId: issue }],
    uploads: [
      upload({
        id: image,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "image",
        state: "ready",
        fileName: "diagram.png",
        contentType: "image/png",
        bytes: png,
        createdAt: at(1),
      }),
      upload({
        id: notes,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "ready",
        fileName: "notes.txt",
        contentType: "text/plain",
        bytes: notesText,
        createdAt: at(2),
      }),
      upload({
        id: report,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "ready",
        fileName: "report.pdf",
        contentType: "application/pdf",
        bytes: pdf,
        createdAt: at(3),
      }),
      upload({
        id: markdown,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "ready",
        fileName: "readme.md",
        contentType: "text/markdown",
        bytes: markdownText,
        createdAt: at(4),
      }),
      upload({
        id: removed,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "removed",
        fileName: "old.txt",
        contentType: "text/plain",
        bytes: removedText,
        createdAt: at(0),
      }),
      upload({
        id: pending,
        organisationId: org,
        uploadedById: uploader,
        issueId: issue,
        kind: "file",
        state: "pending",
        fileName: "draft.txt",
        contentType: "text/plain",
        bytes: draft,
        createdAt: at(5),
      }),
      upload({
        id: truncated,
        organisationId: org,
        uploadedById: uploader,
        issueId: elsewhere,
        kind: "file",
        state: "ready",
        fileName: "log.txt",
        contentType: "text/plain",
        bytes: logText,
        createdAt: at(1),
      }),
      upload({
        id: tampered,
        organisationId: org,
        uploadedById: uploader,
        issueId: elsewhere,
        kind: "file",
        state: "ready",
        fileName: "tampered.txt",
        contentType: "text/plain",
        bytes: original,
        createdAt: at(2),
      }),
      upload({
        id: outside,
        organisationId: other,
        uploadedById: outsider,
        issueId: otherIssue,
        kind: "file",
        state: "ready",
        fileName: "outside.txt",
        contentType: "text/plain",
        bytes: outsideText,
        createdAt: at(1),
      }),
    ],
    comments: [
      {
        organisationId: org,
        issueId: issue,
        authorId: uploader,
        body: `Attached at /api/v1/issues/attachments/${notes}`,
      },
      {
        organisationId: org,
        issueId: issue,
        authorId: uploader,
        body: `Old link nett-media:${report}`,
        deletedAt: at(6),
      },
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

function seedSqlite(db: SqliteDatabase, data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.users).values(data.users);
    if (data.initiatives.length) yield* db.insert(sqlite.initiatives).values(data.initiatives);
    if (data.memberships.length)
      yield* db.insert(sqlite.initiativeMemberships).values(data.memberships);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(data.states.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
    yield* db
      .insert(sqlite.issues)
      .values(data.issues.map((row) => ({ ...row, ...issueTextValues(row) })));
    yield* db.insert(sqlite.issueAliases).values(data.aliases);
    yield* db.insert(sqlite.uploads).values(data.uploads.map(uploadRow));
    yield* db.insert(sqlite.comments).values(data.comments);
    const rows = yield* db
      .select()
      .from(sqlite.users)
      .where(inArray(sqlite.users.id, [data.uploader, data.colleague, data.outsider]));
    return memberRows(rows, data);
  });
}

function seedPostgres(db: (typeof Database)["Service"], data: Plan) {
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.users).values(data.users);
    if (data.initiatives.length) yield* db.insert(postgres.initiatives).values(data.initiatives);
    if (data.memberships.length)
      yield* db.insert(postgres.initiativeMemberships).values(data.memberships);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.issues).values(data.issues);
    yield* db.insert(postgres.issueAliases).values(data.aliases);
    yield* db.insert(postgres.uploads).values(data.uploads.map(uploadRow));
    yield* db.insert(postgres.comments).values(data.comments);
    const rows = yield* db
      .select()
      .from(postgres.users)
      .where(inArray(postgres.users.id, [data.uploader, data.colleague, data.outsider]));
    return memberRows(rows, data);
  });
}

function memberRows<T extends Member>(rows: readonly T[], data: Plan) {
  const member = (memberId: string) => rows.find((row) => row.id === memberId)!;
  return {
    uploader: member(data.uploader),
    colleague: member(data.colleague),
    foreign: member(data.outsider),
  } satisfies Members;
}

async function isolatedBlobs() {
  const directory = await mkdtemp(join(tmpdir(), "subspace-media-blobs-"));
  const blobs = storage({ STORAGE_PATH: directory });
  return { blobs, drop: () => rm(directory, { recursive: true, force: true }) };
}

async function sqliteStore(): Promise<Store & { path: string }> {
  const database = await isolatedSqliteDatabase();
  const { blobs, drop: dropBlobs } = await isolatedBlobs();
  const withDatabase = <A, E>(use: (db: SqliteDatabase) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(database.path), use)));
  return {
    path: database.path,
    blobs,
    seed: async (data) => {
      await writeBlobs(blobs, data);
      return withDatabase((db) => seedSqlite(db, data));
    },
    run: (program, blobStore = blobs) =>
      withDatabase((db) =>
        program({ media: mediaReadStoreSqlite(db), chats: chatUploadStoreSqlite(db) }).pipe(
          Effect.provideService(Storage, blobStore),
        ),
      ),
    close: async () => {
      await database.drop();
      await dropBlobs();
    },
  };
}

async function postgresStore(
  database: Awaited<ReturnType<typeof isolatedDatabase>>,
): Promise<Store> {
  const layer = databaseLayer(database.url, 4);
  const { blobs, drop: dropBlobs } = await isolatedBlobs();
  return {
    blobs,
    seed: async (data) => {
      await writeBlobs(blobs, data);
      return Effect.runPromise(
        Effect.flatMap(Database, (db) => seedPostgres(db, data)).pipe(Effect.provide(layer)),
      );
    },
    run: (program, blobStore = blobs) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          program({ media: mediaReadStorePostgres(db), chats: chatUploadStorePostgres(db) }),
        ).pipe(Effect.provideService(Storage, blobStore), Effect.provide(layer)),
      ),
    close: async () => {
      await database.drop();
      await dropBlobs();
    },
  };
}

function bodyBytes(response: HttpServerResponse.HttpServerResponse) {
  if (response.body._tag !== "Uint8Array") throw new Error("The response does not carry bytes.");
  return Buffer.from(response.body.body);
}

const mediaIds = (items: readonly { readonly id?: string; readonly mediaId?: string }[]) =>
  items.map((item) => item.id ?? item.mediaId);

function mediaReadTests(open: () => Promise<Store>) {
  for (const scope of ["placed", "unplaced", "hidden", "waiting"] as const) {
    test(`scoped media visibility preserves ${scope} project access`, async () => {
      const scopedStore = await open();
      try {
        const fixture = plan(scope);
        const { uploader, colleague } = await scopedStore.seed(fixture);
        const readable = (member: Member, reference: string) =>
          scopedStore.run(({ media }) => media.readableIssue(member, reference));
        for (const reference of [fixture.issue.toUpperCase(), "med-9"]) {
          expect((await readable(colleague, reference))?.id).toBe(
            scope === "placed" ? fixture.issue : undefined,
          );
          expect((await readable(uploader, reference))?.id).toBe(fixture.issue);
        }
        expect(await readable(colleague, fixture.otherIssue)).toBeUndefined();
        expect(await readable(colleague, "MED-404")).toBeUndefined();
      } finally {
        await scopedStore.close();
      }
    });
  }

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
  const images = (member: Member, ref: string, query: Query = {}) =>
    run(({ media }) => listImagesWith(media, member, ref, query));
  const files = (member: Member, ref: string, query: Query = {}) =>
    run(({ media }) => listFilesWith(media, member, ref, query));
  const attachments = (member: Member, ref: string, query: Query = {}) =>
    run(({ media }) => listAttachmentsWith(media, member, ref, query));
  const removed = (member: Member, ref: string, query: Query = {}) =>
    run(({ media }) => listRemovedFilesWith(media, member, ref, query));
  const bytesOf = (member: Member, uploadId: string, kind: "image" | "file") =>
    run(({ media }) => issueBytesWith(media, member, uploadId, kind));
  const view = (member: Member, kind: "attachment" | "chatUpload", ref: string) =>
    run(({ media, chats }) => viewImageWith(media, chats, member, kind, ref));
  const range = (
    member: Member,
    ref: string,
    kind: "attachment" | "chatUpload",
    offset: number,
    limit: number,
  ) =>
    run(({ media, chats }) => mediaTextRangeWith(media, chats, member, ref, kind, offset, limit));
  const share = (member: Member, mediaId: string, uploadId: string) =>
    run(({ media, chats }) => shareAttachmentWith(media, chats, member, mediaId, uploadId));
  const readChat = (member: Member, reference: string, offset = 0) =>
    run(({ media, chats }) => readChatUploadWith(media, chats, member, reference, offset));

  test("lists each attachment kind by issue reference, alias and organisation", async () => {
    const { uploader, foreign } = members;
    const pictures = await images(uploader, "MED-1");
    expect(pictures).toEqual({
      items: [
        expect.objectContaining({
          id: data.image,
          issueId: data.issue,
          fileName: "diagram.png",
          contentType: "image/png",
          sizeBytes: png.length,
          sha256: digest(png),
          url: `/api/v1/issues/media/${data.image}`,
          uploadedBy: expect.objectContaining({ userId: uploader.id }),
        }),
      ],
      nextCursor: null,
    });
    expect(await images(uploader, data.issue.toUpperCase())).toEqual(pictures);

    const alias = await attachments(uploader, "med-9");
    expect(alias).toEqual(await attachments(uploader, "MED-1"));
    expect(mediaIds(alias.items)).toEqual([data.image, data.notes, data.report, data.markdown]);

    const linked = await files(uploader, "MED-1");
    expect(linked.items.map(({ mediaId, removal }) => [mediaId, removal])).toEqual([
      [data.notes, "linked"],
      [data.report, "available"],
      [data.markdown, "linked"],
    ]);
    expect(mediaIds((await removed(uploader, "MED-1")).items)).toEqual([data.removed]);
    expect(mediaIds((await files(uploader, "MED-2")).items)).toEqual([
      data.truncated,
      data.tampered,
    ]);

    expect(mediaIds((await files(foreign, "MED-1")).items)).toEqual([data.outside]);
    await expect(attachments(uploader, data.otherIssue)).rejects.toMatchObject({
      status: 404,
      detail: "Issue not found.",
    });
    await expect(images(foreign, data.issue)).rejects.toMatchObject({ status: 404 });
    await expect(images(uploader, "MED-404")).rejects.toMatchObject({
      status: 404,
      detail: "Issue not found.",
    });
  });

  test("pages with cursors that survive aliases and refuse other lists", async () => {
    const { uploader } = members;
    const first = await files(uploader, "MED-1", { limit: 2 });
    expect(mediaIds(first.items)).toEqual([data.notes, data.report]);
    expect(first.nextCursor).not.toBeNull();

    const second = await files(uploader, "MED-9", { limit: 2, cursor: first.nextCursor! });
    expect(mediaIds(second.items)).toEqual([data.markdown]);
    expect(second.nextCursor).toBeNull();

    const refusal = { status: 400, detail: "The cursor is invalid for these filters." };
    await expect(images(uploader, "MED-1", { cursor: first.nextCursor! })).rejects.toMatchObject(
      refusal,
    );
    await expect(removed(uploader, "MED-1", { cursor: first.nextCursor! })).rejects.toMatchObject(
      refusal,
    );
    await expect(files(uploader, "MED-1", { cursor: "not a cursor" })).rejects.toMatchObject(
      refusal,
    );
  });

  test("returns bytes only for the requested kind and ready state", async () => {
    const { uploader, foreign } = members;
    expect(bodyBytes(await bytesOf(uploader, data.image, "image"))).toEqual(png);
    expect(bodyBytes(await bytesOf(uploader, data.notes, "file"))).toEqual(notesText);

    const missing = { status: 404, detail: "Issue file not found." };
    await expect(bytesOf(uploader, data.image, "file")).rejects.toMatchObject(missing);
    await expect(bytesOf(uploader, data.removed, "file")).rejects.toMatchObject(missing);
    await expect(bytesOf(uploader, data.pending, "file")).rejects.toMatchObject(missing);
    await expect(bytesOf(uploader, data.outside, "file")).rejects.toMatchObject(missing);
    await expect(bytesOf(foreign, data.notes, "file")).rejects.toMatchObject(missing);

    expect(await view(uploader, "attachment", data.image)).toMatchObject({
      mimeType: "image/png",
      data: png.toString("base64"),
    });
    expect(await view(uploader, "attachment", data.image.toUpperCase())).toMatchObject({
      mimeType: "image/png",
      data: png.toString("base64"),
    });
    await expect(view(uploader, "attachment", data.notes)).rejects.toMatchObject({
      status: 400,
      detail: "Choose a PNG, JPEG, GIF or WebP image.",
    });
    await expect(view(uploader, "attachment", "UPL-not-a-media-id")).rejects.toMatchObject({
      status: 400,
      detail: "Use an attachment media UUID.",
    });
    await expect(range(uploader, data.image, "attachment", 0, 10)).rejects.toMatchObject({
      status: 404,
      detail: "Issue file not found.",
    });
  });

  test("returns exact text ranges and refuses blobs that fail their checks", async () => {
    const { uploader } = members;
    const whole = await range(uploader, data.notes, "attachment", 0, notesText.length + 100);
    expect(Buffer.from(whole.bytes)).toEqual(notesText);
    expect(whole.size).toBe(notesText.length);

    const middle = await range(uploader, data.notes, "attachment", 1000, 500);
    expect(Buffer.from(middle.bytes)).toEqual(notesText.subarray(1000, 1500));
    const tail = await range(uploader, data.notes, "attachment", notesText.length - 10, 100);
    expect(Buffer.from(tail.bytes)).toEqual(notesText.subarray(notesText.length - 10));
    const end = await range(uploader, data.notes, "attachment", notesText.length, 10);
    expect(Buffer.from(end.bytes)).toEqual(Buffer.alloc(0));
    await expect(
      range(uploader, data.notes, "attachment", notesText.length + 1, 10),
    ).rejects.toMatchObject({ status: 400, detail: "The offset is beyond the end of the text." });

    const markdown = await range(uploader, data.markdown, "attachment", 0, 6);
    expect(Buffer.from(markdown.bytes).toString()).toBe("# Note");

    // Reject changed bytes before attempting document extraction.
    const changedPdf = Buffer.from(pdf);
    changedPdf.write(" ", changedPdf.length - 1);
    const reportKey = blobKey(data.org, data.report);
    await store.blobs.delete(reportKey);
    await store.blobs.put(reportKey, changedPdf);
    await expect(range(uploader, data.report, "attachment", 0, 10)).rejects.toMatchObject({
      status: 503,
      detail: "The file could not be verified.",
    });

    await store.blobs.delete(blobKey(data.org, data.truncated));
    await store.blobs.put(blobKey(data.org, data.truncated), logText.subarray(0, 10));
    await expect(range(uploader, data.truncated, "attachment", 0, 100)).rejects.toMatchObject({
      status: 503,
      detail: "The file is incomplete.",
    });

    await store.blobs.delete(blobKey(data.org, data.tampered));
    await store.blobs.put(blobKey(data.org, data.tampered), altered);
    await expect(bytesOf(uploader, data.tampered, "file")).rejects.toMatchObject({
      status: 503,
      detail: "The file could not be verified.",
    });
  });

  test("attaches a ready attachment to chat through the shared chat store", async () => {
    const { uploader, colleague, foreign } = members;
    const uploadId = id();
    const shared = await share(uploader, data.notes, uploadId);
    expect(shared).toMatchObject({
      id: uploadId,
      fileName: "notes.txt",
      contentType: "text/plain",
      sizeBytes: notesText.length,
      sha256: digest(notesText),
      uploadedByUserId: uploader.id,
      url: `/api/v1/chat/uploads/${shared.reference}/content`,
    });
    expect(await share(uploader, data.notes, uploadId)).toEqual(shared);
    expect(await readChat(colleague, shared.reference)).toMatchObject({
      reference: shared.reference,
      text: notesText.toString(),
    });

    const picture = await share(uploader, data.image, id());
    expect(await view(colleague, "chatUpload", picture.reference)).toMatchObject({
      mimeType: "image/png",
      data: png.toString("base64"),
    });

    const missing = { status: 404, detail: "Issue file not found." };
    await expect(share(uploader, data.pending, id())).rejects.toMatchObject(missing);
    await expect(share(foreign, data.notes, id())).rejects.toMatchObject(missing);
  });
}

describe("media reads on a migrated SQLite file", () => {
  mediaReadTests(sqliteStore);

  test("does not hold a read snapshot while bytes are read from storage", async () => {
    const store = await sqliteStore();
    try {
      const data = plan();
      const { uploader } = await store.seed(data);
      let busy: number | undefined;
      const gated: BlobStore = {
        ...store.blobs,
        async get(key) {
          // WAL still allows a second writer while a snapshot is open. Truncating it does not.
          const checkpoint = new SqliteFile(store.path);
          try {
            checkpoint.run("PRAGMA busy_timeout = 30");
            await store.run(({ chats }) =>
              chats.reserve({
                organisationId: data.org,
                uploadedById: uploader.id,
                clientId: id(),
                sourceIssueId: null,
                chatSourceVerified: true,
                fileName: "gate.txt",
                contentType: "text/plain",
                sizeBytes: 1,
                sha256: digest(Buffer.from("x")),
                expiresAt: new Date(Date.now() + 86_400_000),
              }),
            );
            busy = checkpoint
              .query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)")
              .get()?.busy;
          } finally {
            checkpoint.close();
          }
          return store.blobs.get(key);
        },
      };
      const response = await store.run(
        ({ media }) => issueBytesWith(media, uploader, data.notes, "file"),
        gated,
      );
      expect(bodyBytes(response)).toEqual(notesText);
      expect(busy).toBe(0);
    } finally {
      await store.close();
    }
  });
});

describe.skipIf(!testDatabase)("media reads on a fresh PostgreSQL database", () => {
  mediaReadTests(async () => postgresStore(await isolatedDatabase("media_reads")));
});
