import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { localMedia, localMediaWith, mediaRemoval } from "../src/issue-media";
import * as postgres from "../src/schema";
import { localMediaSqlite, mediaRemovalSqlite } from "../src/stores/issue-media/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const organisationId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const stateId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const issues = [1, 2].map((number) => ({
    id: crypto.randomUUID(),
    organisationId,
    projectId,
    stateId,
    createdById: userId,
    number,
    identifier: `EXA-${number}`,
    title: "Title",
    summary: "Summary",
  }));
  const issueId = issues[0]!.id;
  const image = "00000000-0000-4000-8000-0000000000a1";
  const file = "00000000-0000-4000-8000-0000000000a2";
  const pending = "00000000-0000-4000-8000-0000000000a3";
  const elsewhere = "00000000-0000-4000-8000-0000000000a4";
  const historical = "00000000-0000-4000-8000-0000000000a5";
  const unlinked = "00000000-0000-4000-8000-0000000000a6";
  const authorId = userId;
  const documentId = crypto.randomUUID();
  return {
    organisation: { id: organisationId, provider: "dev" as const, externalId: organisationId },
    member: { id: userId, organisationId, subject: "ada", displayName: "Ada" },
    project: {
      id: projectId,
      organisationId,
      key: "EXA",
      name: "Example project",
      leadId: userId,
      createdByUserId: userId,
      defaultStateId: stateId,
    },
    state: {
      id: stateId,
      organisationId,
      projectId,
      name: "Backlog",
      type: "backlog" as const,
      position: 0,
    },
    issues,
    issueId,
    image,
    file,
    pending,
    elsewhere,
    historical,
    unlinked,
    uploads: [
      { id: image, kind: "image" as const, issueId, state: "ready" as const },
      { id: file, kind: "file" as const, issueId, state: "ready" as const },
      { id: pending, kind: "file" as const, issueId, state: "pending" as const },
      { id: elsewhere, kind: "file" as const, issueId: issues[1]!.id, state: "ready" as const },
      { id: historical, kind: "file" as const, issueId, state: "ready" as const },
      { id: unlinked, kind: "file" as const, issueId, state: "ready" as const },
    ].map((row) => ({
      ...row,
      organisationId,
      uploadedById: userId,
      fileName: row.kind === "image" ? "example.png" : "notes.txt",
      contentType: row.kind === "image" ? "image/png" : "text/plain",
      sizeBytes: 12,
      sha256: "01".repeat(32),
    })),
    comments: [
      { issueId, body: `> NETT-MEDIA:${file.toUpperCase()}` },
      { issueId, body: `nett-media:${unlinked}`, deletedAt: new Date() },
      { issueId, body: `/api/v1/issues/media/${unlinked}` },
      { issueId: issues[1]!.id, body: `nett-media:${unlinked}` },
    ].map((row) => ({ ...row, organisationId, authorId })),
    document: {
      id: documentId,
      organisationId,
      issueId,
      originalProjectId: projectId,
      reference: "EXA-D1",
      type: "general" as const,
      authorId,
      currentRevision: 2,
      archivedAt: new Date(),
    },
    revisions: [`subspace-media:${historical}`, "No references in the latest revision."].map(
      (content, index) => ({
        organisationId,
        documentId,
        authorId,
        number: index + 1,
        title: "Notes",
        content,
      }),
    ),
  };
}

type Read = (
  issueId: string,
  body: string,
  lock?: boolean,
) => Effect.Effect<{ mediaId: string; kind: string; url: string }[], unknown>;

