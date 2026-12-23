import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { sqliteReadSnapshot } from "./db/sqlite";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { readableProjectIds } from "./initiative-policy";
import { lockInitiativeWrites } from "./organisation-lock";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { Person } from "./projects";
import { reviewKinds } from "./schema";
import {
  RevisionApprovalEvidence,
  revisionApprovalEvidenceWith,
} from "./stores/document-approval-evidence/policy";
import {
  RevisionApprovalStatus,
  revisionApprovalStatusWith,
} from "./stores/document-approval-evidence/status";
import type { approvalCandidatesWith } from "./stores/approval-approvers/policy";
import { approvalCandidatesPostgres } from "./stores/approval-approvers/postgres";
import { approvalCandidatesSqlite } from "./stores/approval-approvers/sqlite";
import { humanApprovalStorePostgres } from "./stores/human-approvals/postgres";
import { humanApprovalReadsSqlite } from "./stores/human-approvals/sqlite";
import { approvalEvidenceReads } from "./stores/document-approval-evidence/queries";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "./stores/initiative-access/sqlite";
import type { DocumentReadStore } from "./stores/document-reads/contract";
import {
  docDto,
  listDocumentsWith,
  listProjectIssueDocumentsWith,
  listRevisionsWith,
  requireDocument,
  requireRevision,
} from "./stores/document-reads/policy";
import { documentReadStorePostgres } from "./stores/document-reads/postgres";
import { documentReadStoreSqlite } from "./stores/document-reads/sqlite";
import {
  changeDocumentWith,
  createDocumentWith,
  issueDocumentEditRefusal,
} from "./stores/issue-document-writes/policy";
import { documentWritesPostgres } from "./stores/issue-document-writes/postgres";
import { changeDocumentSqlite, createDocumentSqlite } from "./stores/issue-document-writes/sqlite";
import {
  DocumentContent,
  Line,
  NullableString,
  PageQuery,
  pageOf,
  Paragraph,
  Ref,
  Timestamp,
  Uuid,
} from "./validation";

export const ReviewKind = Schema.Literals(reviewKinds);
const RevisionBody = {
  title: Line(200),
  content: DocumentContent,
  note: Schema.optional(Schema.NullOr(Paragraph(2000))),
};
export const CreateDocument = Schema.Struct({
  type: ReviewKind,
  subtype: Schema.optional(Schema.NullOr(Line(120))),
  documentTypeId: Schema.optional(Uuid),
  ...RevisionBody,
});
export const EditDocument = Schema.Struct({
  baseRevision: Version,
  title: Schema.optional(RevisionBody.title),
  content: Schema.optional(RevisionBody.content),
  note: RevisionBody.note,
});
const Metadata = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  reference: Ref,
  type: ReviewKind,
  subtype: NullableString,
  documentTypeId: Schema.NullOr(Uuid),
  title: Line(200),
  revision: Version,
  authorUserId: Uuid,
  author: Person,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  archived: Schema.Boolean,
  archivedAt: Schema.NullOr(Timestamp),
});
const Document = Schema.Struct({ ...Metadata.fields, content: Schema.String });
const RevisionMetadata = Schema.Struct({
  number: Version,
  title: Line(200),
  authorUserId: Uuid,
  author: Person,
  createdAt: Timestamp,
  note: NullableString,
});
const Revision = Schema.Struct({ ...RevisionMetadata.fields, content: Schema.String });
export const DocumentQuery = Schema.Struct({
  ...PageQuery,
  type: Schema.optional(ReviewKind),
  includeArchived: Schema.optional(Schema.Boolean),
});

function withDocumentReads<A, E, R>(
  member: Member,
  use: (store: DocumentReadStore) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => use(documentReadStorePostgres(tx, member)), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(db.transaction((tx) => use(documentReadStoreSqlite(tx, member)))),
  });
}

export function readDocument(member: Member, reference: string) {
  return withDocumentReads(member, (store) => requireDocument(store, reference));
}

export function getDocument(member: Member, reference: string) {
  return Effect.map(readDocument(member, reference), docDto);
}

export function listDocuments(member: Member, reference: string, query: typeof DocumentQuery.Type) {
  return withDocumentReads(member, (store) =>
    listDocumentsWith(store, member.organisationId, reference, query),
  );
}

export function documentRevision(member: Member, id: string, revision: number) {
  return withDocumentReads(member, (store) => requireRevision(store, id, revision));
}

export function listDocumentRevisions(
  member: Member,
  reference: string,
  query: { limit?: number; cursor?: string },
) {
  return withDocumentReads(member, (store) =>
    listRevisionsWith(store, member.organisationId, reference, query),
  );
}

export function listRevisionApprovalEvidence(
  member: Member,
  reference: string,
  number: number,
  query: { readonly limit?: number; readonly cursor?: string },
) {
  return withApprovalReads(member, (docs, reads) =>
    revisionApprovalEvidenceWith(docs, reads, member, reference, number, query),
  );
}

export function revisionApprovalStatus(member: Member, reference: string, number: number) {
  return withApprovalReads(member, (docs, reads, approvals, candidates) =>
    revisionApprovalStatusWith(docs, reads, approvals, candidates, reference, number),
  );
}

