import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { sqliteReadSnapshot } from "./db/sqlite";
import { onBackend } from "./db/selected";
import {
  ArchiveDocumentQuery,
  CoreDocument,
  CoreRevision,
  CoreRevisionList,
  SaveDocument,
  SavedDocument,
} from "./core-documents/schemas";
import { documentFieldProblem } from "./core-documents/fields";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { readableProjectIds } from "./initiative-policy";
import { lockInitiativeWrites } from "./organisation-lock";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors, problem } from "./problems";
import { withStore } from "./project-documents/records";
import { Person } from "./projects";
import { reviewKinds } from "./schema";
import {
  RevisionApprovalEvidence,
  revisionApprovalEvidenceWith,
} from "./stores/document-approval-evidence/policy";
import {
  type CandidateLookup,
  RevisionApprovalStatus,
  revisionApprovalStatusWith,
} from "./stores/document-approval-evidence/status";
import type { HumanApprovalReads } from "./stores/human-approvals/contract";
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
import type { ProjectDocumentStore } from "./stores/documents/contract";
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
import type { DocumentWriteStore } from "./stores/issue-document-writes/contract";
import { documentWritesSqlite } from "./stores/issue-document-writes/sqlite";
import {
  documentRevisionsWith,
  documentRevisionWith,
  findDocument,
  foundDocumentDetail,
  isCoreDocumentWith,
} from "./stores/documents/documents";
import { archiveDocumentWith, saveDocumentWith } from "./stores/documents/edits";
import {
  DocumentContent,
  isUuid,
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

export function withDocumentReads<A, E, R>(
  member: Member,
  use: (store: DocumentReadStore) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.flatMap(postgresInitiativeAuthorisation(tx).scoped(member), (policy) =>
            use(documentReadStorePostgres(tx, member, policy)),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
            use(documentReadStoreSqlite(tx, member, policy)),
          ),
        ),
      ),
  });
}

export function readDocument(member: Member, reference: string) {
  return withDocumentReads(member, (store) => requireDocument(store, reference));
}

export function listDocuments(member: Member, reference: string, query: typeof DocumentQuery.Type) {
  return withDocumentReads(member, (store) =>
    listDocumentsWith(store, member.organisationId, reference, query),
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
    approvals: HumanApprovalReads,
    candidates: CandidateLookup,
  ) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* postgresInitiativeAuthorisation(tx).scoped(member);
            return yield* use(
              documentReadStorePostgres(tx, member, policy),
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
              documentReadStoreSqlite(tx, member, policy),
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

/** Holds the write lock for the whole change, and publishes its activity after the commit. */
export function withDocumentWrites<A, E, R>(
  member: Member,
  use: (store: DocumentWriteStore) => Effect.Effect<A, E, R>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(
          lockInitiativeWrites(tx, member.organisationId),
          use(documentWritesPostgres(tx, member)),
        ),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        use(documentWritesSqlite(tx, member, append, activity.publishAfterCommit)),
      ),
  });
}

export function createDocument(
  member: Member,
  reference: string,
  input: typeof CreateDocument.Type,
) {
  return withDocumentWrites(member, (store) => createDocumentWith(store, member, reference, input));
}

export function changeDocument(
  member: Member,
  reference: string,
  change: typeof EditDocument.Type | boolean,
  version?: number,
) {
  const refusal = issueDocumentEditRefusal(member);
  if (refusal) return Effect.fail(refusal);
  return withDocumentWrites(member, (store) =>
    changeDocumentWith(store, member, reference, change, version),
  );
}

/**
 * Issue documents and core documents, which belong to a project or an initiative, share the routes
 * and MCP tools below. The reference names one of them: a key is always an issue document's.
 */
function eitherDocument<A, E, R, B, E2, R2>(
  member: Member,
  reference: string,
  issue: Effect.Effect<A, E, R>,
  core: (store: ProjectDocumentStore) => Effect.Effect<B, E2, R2>,
) {
  return Effect.gen(function* () {
    const isCore =
      isUuid(reference) &&
      (yield* withStore((store) => isCoreDocumentWith(store, member, reference)));
    return isCore ? yield* withStore(core) : yield* issue;
  });
}
/** The request suits the other kind of document. */
const wrongKind = (detail = "The request contains invalid fields.") =>
  Effect.fail(problem(400, detail));

