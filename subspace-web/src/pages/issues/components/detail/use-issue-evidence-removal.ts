import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

/** Keeps a confirmation busy until the write settles and reports failures. */
export function useIssueEvidenceRemoval() {
  const { sessionResets } = useServices();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function remove(write: () => Promise<unknown>) {
    const scope = sessionResets.scope();

    setProblem(null);
    setBusy(true);

    let message: string | null = null;

    try {
      await write();
    } catch (error) {
      const failure = toApiError(error);

      message =
        failure.kind === "versionConflict"
          ? "This evidence changed. Review it before removing it."
          : writeProblem(failure, "evidence");
    }

    setBusy(false);

    if (!scope.current) return false;

    setProblem(message);

    return message === null;
  }

  return { busy, problem, remove };
}
