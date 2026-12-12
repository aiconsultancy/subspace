import { Effect } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import {
  Comment,
  ArchiveComment,
  CommentLocation,
  EditComment,
  RemoveComment,
  ResolveComment,
} from "./issue-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { postgresIssueCommentStore } from "./stores/issue-comments/postgres";
import {
  type CommentChange,
  changeCommentWith,
  getCommentWith,
  locateCommentWith,
} from "./stores/issue-comments/policy";
import {
  changeCommentSqlite,
  getCommentSqlite,
  locateCommentSqlite,
} from "./stores/issue-comments/sqlite";
import { Ref, Uuid } from "./validation";

export function getComment(member: Member, reference: string, id: string) {
  return onBackend({
    postgres: (db) => getCommentWith(postgresIssueCommentStore(db, member), reference, id),
    sqlite: ({ db }) => getCommentSqlite(db, member, reference, id),
  });
}

export function locateComment(member: Member, id: string) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => locateCommentWith(postgresIssueCommentStore(tx, member), member, id), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) => locateCommentSqlite(db, member, id),
  });
}

export function changeComment(
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        changeCommentWith(postgresIssueCommentStore(tx, member), member, reference, id, change),
      ),
    sqlite: (activity) => changeCommentSqlite(activity, member, reference, id, change),
  });
}

const params = { reference: Ref, commentId: Uuid };
export const commentGroup = HttpApiGroup.make("comments")
  .add(
    HttpApiEndpoint.get("comment", "/issues/:reference/comments/:commentId", {
      params,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("editComment", "/issues/:reference/comments/:commentId", {
      params,
      payload: EditComment,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("removeComment", "/issues/:reference/comments/:commentId/delete", {
      params,
      payload: RemoveComment,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("resolveComment", "/issues/:reference/comments/:commentId/resolution", {
      params,
      payload: ResolveComment,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("archiveComment", "/issues/:reference/comments/:commentId", {
      params,
      payload: ArchiveComment,
      success: Comment,
      error: endpointErrors,
    }),
    HttpApiEndpoint.get("locateComment", "/issue-comments/:commentId/location", {
      params: { commentId: Uuid },
      success: CommentLocation,
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const commentHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof commentGroup>,
) =>
  handlers
    .handle("comment", ({ params }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          getComment(member, params.reference, params.commentId),
        ),
      ),
    )
    .handle("editComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeComment(member, params.reference, params.commentId, { ...payload, action: "edit" }),
        ),
      ),
    )
    .handle("removeComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeComment(member, params.reference, params.commentId, {
            ...payload,
            action: "remove",
          }),
        ),
      ),
    )
    .handle("resolveComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeComment(member, params.reference, params.commentId, {
            ...payload,
            action: "resolve",
          }),
        ),
      ),
    )
    .handle("archiveComment", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          changeComment(member, params.reference, params.commentId, {
            ...payload,
            action: "archive",
          }),
        ),
      ),
    )
    .handle("locateComment", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => locateComment(member, params.commentId))),
    );