function verify(data: ReturnType<typeof fixture>, read: Read) {
  return Effect.gen(function* () {
    const good = [
      `[Notes](nett-media:${data.file})`,
      `![Image](/api/v1/issues/media/${data.image.toUpperCase()})`,
      `[Again](/api/v1/issues/attachments/${data.file})`,
      `![New image](subspace-media:${data.image}) [New file](subspace-media:${data.file})`,
      `[Linked image](subspace-media:${data.image})`,
      `[External](https://example.com/api/v1/issues/attachments/${crypto.randomUUID()})`,
    ].join("\n");
    expect(yield* read(data.issueId, good, true)).toMatchObject([
      { mediaId: data.image, kind: "image", url: `/api/v1/issues/media/${data.image}` },
      { mediaId: data.file, kind: "file", url: `/api/v1/issues/attachments/${data.file}` },
    ]);
    for (const bad of [
      `![Wrong kind](nett-media:${data.file})`,
      `![Wrong kind](subspace-media:${data.file})`,
      `![Different issue](subspace-media:${data.elsewhere})`,
      `[Pending](nett-media:${data.pending})`,
      `[Another issue](nett-media:${data.elsewhere})`,
    ]) {
      expect((yield* read(data.issueId, `${good}\n${bad}`)).map(({ mediaId }) => mediaId)).toEqual([
        data.image,
        data.file,
      ]);
      expect(yield* Effect.flip(read(data.issueId, `${good}\n${bad}`, true))).toMatchObject({
        status: 400,
      });
    }
    const many = Array.from(
      { length: 101 },
      (_, index) =>
        `/api/v1/issues/attachments/00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    ).join(" ");
    expect(yield* Effect.flip(read(data.issueId, many))).toMatchObject({
      status: 400,
      detail: "Use at most 100 managed files per message.",
    });
  });
}

test("the limit of files is for one comment, not for a page of them", () => {
  const upload = fixture().uploads[1]! as typeof postgres.uploads.$inferSelect;
  const named = [0, 100].map((first) =>
    Array.from({ length: 51 }, (_, index) => `00000000-0000-4000-8000-${first + index + 1e11}`),
  );
  const files = Effect.runSync(
    localMediaWith(
      (ids) => Effect.succeed(ids.map((id) => ({ ...upload, id }))),
      named.map((ids) => ids.map((id) => `[File](subspace-media:${id})`).join(" ")),
    ),
  );
  expect(files.map((found) => found.map(({ mediaId }) => mediaId))).toEqual(named);
});

type RemovalIssue = {
  id: string;
  organisationId: string;
  description: string | null;
  archivedAt: Date | null;
};

function verifyRemoval(
  data: ReturnType<typeof fixture>,
  read: (
    issue: RemovalIssue,
    ids: readonly string[],
  ) => Effect.Effect<(id: string) => string, unknown>,
) {
  return Effect.gen(function* () {
    const issue = {
      id: data.issueId,
      organisationId: data.organisation.id,
      description: `> /API/V1/ISSUES/ATTACHMENTS/${data.image.toUpperCase()}\n> nett-media:${data.elsewhere}`,
      archivedAt: null,
    };
    const ids = [data.image, data.file, data.historical, data.unlinked, data.elsewhere];
    const removal = yield* read(issue, ids);
    expect(ids.map(removal)).toEqual(["linked", "linked", "linked", "available", "available"]);
    expect((yield* read({ ...issue, archivedAt: new Date() }, ids))(data.unlinked)).toBe(
      "archived",
    );
    expect((yield* read(issue, []))(data.image)).toBe("available");
  });
}

test("SQLite resolves managed media and guards linked attachments", () =>
  withSqlite((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        const data = fixture();
        yield* tx.insert(sqlite.organisations).values(data.organisation);
        const [member] = yield* tx.insert(sqlite.users).values(data.member).returning();
        yield* tx.insert(sqlite.projects).values(data.project);
        yield* tx
          .insert(sqlite.states)
          .values({ ...data.state, ...workflowStateNameValues(data.state) });
        yield* tx
          .insert(sqlite.issues)
          .values(data.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
        yield* tx.insert(sqlite.uploads).values(data.uploads);
        yield* verify(data, (id, body, lock) => localMediaSqlite(tx, member!, id, body, lock));
        yield* tx.insert(sqlite.comments).values(data.comments);
        yield* insertIssueDocumentsSqlite(tx, data.document);
        yield* tx.insert(sqlite.documentRevisions).values(data.revisions);
        yield* verifyRemoval(data, (issue, ids) => mediaRemovalSqlite(tx, issue, ids));
        const removal = yield* mediaRemovalSqlite(
          tx,
          {
            id: data.issueId,
            organisationId: data.organisation.id,
            description: `/APİ/V1/İSSUES/MEDİA/${data.image.toUpperCase()}`,
            archivedAt: null,
          },
          [data.image],
        );
        expect(removal(data.image)).toBe("linked");
      }),
    ),
  ));

describe.skipIf(!testDatabase)("PostgreSQL issue media references", () => {
  test("preserves managed media validation and attachment removal guards", async () => {
    const database = await isolatedDatabase("issue_media_refs");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisation);
          const [member] = yield* db.insert(postgres.users).values(data.member).returning();
          yield* db.insert(postgres.projects).values(data.project);
          yield* db.insert(postgres.states).values(data.state);
          yield* db.insert(postgres.issues).values(data.issues);
          yield* db.insert(postgres.uploads).values(data.uploads);
          yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* verify(data, (id, body, lock) => localMedia(tx, member!, id, body, lock));
              yield* tx.insert(postgres.comments).values(data.comments);
              yield* insertIssueDocumentsPostgres(tx, data.document);
              yield* tx.insert(postgres.documentRevisions).values(data.revisions);
              yield* verifyRemoval(data, (issue, ids) => mediaRemoval(tx, issue, ids));
            }),
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
