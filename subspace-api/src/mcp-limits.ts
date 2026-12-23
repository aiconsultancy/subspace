import { maxImageBytes, maxIssueBytes } from "./file-validation";

/** Covers the entire request, apart from the base64 field in direct issue and project uploads. */
export const maxMcpRequestBytes = 256_000;

const maxFileBase64 = 4 * Math.ceil(maxIssueBytes / 3);

/** The only tools whose base64 field can exceed the normal request budget. */
export const largeUploadTools = {
  subspace_create_project_attachment: maxFileBase64,
  subspace_import_teams_attachment: maxFileBase64,
  subspace_create_attachment: maxFileBase64,
  subspace_upload_issue_image: 4 * Math.ceil(maxImageBytes / 3),
} as const;

/** Includes room for the tool arguments and JSON-RPC envelope. */
export const maxMcpUploadRequestBytes = 14_000_000;
