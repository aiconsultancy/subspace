/** The variable that says where the demo will be served from. */
export const demoBaseVariable = "SUBSPACE_DEMO_BASE";

const folder = /^\/(?:[a-z0-9_-][a-z0-9._-]*\/)*$/iu;

/**
 * Reads the demo's folder, such as `/subspace/demo/`, or `/` when there is
 * none. Anything that is not one plain absolute folder stops the build:
 * another site's address, a query or `..` would give a demo whose links
 * and files point elsewhere.
 */
export function readDemoBase(value = process.env[demoBaseVariable]) {
  if (value === undefined || value === "") return "/";

  if (!folder.test(value))
    throw new Error(
      `${demoBaseVariable} must be a folder that starts and ends with "/", such as /subspace/demo/; it is "${value}".`,
    );

  return value;
}
