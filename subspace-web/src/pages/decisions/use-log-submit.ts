import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { useLogDecision } from "@/integrations/decisions/mutations.ts";
import { useServices } from "@/app/services-context.ts";
import { loggedState } from "./history-state.ts";
import { referenceProblem } from "./lifecycle.ts";
import {
  checkFields,
  logBody,
  logFailure,
  predecessorProblem,
  validateLog,
} from "./log-decision.ts";

import type { LogDraft, LogErrors } from "./log-decision.ts";

/**
 * Sending a Log a decision draft: the form's own checks, then the
 * predecessor it replaces, then the log itself. A logged decision opens its
 * own page; `onLogged` runs first so the drawer stops guarding its draft.
 */
export function useLogSubmit(
  projectIds: readonly string[],
  onLogged: () => void,
) {
  const { api, queryClient } = useServices();
  const navigate = useNavigate();
  const log = useLogDecision();
  const [errors, setErrors] = useState<LogErrors>({});
  const [formError, setFormError] = useState<string | null>(null);

  const predecessorId = async (draft: LogDraft) => {
    const key = draft.supersedes.trim();

    if (key === "") return { id: null };

    try {
      const predecessor = await queryClient.query({
        ...decisionQuery(api, key),
        staleTime: 0,
      });

      const problem = predecessorProblem(predecessor, draft.projectId);

      return problem === null ? { id: predecessor.id } : { problem };
    } catch (error) {
      return { problem: referenceProblem(key, error, "decision") };
    }
  };

  const submit = async (draft: LogDraft) => {
    const found = validateLog(draft, projectIds);
    const invalid = Object.keys(found).length > 0;

    setErrors(found);
    setFormError(invalid ? checkFields : null);

    if (invalid) return;

    const predecessor = await predecessorId(draft);

    if ("problem" in predecessor) {
      setErrors({ supersedes: predecessor.problem });

      return;
    }

    try {
      const decision = await log.mutateAsync(logBody(draft, predecessor.id));

      onLogged();
      await navigate({
        to: "/decisions/$decisionId",
        params: { decisionId: decision.identifier },
        state: loggedState,
      });
    } catch (error) {
      const failure = logFailure(error, draft.supersedes);

      setErrors(failure.kind === "fields" ? failure.errors : {});
      setFormError(failure.formError);
    }
  };

  return { submit, errors, setErrors, formError };
}
