import { getResponse } from "msw";

import { handlers } from "./handlers.ts";
import { problem } from "./http.ts";
import { refuseWrite } from "./read-only.ts";

export interface RespondOptions {
  /** Refuse every write, as the public demo does. */
  readonly readOnly: boolean;
}

/**
 * The mock API's answer to one request, without a network or a service
 * worker. The demo calls it in the page, and `scripts/serve-mock-api.ts`
 * serves it over HTTP.
 */
export async function respond(request: Request, { readOnly }: RespondOptions) {
  return (
    (readOnly ? refuseWrite(request) : null) ??
    (await getResponse([...handlers], request)) ??
    problem(404, "There is nothing at this address.")
  );
}
