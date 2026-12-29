import { largeUploadTools, maxMcpRequestBytes } from "./mcp-limits";
import { maxDocumentLength } from "./validation";

type LargeArgument = { base64: string; requestBytes: number } | { document: true };

const maxPayloadLength = Math.max(
  ...Object.values(largeUploadTools).map((limits) => limits.maxBase64Length),
);

function isLargeUpload(name: unknown): name is keyof typeof largeUploadTools {
  return typeof name === "string" && Object.hasOwn(largeUploadTools, name);
}

const documentWrites: ReadonlySet<unknown> = new Set([
  "subspace_create_document",
  "subspace_update_document",
  "subspace_create_project_document",
  "subspace_update_project_document",
]);

/**
 * Allow one large string in a tool call. Count UTF-8 bytes, including JSON
 * escapes. Keep all other JSON inside the ordinary byte budget before
 * sending it to the JSON decoder.
 */
export function largeArgument(raw: Uint8Array): LargeArgument | null {
  let start = -1;
  let escaped = false;
  let payloadStart = 0;
  let payloadLength = 0;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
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
    payloadLength > maxPayloadLength ||
    raw.length - payloadLength > maxMcpRequestBytes
  )
    return null;
  const end = payloadStart + payloadLength;
  const decoder = new TextDecoder();
  // A JSON Unicode escape can use six bytes per UTF-16 code unit. Verify the
  // position by blanking the string: only arguments.content may change from
  // non-empty to empty, even when the envelope contains duplicate keys.
  if (payloadLength <= 6 * maxDocumentLength) {
    try {
      const envelope =
        decoder.decode(raw.subarray(0, payloadStart)) + decoder.decode(raw.subarray(end));
      const params = JSON.parse(envelope)?.params;
      if (documentWrites.has(params?.name) && params.arguments?.content === "")
        return { document: true };
    } catch {
      return null;
    }
  }
  const base64 = decoder.decode(raw.subarray(payloadStart, end));
  return /^[A-Za-z0-9+/]+={0,2}$/u.test(base64) ? { base64, requestBytes: raw.byteLength } : null;
}

/** Confirm the decoded call owns the large argument before dispatching it. */
export function matchesLargeArgument(name: unknown, input: unknown, payload: LargeArgument) {
  if (typeof input !== "object" || input === null) return false;
  if ("document" in payload)
    return (
      documentWrites.has(name) &&
      "content" in input &&
      typeof input.content === "string" &&
      input.content.length > 0 &&
      input.content.length <= maxDocumentLength
    );
  return (
    isLargeUpload(name) &&
    payload.requestBytes <= largeUploadTools[name].maxRequestBytes &&
    payload.base64.length <= largeUploadTools[name].maxBase64Length &&
    "base64" in input &&
    input.base64 === payload.base64
  );
}
