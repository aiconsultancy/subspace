import { Effect } from "effect";
import {
  HttpApi,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  type HttpApiBuilder,
} from "effect/http-api";
import { withDocumentReads, withDocumentWrites } from "./documents";
import {
  IssueDocument,
  IssueDocumentList,
  IssueDocumentQuery,
  IssueDocumentReviewList,
  IssueDocumentReviewQuery,
  IssueDocumentRevision,
  IssueDocumentRevisionList,
  NewIssueDocument,
  SavedIssueDocument,
  UpdateIssueDocument,
} from "./issue-documents/schemas";
import { CurrentMember, type Member } from "./identity";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { withReviewReads } from "./reviews";
import type { DocumentReadStore } from "./stores/document-reads/contract";
import {
  issueDocumentRevisionsWith,
  issueDocumentRevisionWith,
  issueDocumentWith,
  listIssueDocumentsWith,
} from "./stores/document-reads/documents";
import type { DocumentWriteStore } from "./stores/issue-document-writes/contract";
import {
  createIssueDocumentWith,
  updateIssueDocumentWith,
} from "./stores/issue-document-writes/edits";
import { listDocumentReviewsWith } from "./stores/model-reviews/document-reviews";
import { PageQuery, Ref, Uuid } from "./validation";

const documents = "/issues/:reference/issue-documents";
const issue = { reference: Ref };
const document = `${documents}/:documentId` as const;
const params = { ...issue, documentId: Uuid };

/**
 * An issue's documents, in the shape that project and initiative documents have. The routes in the
 * `documents` group (documents.ts) read and write the same documents through the same rules.
 */
export const issueDocumentGroup = HttpApiGroup.make("issueDocuments")
  .add(
    HttpApiEndpoint.get("list", documents, {
      params: issue,
      query: IssueDocumentQuery,
      success: IssueDocumentList,
      error,
    }),
    HttpApiEndpoint.post("create", documents, {
      params: issue,
      payload: NewIssueDocument,
      success: SavedIssueDocument.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.get("document", document, { params, success: IssueDocument, error }),
    HttpApiEndpoint.put("update", document, {
      params,
      payload: UpdateIssueDocument,
      success: SavedIssueDocument,
      error,
    }).annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.get("revisions", `${document}/revisions`, {
      params,
      query: PageQuery,
      success: IssueDocumentRevisionList,
      error,
    }),
    HttpApiEndpoint.get("revision", `${document}/revisions/:revisionId`, {
      params: { ...params, revisionId: Uuid },
      success: IssueDocumentRevision,
      error,
    }),
    HttpApiEndpoint.get("reviews", `${document}/reviews`, {
      params,
      query: IssueDocumentReviewQuery,
      success: IssueDocumentReviewList,
      error,
    }),
  )
  .annotate(HttpApi.QueryParseOptions, { onExcessProperty: "error" })
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

const read = <A, E, R>(use: (store: DocumentReadStore, member: Member) => Effect.Effect<A, E, R>) =>
  handleDb(
    Effect.flatMap(CurrentMember, (member) =>
      withDocumentReads(member, (store) => use(store, member)),
    ),
  );
const write = <A, E, R>(
  use: (store: DocumentWriteStore, member: Member) => Effect.Effect<A, E, R>,
) =>
  handleDb(
    Effect.flatMap(CurrentMember, (member) =>
      withDocumentWrites(member, (store) => use(store, member)),
    ),
  );

export const issueDocumentHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof issueDocumentGroup>,
) =>
  handles
    .handle("list", ({ params, query }) =>
      read((store, member) => listIssueDocumentsWith(store, member, params.reference, query)),
    )
    .handle("create", ({ params, payload }) =>
      write((store, member) => createIssueDocumentWith(store, member, params.reference, payload)),
    )
    .handle("document", ({ params }) =>
      read((store) => issueDocumentWith(store, params.reference, params.documentId)),
    )
    .handle("update", ({ params, payload }) =>
      write((store, member) =>
        updateIssueDocumentWith(store, member, params.reference, params.documentId, payload),
      ),
    )
    .handle("revisions", ({ params, query }) =>
      read((store, member) =>
        issueDocumentRevisionsWith(store, member, params.reference, params.documentId, query),
      ),
    )
    .handle("revision", ({ params }) =>
      read((store) =>
        issueDocumentRevisionWith(store, params.reference, params.documentId, params.revisionId),
      ),
    )
    .handle("reviews", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          withReviewReads(member, (store) =>
            listDocumentReviewsWith(store, member, params.reference, params.documentId, query),
          ),
        ),
      ),
    );
