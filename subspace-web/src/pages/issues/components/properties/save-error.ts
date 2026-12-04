import { problemMessage } from "@/lib/api/messages.ts";
import { writeErrorSentence } from "@/pages/issues/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** What a failed property save says under the control. */
export function saveErrorText(error: ApiError) {
  switch (error.kind) {
    case "versionConflict": {
      return "Someone else changed this issue. Your change is kept on their version; save it again.";
    }

    case "refused": {
      return writeErrorSentence(error);
    }

    case "invalid": {
      const messages = Object.values(error.fieldErrors).flat();

      return messages.length === 0
        ? problemMessage(error, "issue")
        : messages.join(" ");
    }

    default: {
      return problemMessage(error, "issue");
    }
  }
}
