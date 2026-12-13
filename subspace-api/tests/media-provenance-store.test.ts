import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member } from "../src/identity";
import {
  addFileWith,
  chatUploadWith,
  digest,
  issueBytesWith,
  listAttachmentsWith,
  listFilesWith,
  readChatUploadWith,
  resolveUploadsWith,
  shareAttachmentWith,
} from "../src/media";
import { Storage, storage, uploadObjectKey } from "../src/storage";
import { chatUploadStoreSqlite } from "../src/stores/chat-uploads/sqlite";
import { mediaReadStoreSqlite } from "../src/stores/media-reads/sqlite";
import { mediaWriteStoreSqlite } from "../src/stores/media-writes/sqlite";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Context = {
  readonly db: SqliteDatabase;
  readonly chats: ReturnType<typeof chatUploadStoreSqlite>;
  readonly reads: ReturnType<typeof mediaReadStoreSqlite>;
  readonly writes: ReturnType<typeof mediaWriteStoreSqlite>;
};

type Ids = ReturnType<typeof ids>;

const id = () => crypto.randomUUID();
const at = new Date(Date.UTC(2026, 10, 1, 9, 0, 0));
const future = () => new Date(Date.now() + 86_400_000);

function ids() {
  return {
    org: id(),
    owner: id(),
    member: id(),
    viewer: id(),
    alpha: id(),
    beta: id(),
    projectA: id(),
    projectB: id(),
    stateA: id(),
    stateB: id(),
    issueA: id(),
    issueC: id(),
    issueB: id(),
    fileA: id(),
    fileB: id(),
  };
}

function seed(db: SqliteDatabase, data: Ids) {
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values({
      id: data.org,
      provider: "dev",
      externalId: `provenance-${data.org}`,
      initiativeAccessMode: "scoped",
    });
    yield* db.insert(sqlite.users).values([
      {
        id: data.owner,
        organisationId: data.org,
        subject: `${data.owner}@example.com`,
        displayName: "Ada Owner",
        role: "admin",
      },
      {
        id: data.member,
        organisationId: data.org,
        subject: `${data.member}@example.com`,
        displayName: "Grace Contributor",
        role: "member",
      },
      {
        id: data.viewer,
        organisationId: data.org,
        subject: `${data.viewer}@example.com`,
        displayName: "Linus Viewer",
        role: "member",
      },
    ]);
    yield* db.insert(sqlite.initiatives).values([
      { id: data.alpha, organisationId: data.org, name: "Alpha", ownerId: data.owner },
      { id: data.beta, organisationId: data.org, name: "Beta", ownerId: data.owner },
    ]);
    yield* db.insert(sqlite.initiativeMemberships).values([
      {
        organisationId: data.org,
        initiativeId: data.alpha,
        userId: data.member,
        role: "contributor",
      },
      { organisationId: data.org, initiativeId: data.alpha, userId: data.viewer, role: "viewer" },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: data.projectA,
        organisationId: data.org,
        key: "ALP",
        name: "Alpha project",
        leadId: data.owner,
        createdByUserId: data.owner,
        defaultStateId: data.stateA,
        initiativeId: data.alpha,
      },
      {
        id: data.projectB,
        organisationId: data.org,
        key: "BET",
        name: "Beta project",
        leadId: data.owner,
        createdByUserId: data.owner,
        defaultStateId: data.stateB,
        initiativeId: data.beta,
      },
    ]);
    yield* db.insert(sqlite.states).values(
      [
        {
          id: data.stateA,
          organisationId: data.org,
          projectId: data.projectA,
          name: "Backlog",
          type: "backlog" as const,
          position: 0,
        },
        {
          id: data.stateB,
          organisationId: data.org,
          projectId: data.projectB,
          name: "Backlog",
          type: "backlog" as const,
          position: 0,
        },
      ].map((row) => ({ ...row, ...workflowStateNameValues(row) })),
    );
    const issue = (row: {
      id: string;
      projectId: string;
      stateId: string;
      number: number;
      identifier: string;
      archivedAt?: Date;
    }) => ({
      organisationId: data.org,
      createdById: data.owner,
      title: row.identifier,
      summary: `Issue ${row.identifier}`,
      description: null,
      ...row,
    });
    yield* db.insert(sqlite.issues).values(
      [
        issue({
          id: data.issueA,
          projectId: data.projectA,
          stateId: data.stateA,
          number: 1,
          identifier: "ALP-1",
        }),
        issue({
          id: data.issueC,
          projectId: data.projectA,
          stateId: data.stateA,
          number: 2,
          identifier: "ALP-2",
        }),
        issue({
          id: data.issueB,
          projectId: data.projectB,
          stateId: data.stateB,
          number: 1,
          identifier: "BET-1",
        }),
      ].map((row) => ({ ...row, ...issueTextValues(row) })),
    );
    yield* db.insert(sqlite.uploads).values([
      {
        id: data.fileA,
        organisationId: data.org,
        uploadedById: data.owner,
        issueId: data.issueA,
        kind: "file",
        state: "ready",
        fileName: "alpha.txt",
        contentType: "text/plain",
        sizeBytes: alphaText.length,
        sha256: digest(alphaText),
        createdAt: at,
      },
      {
        id: data.fileB,
        organisationId: data.org,
        uploadedById: data.owner,
        issueId: data.issueB,
        kind: "file",
        state: "ready",
        fileName: "beta.txt",
        contentType: "text/plain",
        sizeBytes: betaText.length,
        sha256: digest(betaText),
        createdAt: at,
      },
    ]);
    const members = yield* db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.organisationId, data.org));
    const find = (memberId: string) => members.find((row) => row.id === memberId)!;
    return { owner: find(data.owner), member: find(data.member), viewer: find(data.viewer) };
  });
}

