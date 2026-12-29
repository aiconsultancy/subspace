import { maxChatBytes, maxImageBytes, maxIssueBytes } from "./file-validation";

/** Covers the entire request, except the designated upload or document string. */
export const maxMcpRequestBytes = 256_000;

const maxChatBase64 = 4 * Math.ceil(maxChatBytes / 3);
const maxAttachmentRequestBytes = 14_000_000;
const fileLimits = {
  maxBase64Length: 4 * Math.ceil(maxIssueBytes / 3),
  maxRequestBytes: maxAttachmentRequestBytes,
} as const;

/** The only tools whose base64 field can exceed the normal request budget. */
export const largeUploadTools = {
  subspace_create_chat_upload: {
    maxBase64Length: maxChatBase64,
    maxRequestBytes: maxChatBase64 + maxMcpRequestBytes,
  },
  subspace_create_project_attachment: fileLimits,
  subspace_import_teams_attachment: fileLimits,
  subspace_create_attachment: fileLimits,
  subspace_upload_issue_image: {
    maxBase64Length: 4 * Math.ceil(maxImageBytes / 3),
    maxRequestBytes: maxAttachmentRequestBytes,
  },
} as const;

export const maxMcpUploadRequestBytes = Math.max(
  ...Object.values(largeUploadTools).map((limits) => limits.maxRequestBytes),
);
