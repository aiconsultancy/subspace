import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

/** What to say when a file or document did not load. */
export function loadProblem(error: Error, what: "file" | "document") {
  return problemMessage(toApiError(error), what);
}
