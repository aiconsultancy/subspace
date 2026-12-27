import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { Database, databaseLayer } from "../src/db";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as pg from "../src/schema";
import { Storage, uploadObjectKey } from "../src/storage";
import {
  readsPostgres,
  readsSqlite,
  ReviewEvidence,
  ReviewList,
} from "../src/stores/teams-reviews/reads";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const id = () => crypto.randomUUID();
const organisationId = id();
const projectId = id();
const scope = { organisationId, projectId };
const org = { id: organisationId, provider: "dev" as const, externalId: "designs" };
const user = {
  id: id(),
  organisationId,
  subject: "designer@example.com",
  displayName: "Sam",
  role: "admin" as const,
};
const state = {
  ...scope,
  id: id(),
  name: "Todo",
  type: "unstarted" as const,
  position: 1,
  isDefault: true,
};
const project = {
  id: projectId,
  organisationId,
  key: "WEB",
  name: "Website",
  leadId: user.id,
  createdByUserId: user.id,
  defaultStateId: state.id,
};
const issue = {
  ...scope,
  id: id(),
  number: 1,
  identifier: "WEB-1",
  title: "Login",
  summary: "Login form",
  stateId: state.id,
  createdById: user.id,
};
const other = { ...issue, id: id(), number: 2, identifier: "WEB-2" };
const issues = [issue, other];
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
function image(bytes: Buffer, extension: string, issueId = issue.id) {
  return {
    id: id(),
    organisationId,
    issueId,
    uploadedById: user.id,
    kind: "image" as const,
    state: "ready" as const,
    fileName: "design." + extension,
    contentType: "image/" + extension,
    sizeBytes: bytes.length,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  };
}
const first = image(png, "png");
const second = image(gif, "gif");
const foreign = image(png, "png", other.id);
const pending = { ...image(png, "png"), state: "pending" as const };
const files = [second, first, foreign, pending];
const embed = (file: { id: string }) => "![Design](nett-media:" + file.id + ")";
const content = [
  [embed(first), embed(second), embed(first)].join("\n"),
  "No preview",
  embed(first) + "\n" + embed(foreign),
  embed(pending),
  "\x60" + embed(first) + "\x60",
  Array.from({ length: 5 }, () => embed({ id: id() })).join("\n"),
  embed(first),
  embed(first),
  embed(first),
  embed(first),
];
const documents = content.map((_, n) => ({
  id: id(),
  organisationId,
  issueId: issue.id,
  originalProjectId: projectId,
  authorId: user.id,
  reference: "WEB-DOC-" + (n + 1),
  type: "design" as const,
  archivedAt: n === 6 ? new Date() : null,
}));
const revisions = documents.map((doc, n) => ({
  organisationId,
  documentId: doc.id,
  number: 1,
  title: "Login",
  authorId: user.id,
  content: content[n]!,
}));
const decisions = documents.map((doc, n) => ({
  ...scope,
  id: id(),
  identifier: "D-000" + String(n + 1).padStart(2, "0") + "-WEB",
  title: "Review",
  decision: "Approve login",
  recordedById: user.id,
  madeByType: "human" as const,
  decidedOn: "2026-01-01",
  createdAt: new Date(1_800_000_000_000 + n * 1000),
  version: 3,
  status: n === 7 ? ("accepted" as const) : ("proposed" as const),
  choices: {
    recommendedOptionId: "approve-design",
    options: [
      { id: "approve-design", label: "Approve" },
      { id: "request-changes", label: "Request changes" },
    ],
    designApproval: {
      issueId: issue.id,
      documentId: doc.id,
      documentRevision: n === 8 ? 2 : 1,
      documentReference: doc.reference,
    },
  },
}));
const links = decisions
  .slice(0, -1)
  .map((d) => ({ organisationId, decisionId: d.id, issueId: issue.id }));

