import { http } from "msw";

import { server } from "./msw-server.ts";

/**
 * Holds the next POST, or a request by another `method`, to `path` (a URL
 * pattern such as `"*\/api/v1/issues/PLAT-31/comments"`) until `release` is called, then
 * lets it through to the mock API, to test what happens while it is
 * pending.
 */
export function holdNextRequest(
  path: string,
  method: "get" | "post" | "put" = "post",
) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http[method](
      path,
      async () => {
        await promise;

        return undefined;
      },
      { once: true },
    ),
  );

  return {
    release: () => {
      resolve(undefined);
    },
  };
}

/** Holds every GET of `path` until the returned function is called. */
export function holdReads(path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http.get(path, async () => {
      await promise;
    }),
  );

  return () => {
    resolve(undefined);
  };
}
