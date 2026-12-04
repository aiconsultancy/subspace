import { staleRoster } from "@/integrations/admin/roster.ts";
import {
  problemMessage,
  splitFieldErrors,
  writeProblem,
} from "@/lib/api/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/**
 * Why a roster write failed: a conflict means the roster moved on, and a
 * 422 gives the API's summary (its field messages go beside the fields).
 */
export function rosterWriteProblem(error: ApiError) {
  if (error.kind === "versionConflict") return staleRoster;

  return error.kind === "invalid"
    ? problemMessage(error, "initiative")
    : writeProblem(error, "initiative");
}

/** A failed grant: a message for the person or the role field, if any. */
export function grantFieldErrors(error: ApiError) {
  return splitFieldErrors(error, { userId: "person", role: "role" }).fields;
}
