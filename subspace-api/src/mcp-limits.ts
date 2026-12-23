import { maxImageBytes, maxIssueBytes } from "./file-validation";

/** Covers the entire request, apart from the base64 field in direct issue and project uploads. */
export const maxMcpRequestBytes = 256_000;
export const maxMcpFileBase64 = 4 * Math.ceil(maxIssueBytes / 3);
export const maxMcpImageBase64 = 4 * Math.ceil(maxImageBytes / 3);

/** Includes room for the tool arguments and JSON-RPC envelope. */
export const maxMcpUploadRequestBytes = 14_000_000;
