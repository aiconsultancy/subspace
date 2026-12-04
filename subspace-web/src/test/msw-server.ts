import { setupServer } from "msw/node";

/**
 * The mock API for unit tests. Tests add handlers with `server.use(...)`;
 * any request without a handler fails the test.
 */
export const server = setupServer();
