/** The largest request `/mcp` accepts, in bytes, for every tool. */
export const maxMcpRequestBytes = 256_000;

/**
 * The largest file an MCP tool can take as base64: 180,000 bytes, which encode to 240,000
 * characters and leave room in the request for the JSON-RPC envelope.
 */
export const maxMcpFileBytes = 180_000;
export const maxMcpFileBase64 = (maxMcpFileBytes / 3) * 4;
