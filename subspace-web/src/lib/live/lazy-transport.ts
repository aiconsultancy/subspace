import type { UpdateTransport } from "./transport.ts";

/** Keep the stream parser out of the initial route bundle. */
export function lazyTransport(
  getAccessToken: () => Promise<string>,
): UpdateTransport {
  return {
    async open(request) {
      const { createFetchTransport } = await import("./transport.ts");

      // Navigation or sign-out may have cancelled the connection during import.
      if (request.signal.aborted) return;

      return createFetchTransport(getAccessToken).open(request);
    },
  };
}
