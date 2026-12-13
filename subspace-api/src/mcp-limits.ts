/** The request limit for every tool except project attachment uploads. */
export const maxMcpRequestBytes = 256_000;

/** A 10 MB project file takes up to 13,333,336 canonical base64 characters. */
export const maxMcpProjectFileBase64 = 13_333_336;

/** Includes room for the tool arguments and JSON-RPC envelope. */
export const maxMcpProjectUploadRequestBytes = 14_000_000;
