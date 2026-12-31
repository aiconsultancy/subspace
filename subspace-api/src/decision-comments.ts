import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { discussionKinds } from "./comment-kinds";
import { DecisionMember } from "./decision-answer-contract";
import { DecisionRef } from "./decisions";
import { CurrentMember } from "./identity";
import { Version } from "./initiative-contract";
import { CommentInput, Mention } from "./issue-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { ServiceAccess } from "./service-access";
import {
  changeDecisionComment,
  createDecisionComment,
  getDecisionComment,
  listDecisionComments,
} from "./stores/decision-comments/store";
import { PageQuery, pageOf, Timestamp, Uuid } from "./validation";

export const DecisionCommentInput = Schema.Struct({
  needsAttention: CommentInput.fields.needsAttention,
  body: CommentInput.fields.body,
  parentCommentId: CommentInput.fields.parentCommentId,
});
export const DecisionComment = Schema.Struct({
  kind: Schema.Literals(discussionKinds),
  needsAttention: Schema.Boolean,
  id: Uuid,
  decisionId: Uuid,
  parentCommentId: Schema.NullOr(Uuid),
  authorUserId: Uuid,
  author: DecisionMember,
  body: Schema.String,
  version: Version,
  createdAt: Timestamp,
  editedAt: Schema.NullOr(Timestamp),
  deletedAt: Schema.NullOr(Timestamp),
  replyCount: Schema.Int,
  mentions: Schema.Array(Mention),
}).annotate({ identifier: "DecisionComment" });

const decision = { id: DecisionRef };
const comment = { ...decision, commentId: Uuid };
const version = { version: Version };

export const decisionCommentGroup = HttpApiGroup.make("decisionComments")
  .add(
    HttpApiEndpoint.get("listDecisionComments", "/decisions/:id/comments", {
      params: decision,
      query: PageQuery,
      success: pageOf(DecisionComment),
      error: endpointErrors,
    }).annotate(ServiceAccess, true),
    HttpApiEndpoint.get("listDecisionCommentReplies", "/decisions/:id/comments/:root/replies", {
      params: { ...decision, root: Uuid },
      query: PageQuery,
      success: pageOf(DecisionComment),
      error: endpointErrors,
    }).annotate(ServiceAccess, true),
    HttpApiEndpoint.post("createDecisionComment", "/decisions/:id/comments", {
      params: decision,
      payload: DecisionCommentInput,
      success: DecisionComment.pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }).annotate(ServiceAccess, true),
    HttpApiEndpoint.get("getDecisionComment", "/decisions/:id/comments/:commentId", {
      params: comment,
      success: DecisionComment,
      error: endpointErrors,
    }).annotate(ServiceAccess, true),
    HttpApiEndpoint.put("editDecisionComment", "/decisions/:id/comments/:commentId", {
      params: comment,
      payload: Schema.Struct({
        ...version,
        body: CommentInput.fields.body,
        needsAttention: CommentInput.fields.needsAttention,
      }),
      success: DecisionComment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("deleteDecisionComment", "/decisions/:id/comments/:commentId/delete", {
      params: comment,
      payload: Schema.Struct(version),
      success: DecisionComment,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const decisionCommentHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<
    typeof decisionCommentGroup
  >,
) =>
  handlers
    .handle("listDecisionComments", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) => listDecisionComments(member, params.id, query)),
      ),
    )
    .handle("listDecisionCommentReplies", ({ params, query }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          listDecisionComments(member, params.id, query, params.root),
        ),
      ),
    )
    .handle("createDecisionComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          createDecisionComment(member, params.id, payload),
        ),
      ),
    )
    .handle("getDecisionComment", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getDecisionComment(member, params.id, params.commentId),
        ),
      ),
    )
    .handle("editDecisionComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeDecisionComment(member, params.id, params.commentId, {
            action: "edit",
            ...payload,
          }),
        ),
      ),
    )
    .handle("deleteDecisionComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeDecisionComment(member, params.id, params.commentId, {
            action: "remove",
            ...payload,
          }),
        ),
      ),
    );
