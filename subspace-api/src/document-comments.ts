import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, type HttpApiBuilder } from "effect/http-api";
import { Version } from "./initiative-contract";
import { CommentInput, IssueSubscriptionState, Mention } from "./issue-contract";
import { BearerAuth, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors as error } from "./problems";
import { runDocumentRequest as run } from "./project-documents/records";
import { Person } from "./projects";
import {
  changeDocumentCommentWith,
  chooseDocumentSubscriptionWith,
  createDocumentCommentWith,
  getDocumentCommentWith,
  listDocumentCommentsWith,
} from "./stores/documents/comments";
import {
  PageQuery,
  pageOf,
  Paragraph,
  passageContextLength,
  Ref,
  Timestamp,
  Uuid,
} from "./validation";

const { body, parentCommentId } = CommentInput.fields;

/** A passage of a document's Markdown source, with the text on both sides that tells it apart. */
export const Passage = Schema.Struct({
  revisionNumber: Version,
  quote: Schema.String,
  before: Schema.String,
  after: Schema.String,
}).annotate({ identifier: "DocumentPassage" });
export type Passage = typeof Passage.Type;
export const PassageInput = Schema.Struct({
  revisionNumber: Version,
  quote: Paragraph(10_000).check(
    Schema.isPattern(/\S/u),
    Schema.makeFilter((value) => value.isWellFormed(), { expected: "whole characters" }),
  ),
  before: Schema.optionalKey(Paragraph(passageContextLength)),
  after: Schema.optionalKey(Paragraph(passageContextLength)),
});

export const DocumentComment = Schema.Struct({
  id: Uuid,
  documentId: Uuid,
  parentCommentId: Schema.NullOr(Uuid),
  passage: Schema.NullOr(Passage),
  body: Schema.String,
  version: Version,
  actualAuthor: Person,
  createdAt: Timestamp,
  editedAt: Schema.NullOr(Timestamp),
  deletedAt: Schema.NullOr(Timestamp),
  resolved: Schema.Boolean,
  resolvedBy: Schema.NullOr(Person),
  resolvedAt: Schema.NullOr(Timestamp),
  replyCount: Schema.Int,
  hasReplies: Schema.Boolean,
  mentions: Schema.Array(Mention),
}).annotate({ identifier: "DocumentComment" });

const version = { version: Schema.optional(Version) };
export const NewDocumentComment = Schema.Struct({
  body,
  parentCommentId,
  passage: Schema.optional(Schema.NullOr(PassageInput)),
});
export const EditDocumentComment = Schema.Struct({ body, ...version });
export const DeleteDocumentComment = Schema.Struct(version);
export const ResolveDocumentComment = Schema.Struct({ resolved: Schema.Boolean, ...version });

const document = { reference: Ref };
const comment = { ...document, commentId: Uuid };
const comments = "/documents/:reference/comments";

export const documentCommentGroup = HttpApiGroup.make("documentComments")
  .add(
    HttpApiEndpoint.get("listDocumentComments", comments, {
      params: document,
      query: PageQuery,
      success: pageOf(DocumentComment),
      error,
    }),
    HttpApiEndpoint.post("createDocumentComment", comments, {
      params: document,
      payload: NewDocumentComment,
      success: DocumentComment.pipe(HttpApiSchema.status(201)),
      error,
    }),
    HttpApiEndpoint.get("listDocumentCommentReplies", `${comments}/:commentId/replies`, {
      params: comment,
      query: PageQuery,
      success: pageOf(DocumentComment),
      error,
    }),
    HttpApiEndpoint.get("getDocumentComment", `${comments}/:commentId`, {
      params: comment,
      success: DocumentComment,
      error,
    }),
    HttpApiEndpoint.put("editDocumentComment", `${comments}/:commentId`, {
      params: comment,
      payload: EditDocumentComment,
      success: DocumentComment,
      error,
    }),
    HttpApiEndpoint.post("deleteDocumentComment", `${comments}/:commentId/delete`, {
      params: comment,
      payload: DeleteDocumentComment,
      success: DocumentComment,
      error,
    }),
    HttpApiEndpoint.put("resolveDocumentComment", `${comments}/:commentId/resolution`, {
      params: comment,
      payload: ResolveDocumentComment,
      success: DocumentComment,
      error,
    }),
    HttpApiEndpoint.put("subscribeToDocument", "/documents/:reference/subscription", {
      params: document,
      payload: Schema.Struct({ subscribed: Schema.Boolean }),
      success: Schema.Struct({ documentId: Uuid, ...IssueSubscriptionState.fields }),
      error,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const documentCommentHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof documentCommentGroup>,
) =>
  handles
    .handle("listDocumentComments", ({ params, query }) =>
      run((store, member) => listDocumentCommentsWith(store, member, params.reference, query)),
    )
    .handle("createDocumentComment", ({ params, payload }) =>
      run((store, member) => createDocumentCommentWith(store, member, params.reference, payload)),
    )
    .handle("listDocumentCommentReplies", ({ params, query }) =>
      run((store, member) =>
        listDocumentCommentsWith(store, member, params.reference, query, params.commentId),
      ),
    )
    .handle("getDocumentComment", ({ params }) =>
      run((store, member) =>
        getDocumentCommentWith(store, member, params.reference, params.commentId),
      ),
    )
    .handle("editDocumentComment", ({ params, payload }) =>
      run((store, member) =>
        changeDocumentCommentWith(store, member, params.reference, params.commentId, {
          action: "edit",
          ...payload,
        }),
      ),
    )
    .handle("deleteDocumentComment", ({ params, payload }) =>
      run((store, member) =>
        changeDocumentCommentWith(store, member, params.reference, params.commentId, {
          action: "remove",
          ...payload,
        }),
      ),
    )
    .handle("resolveDocumentComment", ({ params, payload }) =>
      run((store, member) =>
        changeDocumentCommentWith(store, member, params.reference, params.commentId, {
          action: "resolve",
          ...payload,
        }),
      ),
    )
    .handle("subscribeToDocument", ({ params, payload }) =>
      run((store, member) =>
        chooseDocumentSubscriptionWith(store, member, params.reference, payload.subscribed),
      ),
    );
