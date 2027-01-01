import { type Effect, Schema, Struct } from "effect";
import {
  DeleteDocumentComment,
  EditDocumentComment,
  NewDocumentComment,
  ResolveDocumentComment,
} from "./document-comments";
import { onBehalfMarker, tool } from "./mcp-tool";
import { withStore } from "./project-documents/records";
import {
  changeDocumentCommentWith,
  createDocumentCommentWith,
  listDocumentCommentsWith,
} from "./stores/documents/comments";
import { PageQuery, Ref, Uuid } from "./validation";

const document = { document: Ref };
const comment = { ...document, commentId: Uuid };
const commentReceipt = {
  receipt: (comment: Effect.Success<ReturnType<typeof changeDocumentCommentWith>>) =>
    Struct.pick(comment, [
      "id",
      "documentId",
      "parentCommentId",
      "version",
      "deletedAt",
      "resolved",
    ]),
};

export const documentCommentTools = {
  subspace_list_document_comments: tool(
    "List the root comments on a project or initiative document, by UUID, oldest first. Pass rootId to list the replies to one of them. A comment on a passage has the quoted text and its revision in passage.",
    true,
    Schema.Struct({ ...document, ...PageQuery, rootId: Schema.optional(Uuid) }),
    (member, { document, rootId, ...query }) =>
      withStore((store) => listDocumentCommentsWith(store, member, document, query, rootId)),
  ),
  subspace_create_document_comment: tool(
    `Comment on a project or initiative document, by UUID, when a person needs to read or act on it, or reply to a root comment with parentCommentId. To comment on a passage, pass its revisionNumber and the exact Markdown as quote, with some of the text before and after it when the same words appear twice. Commenting makes you follow the document unless you chose not to follow it. As a person's local agent, start the body with ${onBehalfMarker}.`,
    false,
    Schema.Struct({ ...document, ...NewDocumentComment.fields }),
    (member, { document, ...input }) =>
      withStore((store) => createDocumentCommentWith(store, member, document, input)),
    commentReceipt,
  ),
  subspace_edit_document_comment: tool(
    "Edit a comment that you wrote on a project or initiative document. Its passage stays as it is.",
    false,
    Schema.Struct({ ...comment, ...EditDocumentComment.fields }),
    (member, { document, commentId, ...input }) =>
      withStore((store) =>
        changeDocumentCommentWith(store, member, document, commentId, { action: "edit", ...input }),
      ),
    commentReceipt,
  ),
  subspace_delete_document_comment: tool(
    "Delete a comment on a project or initiative document while retaining its thread.",
    false,
    Schema.Struct({ ...comment, ...DeleteDocumentComment.fields }),
    (member, { document, commentId, ...input }) =>
      withStore((store) =>
        changeDocumentCommentWith(store, member, document, commentId, {
          action: "remove",
          ...input,
        }),
      ),
    commentReceipt,
  ),
  subspace_set_document_comment_resolution: tool(
    "Resolve or reopen a root comment on a project or initiative document.",
    false,
    Schema.Struct({ ...document, rootId: Uuid, ...ResolveDocumentComment.fields }),
    (member, { document, rootId, ...input }) =>
      withStore((store) =>
        changeDocumentCommentWith(store, member, document, rootId, { action: "resolve", ...input }),
      ),
    commentReceipt,
  ),
};
