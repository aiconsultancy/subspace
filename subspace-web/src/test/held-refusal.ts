/** A request the API refuses only when the test says, to see what shows meanwhile. */
import { HttpResponse, http } from "msw";
import { onTestFinished } from "vitest";

import { server } from "@/test/msw-server.ts";

/**
 * Holds every GET (or other `method`) of `path` until `release`, then
 * refuses it with `status`; `started` settles when the first one arrives.
 */
export function holdRefusal(
  path: string,
  status: 403 | 404,
  method: "delete" | "get" | "put" = "get",
) {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();

  // A test that fails before releasing leaves no request waiting.
  onTestFinished(() => {
    release();
  });
  server.use(
    http[method](path, async () => {
      start();
      await held;

      return HttpResponse.json({ detail: "Refused." }, { status });
    }),
  );

  return { started, release };
}
