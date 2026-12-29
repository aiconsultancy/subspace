import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { useInitiativeSetting } from "./initiative-draft-context.ts";

export function useStakeholderFormDraft(error: Error | null) {
  const [editing, setEditing] = useInitiativeSetting("editingStakeholder");
  const [, setInputs] = useInitiativeSetting("stakeholderInputs");

  const apiError = error && toApiError(error);

  return {
    denied: apiError?.kind === "forbidden",
    errorText: apiError && writeProblem(apiError, "stakeholder"),
    editing,
    open: setEditing,
    close: () => {
      setEditing(undefined);
      setInputs(undefined);
    },
  };
}
