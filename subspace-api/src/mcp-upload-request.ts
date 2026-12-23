import { maxMcpFileBase64, maxMcpImageBase64, maxMcpRequestBytes } from "./mcp-limits";

/**
 * Allow one large string in an upload envelope. Keep all other JSON inside
 * the ordinary byte budget before sending it to the JSON decoder.
 */
export function largeUploadString(json: string, bytes: number): string | null {
  let start = -1;
  let escaped = false;
  let payloadStart = 0;
  let payloadLength = 0;
  for (let index = 0; index < json.length; index++) {
    const char = json.charCodeAt(index);
    if (start === -1) {
      if (char === 34) start = index + 1;
    } else if (escaped) {
      escaped = false;
    } else if (char === 92) {
      escaped = true;
    } else if (char === 34) {
      const length = index - start;
      if (length > payloadLength) {
        payloadStart = start;
        payloadLength = length;
      }
      start = -1;
    }
  }
  if (
    payloadLength === 0 ||
    payloadLength > maxMcpImageBase64 ||
    bytes - payloadLength > maxMcpRequestBytes
  )
    return null;
  const payload = json.slice(payloadStart, payloadStart + payloadLength);
  return /^[A-Za-z0-9+/]+={0,2}$/u.test(payload) ? payload : null;
}

/** Only the named tool's own base64 argument can exceed the normal request budget. */
export function matchesUploadInput(name: unknown, input: unknown, base64: string) {
  if (
    typeof input !== "object" ||
    input === null ||
    !("base64" in input) ||
    input.base64 !== base64
  )
    return false;
  switch (name) {
    case "subspace_create_project_attachment":
    case "subspace_create_attachment":
      return base64.length <= maxMcpFileBase64;
    case "subspace_upload_issue_image":
      return base64.length <= maxMcpImageBase64;
    default:
      return false;
  }
}