function check(read: (target: typeof scope) => ReturnType<typeof readsPostgres>) {
  const bytes = new Map([
    [uploadObjectKey(first), png],
    [uploadObjectKey(second), gif],
  ]);
  const storage: typeof Storage.Service = {
    get: async (key) => bytes.get(key)!,
    range: async () => {
      throw new Error("unexpected range");
    },
    put: async () => {
      throw new Error("unexpected write");
    },
    delete: async () => {
      throw new Error("unexpected delete");
    },
  };
  return Effect.gen(function* () {
    const store = read(scope);
    const page = yield* store.list(0);
    expect(Schema.is(ReviewList)(page)).toBe(true);
    expect(page.nextOffset).toBe(4);
    const last = yield* store.list(4);
    expect(last.nextOffset).toBeNull();
    expect([...page.items, ...last.items].map((x) => x.decisionId)).toEqual(
      decisions.slice(0, 6).map((d) => d.id),
    );
    const decisionId = decisions[0]!.id;
    expect(page.items[0]).toEqual({
      projectId,
      decisionId,
      decisionVersion: 3,
      identifier: "D-00001-WEB",
      issue: "WEB-1",
      documentId: documents[0]!.id,
      document: "WEB-DOC-1",
      designRevision: 1,
    });
    const evidence = yield* store.evidence(decisionId, 3);
    expect(Schema.is(ReviewEvidence)(evidence)).toBe(true);
    expect(evidence).toEqual({
      screenshots: [
        { mime: "image/png", base64: png.toString("base64") },
        { mime: "image/gif", base64: gif.toString("base64") },
      ],
    });
    expect(yield* store.snapshot(decisionId, 3)).toEqual({
      ...evidence,
      documentId: documents[0]!.id,
      designRevision: 1,
    });
    for (const target of [
      { ...scope, organisationId: id() },
      { ...scope, projectId: id() },
    ]) {
      expect((yield* read(target).list(0)).items).toEqual([]);
      expect(yield* Effect.flip(read(target).evidence(decisionId, 3))).toMatchObject({
        status: 404,
      });
    }
    expect(yield* Effect.flip(store.evidence(decisionId, 2))).toMatchObject({ status: 404 });
    for (const decision of decisions.slice(1)) {
      expect(yield* Effect.flip(store.evidence(decision.id, 3))).toMatchObject({ status: 404 });
    }
    bytes.set(uploadObjectKey(first), Buffer.alloc(png.length));
    expect(yield* Effect.flip(store.evidence(decisionId, 3))).toMatchObject({ status: 503 });
  }).pipe(Effect.provideService(Storage, storage));
}

test("SQLite lists current decisions and serves only the exact design's ready images", () =>
  withSqlite((db) =>
    db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(sqlite.organisations).values(org);
        yield* tx.insert(sqlite.users).values(user);
        yield* tx.insert(sqlite.projects).values(project);
        yield* tx.insert(sqlite.states).values({ ...state, ...workflowStateNameValues(state) });
        yield* tx
          .insert(sqlite.issues)
          .values(issues.map((row) => ({ ...row, ...issueTextValues(row) })));
        yield* insertIssueDocumentsSqlite(tx, documents);
        yield* tx.insert(sqlite.documentRevisions).values(revisions);
        yield* tx
          .insert(sqlite.decisions)
          .values(decisions.map((row) => ({ ...row, ...decisionTextValues(row) })));
        yield* tx.insert(sqlite.decisionIssues).values(links);
        yield* tx.insert(sqlite.uploads).values(files);
        yield* check((scope) => readsSqlite(tx, scope));
      }),
    ),
  ));
test.skipIf(!testDatabase)(
  "PostgreSQL lists current decisions and serves only the exact design's ready images",
  async () => {
    const fixture = await isolatedDatabase("teams_reviews");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.insert(pg.organisations).values(org);
              yield* tx.insert(pg.users).values(user);
              yield* tx.insert(pg.projects).values(project);
              yield* tx.insert(pg.states).values(state);
              yield* tx.insert(pg.issues).values(issues);
              yield* insertIssueDocumentsPostgres(tx, documents);
              yield* tx.insert(pg.documentRevisions).values(revisions);
              yield* tx.insert(pg.decisions).values(decisions);
              yield* tx.insert(pg.decisionIssues).values(links);
              yield* tx.insert(pg.uploads).values(files);
              yield* check((scope) => readsPostgres(tx, scope));
            }),
          ),
        ).pipe(Effect.provide(databaseLayer(fixture.url, 4))),
      );
    } finally {
      await fixture.drop();
    }
  },
);