const alphaText = Buffer.from("Alpha attachment, readable through issue ALP-1.\n");
const betaText = Buffer.from("Beta attachment, outside the member's initiative.\n");

async function provenanceStore() {
  const database = await isolatedSqliteDatabase();
  const root = await mkdtemp(join(tmpdir(), "subspace-media-provenance-"));
  const sources = join(root, "sources");
  await mkdir(sources);
  const blobs = storage({ STORAGE_PATH: join(root, "blobs") });
  const run = <A>(
    program: (context: Context) => Effect.Effect<A, unknown, Storage>,
    blobStore = blobs,
  ): Promise<A> =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openSqlite(database.path), (db) =>
          program({
            db,
            chats: chatUploadStoreSqlite(db),
            reads: mediaReadStoreSqlite(db),
            writes: mediaWriteStoreSqlite(db),
          }),
        ).pipe(Effect.provideService(Storage, blobStore)),
      ),
    );
  return {
    blobs,
    run,
    sources,
    async source(name: string, bytes: Buffer) {
      const path = join(sources, name);
      await writeFile(path, bytes);
      return { path, name, contentType: "text/plain" };
    },
    close: async () => {
      await database.drop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe("media provenance on a migrated SQLite file", () => {
  let store: Awaited<ReturnType<typeof provenanceStore>>;
  let data: Ids;
  let members: { owner: Member; member: Member; viewer: Member };

  beforeAll(async () => {
    store = await provenanceStore();
    data = ids();
    members = await store.run(({ db }) => seed(db, data));
    await store.blobs.put(uploadObjectKey({ organisationId: data.org, id: data.fileA }), alphaText);
    await store.blobs.put(uploadObjectKey({ organisationId: data.org, id: data.fileB }), betaText);
  });
  afterAll(async () => {
    await store.close();
  });

  const setUploadState = (uploadId: string, state: "pending" | "ready" | "deleted") =>
    store.run(({ db }) =>
      db
        .update(sqlite.uploads)
        .set({ state })
        .where(eq(sqlite.uploads.id, uploadId))
        .pipe(Effect.asVoid),
    );
  const uploadRows = (issueId: string) =>
    store.run(({ db }) =>
      db
        .select({
          id: sqlite.uploads.id,
          state: sqlite.uploads.state,
          fileName: sqlite.uploads.fileName,
        })
        .from(sqlite.uploads)
        .where(eq(sqlite.uploads.issueId, issueId)),
    );
  const chatRow = (clientId: string) =>
    store.run(({ db }) =>
      db
        .select()
        .from(sqlite.uploads)
        .where(and(eq(sqlite.uploads.kind, "chat"), eq(sqlite.uploads.clientId, clientId))),
    );
  const setOrganisationMode = (mode: "organisation" | "scoped") =>
    store.run(({ db }) =>
      db
        .update(sqlite.organisations)
        .set({ initiativeAccessMode: mode })
        .where(eq(sqlite.organisations.id, data.org))
        .pipe(Effect.asVoid),
    );

  test("lists, reads and shares only the attachments of issues the member can read", async () => {
    const { member } = members;
    const listed = await store.run(({ reads }) =>
      listAttachmentsWith(reads, member, data.issueA, {}),
    );
    expect(listed.items.map(({ mediaId }) => mediaId)).toEqual([data.fileA]);
    await expect(
      store.run(({ reads }) => listAttachmentsWith(reads, member, data.issueB, {})),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      store.run(({ reads }) => listFilesWith(reads, member, data.issueB, {})),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    await expect(
      store.run(({ reads }) => issueBytesWith(reads, member, data.fileB, "file")),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    const uploadId = id();
    await expect(
      store.run(({ reads, chats }) =>
        shareAttachmentWith(reads, chats, member, data.fileB, uploadId),
      ),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
    expect(await chatRow(uploadId)).toEqual([]);
  });

  test("keeps a chat upload shared from an attachment behind its source issue", async () => {
    const { member, viewer, owner } = members;
    const uploadId = id();
    const shared = await store.run(({ reads, chats }) =>
      shareAttachmentWith(reads, chats, member, data.fileA, uploadId),
    );
    const [row] = await chatRow(uploadId);
    expect(row).toMatchObject({ sourceIssueId: data.issueA, chatSourceVerified: true });

    expect(
      await store.run(({ reads, chats }) =>
        readChatUploadWith(reads, chats, viewer, shared.reference, 0),
      ),
    ).toMatchObject({ reference: shared.reference, text: alphaText.toString() });

    // Withdrawing the viewer's membership removes the issue from their view, so the chat share goes with it.
    const viewerMembership = and(
      eq(sqlite.initiativeMemberships.initiativeId, data.alpha),
      eq(sqlite.initiativeMemberships.userId, viewer.id),
    );
    await store.run(({ db }) =>
      db.delete(sqlite.initiativeMemberships).where(viewerMembership).pipe(Effect.asVoid),
    );
    try {
      await expect(
        store.run(({ reads, chats }) =>
          readChatUploadWith(reads, chats, viewer, shared.reference, 0),
        ),
      ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
      expect(
        (
          await store.run(({ reads, chats }) =>
            resolveUploadsWith(reads, chats, viewer, [shared.reference]),
          )
        ).items.map(({ status }) => status),
      ).toEqual(["missing"]);
      expect(
        await store.run(({ reads, chats }) =>
          chatUploadWith(reads, chats, owner, shared.reference),
        ),
      ).toMatchObject({ reference: shared.reference });
    } finally {
      await store.run(({ db }) =>
        db
          .insert(sqlite.initiativeMemberships)
          .values({
            organisationId: data.org,
            initiativeId: data.alpha,
            userId: viewer.id,
            role: "viewer",
          })
          .pipe(Effect.asVoid),
      );
    }
  });

  test("hides chat uploads not verified from their chat source from scoped members only", async () => {
    const { member, owner } = members;
    const uploadId = id();
    const bytes = Buffer.from("Unverified chat text.\n");
    const reserved = await store.run(({ chats }) =>
      chats.reserve({
        organisationId: data.org,
        uploadedById: member.id,
        clientId: uploadId,
        sourceIssueId: null,
        chatSourceVerified: false,
        fileName: "unverified.txt",
        contentType: "text/plain",
        sizeBytes: bytes.length,
        sha256: digest(bytes),
        expiresAt: future(),
      }),
    );
    if (!reserved) throw new Error("The unverified upload was not reserved.");
    await store.blobs.put(uploadObjectKey({ organisationId: data.org, id: reserved.id }), bytes);
    await store.run(({ chats }) => chats.markReady({ id: reserved.id, organisationId: data.org }));
    const reference = `UPL-${Buffer.from(uploadId.replaceAll("-", ""), "hex").toString("base64url")}`;
    await expect(
      store.run(({ reads, chats }) => chatUploadWith(reads, chats, member, reference)),
    ).rejects.toMatchObject({ status: 404, detail: "Upload not found." });
    expect(
      await store.run(({ reads, chats }) => chatUploadWith(reads, chats, owner, reference)),
    ).toMatchObject({ id: uploadId });

    await setOrganisationMode("organisation");
    try {
      expect(
        await store.run(({ reads, chats }) => chatUploadWith(reads, chats, member, reference)),
      ).toMatchObject({ id: uploadId });
    } finally {
      await setOrganisationMode("scoped");
    }
  });

  test("lets only contributors write files, and only where the issue is readable", async () => {
    const { member, viewer } = members;
    const notes = await store.source("contributor.txt", Buffer.from("Contributed note.\n"));
    const viewerNotes = await store.source("viewer.txt", Buffer.from("Viewer note.\n"));
    await expect(
      store.run(({ writes }) => addFileWith(writes, viewer, "ALP-1", viewerNotes)),
    ).rejects.toMatchObject({
      status: 403,
      detail: "Contributing to this project requires Contributor access.",
    });
    await expect(
      store.run(({ writes }) => writes.remove(viewer, data.fileA, "file", false)),
    ).rejects.toMatchObject({
      status: 403,
      detail: "Contributing to this project requires Contributor access.",
    });
    expect((await uploadRows(data.issueA)).map(({ fileName }) => fileName)).not.toContain(
      "viewer.txt",
    );
    await expect(
      store.run(({ writes }) => addFileWith(writes, member, "BET-1", notes)),
    ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });

    const added = await store.run(({ writes }) => addFileWith(writes, member, "ALP-1", notes));
    expect(added).toMatchObject({ fileName: "contributor.txt", kind: "file" });
    expect(
      await store.blobs.get(uploadObjectKey({ organisationId: data.org, id: added.mediaId })),
    ).toEqual(Buffer.from("Contributed note.\n"));
  });

  test("discards the file and its bytes when its issue is archived before publication", async () => {
    const { member } = members;
    const note = await store.source("archived-race.txt", Buffer.from("Archived during write.\n"));
    let key = "";
    const blobs = {
      ...store.blobs,
      put: async (name: string, bytes: Uint8Array, deadline?: Date) => {
        key = name;
        await store.run(({ db }) =>
          db
            .update(sqlite.issues)
            .set({ archivedAt: new Date(), archivedById: members.owner.id })
            .where(eq(sqlite.issues.id, data.issueC))
            .pipe(Effect.asVoid),
        );
        return store.blobs.put(name, bytes, deadline);
      },
    };
    await expect(
      store.run(({ writes }) => addFileWith(writes, member, "ALP-2", note), blobs),
    ).rejects.toMatchObject({
      status: 409,
      detail: "Unarchive the issue and project before uploading files.",
    });
    const [row] = (await uploadRows(data.issueC)).filter(
      ({ fileName }) => fileName === "archived-race.txt",
    );
    expect(row).toMatchObject({ state: "deleted" });
    await expect(store.blobs.get(key)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("releases the bytes of a file whose row was deleted while they were written", async () => {
    const { member } = members;
    const note = await store.source("claimed.txt", Buffer.from("Claimed by cleanup.\n"));
    let key = "";
    const blobs = {
      ...store.blobs,
      put: async (name: string, bytes: Uint8Array, deadline?: Date) => {
        key = name;
        const uploadId = name.slice(data.org.length + 1);
        await setUploadState(uploadId, "deleted");
        return store.blobs.put(name, bytes, deadline);
      },
    };
    await expect(
      store.run(({ writes }) => addFileWith(writes, member, "ALP-1", note), blobs),
    ).rejects.toMatchObject({
      status: 409,
      detail: "The pending upload changed before it could be saved.",
    });
    await expect(store.blobs.get(key)).rejects.toMatchObject({ code: "ENOENT" });
    const [row] = (await uploadRows(data.issueA)).filter(
      ({ fileName }) => fileName === "claimed.txt",
    );
    expect(row).toMatchObject({ state: "deleted" });
  });

  test("keeps the bytes when another request made the row ready first", async () => {
    const { member } = members;
    const note = await store.source("raced.txt", Buffer.from("Made ready by another request.\n"));
    let key = "";
    const blobs = {
      ...store.blobs,
      put: async (name: string, bytes: Uint8Array, deadline?: Date) => {
        key = name;
        const uploadId = name.slice(data.org.length + 1);
        await setUploadState(uploadId, "ready");
        return store.blobs.put(name, bytes, deadline);
      },
    };
    await expect(
      store.run(({ writes }) => addFileWith(writes, member, "ALP-1", note), blobs),
    ).rejects.toMatchObject({
      status: 409,
      detail: "The pending upload changed before it could be saved.",
    });
    expect(await store.blobs.get(key)).toEqual(Buffer.from("Made ready by another request.\n"));
  });
});
