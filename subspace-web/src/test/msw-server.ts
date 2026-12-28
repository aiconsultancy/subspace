import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";

import { chatSockets } from "@/mocks/chat.ts";
import { handlers } from "@/mocks/handlers.ts";

import { call } from "./mock-requests.ts";

/**
 * The mock API for unit tests: the same handlers as `pnpm dev:mock`, as the
 * admin persona with no latency. Tests switch persona with `setPersona`,
 * override a route with `server.use(...)`, and inject failures with
 * `failNext`. Any request no handler answers fails the test.
 */
export const server = setupServer(...handlers, chatSockets);

/** From now on a GET of `path` answers as the mock does, with `changes` over it. */
export async function changeAnswer<T extends object>(
  path: string,
  changes: (body: T) => Partial<T>,
) {
  const { body } = await call<T>(path);

  server.use(
    http.get(`*/api/v1${path}`, () =>
      HttpResponse.json({ ...body, ...changes(body) }),
    ),
  );
}
