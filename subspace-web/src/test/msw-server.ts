import { setupServer } from "msw/node";

import { handlers } from "@/mocks/handlers.ts";

/**
 * The mock API for unit tests: the same handlers as `pnpm dev:mock`, as the
 * admin persona with no latency. Tests switch persona with `setPersona`,
 * override a route with `server.use(...)`, and inject failures with
 * `failNext`. Any request no handler answers fails the test.
 */
export const server = setupServer(...handlers);
