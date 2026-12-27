import { Schema } from "effect";
import { HttpApiSchema } from "effect/http-api";
import { chatTypes, fileTypes, imageTypes, issueFileTypes } from "./file-validation";
import { OptionalRelay, RelayedCrew } from "./crew";
import { Person } from "./projects";
import {
  chatUploadReferencePrefix,
  projectAttachmentReferencePrefix,
  shortReferencePattern,
} from "./short-reference";
import { largeUploadTools } from "./mcp-limits";
import { Line, PageQuery, Timestamp, Uuid } from "./validation";

export const ChatUploadId = Schema.String.check(
  Schema.isPattern(shortReferencePattern(chatUploadReferencePrefix)),
);
export const ChatUploadInput = Schema.Struct({
  uploadId: Uuid,
  fileName: Line(200),
  contentType: Schema.Literals(chatTypes),
  base64: Schema.String.check(
    Schema.isMinLength(4),
    Schema.isMaxLength(largeUploadTools.subspace_create_chat_upload.maxBase64Length),
  ),
});
const fields = {
  fileName: Line(200),
  contentType: Schema.String,
  sizeBytes: Schema.Int,
  sha256: Schema.String,
  url: Schema.String,
};
export const ChatUpload = Schema.Struct({
  id: Uuid,
  reference: ChatUploadId,
  ...fields,
  uploadedByUserId: Uuid,
  createdAt: Timestamp,
  expiresAt: Timestamp,
}).annotate({ identifier: "ChatUpload" });
export const Image = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  ...fields,
  markdownReference: Schema.optionalKey(Schema.String),
  uploadedBy: Person,
  createdAt: Timestamp,
  relayedCrew: Schema.NullOr(RelayedCrew),
}).annotate({ identifier: "Image" });
export const Attachment = Schema.Struct({
  mediaId: Uuid,
  relayedCrew: Schema.optionalKey(RelayedCrew),
  version: Schema.Int,
  kind: Schema.Literals(["file", "image"]),
  ...fields,
  markdownReference: Schema.optionalKey(Schema.String),
  expiresAt: Schema.Null,
  publicFileId: Schema.String,
  removal: Schema.optionalKey(Schema.Literals(["available", "linked", "archived"])),
}).annotate({ identifier: "Attachment" });
/** Shared MCP fields for issue and project files. Inline issue images have their own types and byte limit. */
export function attachmentFields(name: keyof typeof largeUploadTools) {
  return {
    relayedCrew: OptionalRelay,
    fileName: Line(200),
    contentType: Schema.Literals(
      name === "subspace_upload_issue_image" ? imageTypes : issueFileTypes,
    ),
    base64: Schema.String.check(
      Schema.isMinLength(4),
      Schema.isMaxLength(largeUploadTools[name].maxBase64Length),
    ),
  };
}

export type AttachmentInput = Schema.Struct.Type<ReturnType<typeof attachmentFields>>;

/** A project attachment's short reference, for example to paste into chat. */
export const ProjectAttachmentReference = Schema.String.check(
  Schema.isPattern(shortReferencePattern(projectAttachmentReferencePrefix)),
);
export const ProjectAttachment = Schema.Struct({
  id: Uuid,
  reference: ProjectAttachmentReference,
  projectId: Uuid,
  ...fields,
  uploadedBy: Person,
  createdAt: Timestamp,
  relayedCrew: Schema.optionalKey(RelayedCrew),
  removal: Schema.Literals(["available", "archived"]),
}).annotate({ identifier: "ProjectAttachment" });
export const ProjectAttachmentQuery = Schema.Struct({
  ...PageQuery,
  /** Only the files one person uploaded: their user UUID, or `me` for the caller. */
  uploadedBy: Schema.optional(Schema.Union([Uuid, Schema.Literal("me")])),
  /** Newest first unless `oldest`. */
  order: Schema.optional(Schema.Literals(["newest", "oldest"])),
});
export const ResolveInput = Schema.Struct({
  references: Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
});
const PullRequestCard = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  authorLogin: Schema.NullOr(Schema.String),
  state: Schema.Literals(["open", "closed", "merged"]),
  isDraft: Schema.Boolean,
  headBranch: Schema.String,
  baseBranch: Schema.String,
  review: Schema.NullOr(Schema.Literals(["approved", "changesRequested"])),
  githubUpdatedAt: Timestamp,
  lastObservedAt: Timestamp,
}).annotate({ identifier: "PullRequestCard" });

export const ReferenceCards = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        reference: Schema.String,
        kind: Schema.Literal("chatUpload"),
        status: Schema.Literals(["available", "expired", "missing"]),
        upload: Schema.NullOr(ChatUpload),
      }),
      Schema.Struct({
        reference: Schema.String,
        kind: Schema.Literal("pullRequest"),
        status: Schema.Literals(["available", "missing"]),
        pullRequest: Schema.NullOr(PullRequestCard),
      }),
    ]),
  ),
}).annotate({ identifier: "ReferenceCards" });
export const mediaBody = HttpApiSchema.StreamUint8Array({
  contentType: [...new Set([...chatTypes, ...imageTypes, ...fileTypes])],
});
