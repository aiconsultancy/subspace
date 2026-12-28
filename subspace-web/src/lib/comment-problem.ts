import { writeProblem } from "@/lib/api/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** Why a comment was not saved, for a form that keeps the text. */
export function commentProblem(error: ApiError) {
  return error.kind === "versionConflict"
    ? "Someone else changed this comment while you were working. It has been reloaded with your text kept; save it again."
    : writeProblem(error, "comment");
}