/** Looks for a core document first, then an issue document, in one snapshot. */
export const readAnyDocument = (member: Member, reference: string) =>
  withStore((store) =>
    store.reads(member, (reads) =>
      Effect.gen(function* () {
        const core = yield* findDocument(reads, reference);
        if (core) return yield* foundDocumentDetail(reads, core);
        return docDto(yield* requireDocument({ document: reads.issueDocument }, reference));
      }),
    ),
  );

export const saveAnyDocument = (
  member: Member,
  reference: string,
  input: typeof EditDocument.Type | typeof SaveDocument.Type,
) =>
  eitherDocument(
    member,
    reference,
    "baseRevision" in input
      ? changeDocument(member, reference, input)
      : Effect.andThen(
          readDocument(member, reference),
          wrongKind("This is an issue document. Save it with baseRevision."),
        ),
    (store) =>
      "baseRevision" in input
        ? wrongKind("This is a project or initiative document. Save it with its version.")
        : saveDocumentWith(store, member, reference, input),
  );

export const archiveAnyDocument = (
  member: Member,
  reference: string,
  archive: boolean,
  children?: typeof ArchiveDocumentQuery.Type.children,
  version?: number,
) =>
  eitherDocument(
    member,
    reference,
    children
      ? Effect.andThen(
          readDocument(member, reference),
          Effect.fail(documentFieldProblem("children", "Issue documents do not have child pages.")),
        )
      : changeDocument(member, reference, archive, version),
    (store) => archiveDocumentWith(store, member, reference, archive, children, version),
  );

export const listAnyDocumentRevisions = (
  member: Member,
  reference: string,
  query: { readonly limit?: number; readonly cursor?: string },
) =>
  eitherDocument(
    member,
    reference,
    withDocumentReads(member, (store) =>
      listRevisionsWith(store, member.organisationId, reference, query),
    ),
    (store) => documentRevisionsWith(store, member, reference, query),
  );

/** A revision by its number or, for a core document, its UUID. */
export const readAnyDocumentRevision = (
  member: Member,
  reference: string,
  revision: number | string,
) =>
  eitherDocument(
    member,
    reference,
    typeof revision === "number"
      ? withDocumentReads(member, (store) => requireRevision(store, reference, revision))
      : Effect.andThen(readDocument(member, reference), wrongKind()),
    (store) =>
      documentRevisionWith(
        store,
        member,
        reference,
        typeof revision === "number" ? { number: revision } : { id: revision },
      ),
  );

const params = { reference: Ref };
const EitherDocument = Schema.Union([Document, CoreDocument]);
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
      success: EitherDocument,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("edit", "/documents/:reference", {
      params,
      payload: Schema.Union([EditDocument, SaveDocument]),
      success: Schema.Union([Document, SavedDocument]),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("archive", "/documents/:reference/archive", {
      params,
      query: Schema.Struct({ ...ArchiveDocumentQuery.fields, version: Schema.optional(Version) }),
      success: EitherDocument,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("restore", "/documents/:reference/unarchive", {
      params,
      query: Schema.Struct({ version: Schema.optional(Version) }),
      success: EitherDocument,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("revisions", "/documents/:reference/revisions", {
      params,
      query: PageQuery,
      success: Schema.Union([pageOf(RevisionMetadata), CoreRevisionList]),
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("revision", "/documents/:reference/revisions/:number", {
      params: { ...params, number: Schema.Union([Version, Uuid]) },
      success: Schema.Union([Revision, CoreRevision]),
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
      handleDb(
        Effect.flatMap(CurrentMember, (member) => readAnyDocument(member, params.reference)),
      ),
    )
    .handle("edit", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          saveAnyDocument(member, params.reference, payload),
        ),
      ),
    )
    .handle("archive", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          archiveAnyDocument(member, params.reference, true, query.children, query.version),
        ),
      ),
    )
    .handle("restore", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          archiveAnyDocument(member, params.reference, false, undefined, query.version),
        ),
      ),
    )
    .handle("revisions", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listAnyDocumentRevisions(member, params.reference, query),
        ),
      ),
    )
    .handle("revision", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          readAnyDocumentRevision(member, params.reference, params.number),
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
    );
