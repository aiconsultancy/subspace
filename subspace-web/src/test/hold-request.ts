import { http } from "msw";

import { server } from "./msw-server.ts";

/**
 * Holds the next POST to `path` (a URL pattern such as
 * `"*\/api/v1/issues/PLAT-31/comments"`) until `release` is called, then
 * lets it through to the mock API, to test what happens while it is
 * pending.
 */
export function holdNextPost(path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http.post(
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