function withApprovalReads<A, E, R>(
  member: Member,
  use: (
    docs: DocumentReadStore,
    reads: ReturnType<typeof approvalEvidenceReads>,
    approvals: ReturnType<typeof humanApprovalReadsSqlite>,
    candidates: (
      initiativeId: string | null,
      projectId: string,
    ) => ReturnType<typeof approvalCandidatesWith>,
  ) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* postgresInitiativeAuthorisation(tx).scoped(member);
            return yield* use(
              documentReadStorePostgres(tx, member),
              approvalEvidenceReads(
                (statement) => tx.execute(statement, "objects"),
                member.organisationId,
                policy ? readableProjectIds(member, policy) : undefined,
              ),
              humanApprovalStorePostgres(tx, member),
              (initiativeId, projectId) =>
                approvalCandidatesPostgres(tx, member, initiativeId, undefined, projectId),
            );
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
            return yield* use(
              documentReadStoreSqlite(tx, member),
              approvalEvidenceReads(
                (statement) => tx.all(statement),
                member.organisationId,
                policy ? readableProjectIdsSqlite(member, policy) : undefined,
              ),
              humanApprovalReadsSqlite(tx, member),
              (initiativeId, projectId) =>
                approvalCandidatesSqlite(tx, member, initiativeId, undefined, projectId),
            );
          }),
        ),
      ),
  });
}

export function createDocument(
  member: Member,
  reference: string,
  input: typeof CreateDocument.Type,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          return yield* createDocumentWith(
            documentWritesPostgres(tx, member),
            member,
            reference,
            input,
          );
        }),
      ),
    sqlite: (activity) => createDocumentSqlite(activity, member, reference, input),
  });
}

export function changeDocument(
  member: Member,
  reference: string,
  change: typeof EditDocument.Type | boolean,
) {
  const refusal = issueDocumentEditRefusal(member);
  if (refusal) return Effect.fail(refusal);

  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          return yield* changeDocumentWith(
            documentWritesPostgres(tx, member),
            member,
            reference,
            change,
          );
        }),
      ),
    sqlite: (activity) => changeDocumentSqlite(activity, member, reference, change),
  });
}

const params = { reference: Ref };
export const documentGroup = HttpApiGroup.make("documents")
  .add(
    HttpApiEndpoint.get("projectIssues", "/projects/:reference/issue-documents", {
      params,
      query: { ...PageQuery, q: Schema.optional(Line(200)) },
      success: pageOf(Schema.Struct({ ...Metadata.fields, issueReference: Ref })),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("list", "/issues/:reference/documents", {
      params,
      query: DocumentQuery,
      success: pageOf(Metadata),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("create", "/issues/:reference/documents", {
      params,
      payload: CreateDocument,
      success: Document.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("document", "/documents/:reference", {
      params,
      success: Document,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("edit", "/documents/:reference", {
      params,
      payload: EditDocument,
      success: Document,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("archive", "/documents/:reference/archive", {
      params,
      success: Document,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("restore", "/documents/:reference/unarchive", {
      params,
      success: Document,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("revisions", "/documents/:reference/revisions", {
      params,
      query: PageQuery,
      success: pageOf(RevisionMetadata),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("revision", "/documents/:reference/revisions/:number", {
      params: { ...params, number: Version },
      success: Revision,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get(
      "revisionApprovalStatus",
      "/documents/:reference/revisions/:number/human-approval-status",
      {
        params: { ...params, number: Version },
        success: RevisionApprovalStatus,
        error: endpointErrors,
      },
    ),
    HttpApiEndpoint.get(
      "revisionApprovalEvidence",
      "/documents/:reference/revisions/:number/human-approval-evidence",
      {
        params: { ...params, number: Version },
        query: PageQuery,
        success: RevisionApprovalEvidence,
        error: endpointErrors,
      },
    ),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const documentHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof documentGroup>,
) =>
  handlers
    .handle("projectIssues", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          withDocumentReads(member, (store) =>
            listProjectIssueDocumentsWith(store, member.organisationId, params.reference, query),
          ),
        ),
      ),
    )
    .handle("list", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listDocuments(member, params.reference, query)),
      ),
    )
    .handle("create", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          createDocument(member, params.reference, payload),
        ),
      ),
    )
    .handle("document", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => getDocument(member, params.reference))),
    )
    .handle("edit", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeDocument(member, params.reference, payload),
        ),
      ),
    )
    .handle("archive", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDocument(member, params.reference, true)),
      ),
    )
    .handle("restore", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => changeDocument(member, params.reference, false)),
      ),
    )
    .handle("revisions", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listDocumentRevisions(member, params.reference, query),
        ),
      ),
    )
    .handle("revisionApprovalStatus", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          revisionApprovalStatus(member, params.reference, params.number),
        ),
      ),
    )
    .handle("revisionApprovalEvidence", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listRevisionApprovalEvidence(member, params.reference, params.number, query),
        ),
      ),
    )
    .handle("revision", ({ params }) =>
      handleDb(
        Effect.gen(function* () {
          const member = yield* CurrentMember;
          const { doc } = yield* readDocument(member, params.reference);
          return yield* documentRevision(member, doc.id, params.number);
        }),
      ),
    );
