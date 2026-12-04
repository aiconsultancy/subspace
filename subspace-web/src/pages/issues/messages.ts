/** Sentences issue pages show for failed writes and reads. */
import { problemMessage } from "@/lib/api/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** The sentence for a failed write: the API's reason for a refusal, else the shared wording. */
export function writeErrorSentence(error: ApiError, what = "issue") {
  if (error.kind === "refused") {
    const detail = error.problem?.detail ?? "";

    return detail === "" ? "Subspace could not make this change." : detail;
  }

  return problemMessage(error, what);
}

/** The field messages of a 422, joined for one control. */
export function fieldMessage(error: ApiError, ...fields: readonly string[]) {
  const messages = fields.flatMap((field) => error.fieldErrors[field] ?? []);

  return messages.length === 0 ? null : messages.join(" ");
}

export const unsavedMessage =
  "You have changes you haven’t saved. Leave this page and lose them?";
