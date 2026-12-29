import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { decisionQuery } from "@/integrations/decisions/queries.ts";
import { useLogDecision } from "@/integrations/decisions/mutations.ts";
import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";
import { loggedState } from "./decision-return.ts";
import { referenceProblem } from "./lifecycle.ts";
import {
  checkFields,
  logBody,
  predecessorProblem,
  serverFields,
  validateLog,
} from "./log-decision.ts";

import type { LogDraft, LogErrors } from "./log-decision.ts";
import type { DecisionReturnSearch } from "./decision-return.ts";

export interface LogDecisionOrigin {
  readonly returnSearch: DecisionReturnSearch;
  readonly onClose: () => void;
}

/**
 * Sending a Log a decision draft: the form's own checks, then the
 * predecessor it replaces, then the log itself. A logged decision opens its
 * own page; the drawer closes first so it stops guarding its draft.
 */
export function useLogSubmit(
  projectIds: readonly string[],
  { returnSearch, onClose }: LogDecisionOrigin,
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

      onClose();
      await navigate({
        to: "/decisions/$decisionId",
        params: { decisionId: decision.identifier },
        search: returnSearch,
        state: loggedState,
      });
    } catch (error) {
      const apiError = toApiError(error);
      const message = writeProblem(apiError, "project");

      // A 409 with a predecessor: it was replaced or changed meanwhile.
      if (
        (apiError.kind === "refused" || apiError.kind === "versionConflict") &&
        draft.supersedes.trim() !== ""
      ) {
        setErrors({ supersedes: message });
        setFormError(checkFields);

        return;
      }

      const { fields, others } = splitFieldErrors(apiError, serverFields);
      const placed = Object.keys(fields).length > 0;

      setErrors(fields);

      if (others.length > 0) setFormError(others.join(" "));
      else if (placed) setFormError(checkFields);
      else if (apiError.kind === "forbidden")
        setFormError(
          `${message} You may only have view access to this project.`,
        );
      else setFormError(message);
    }
  };

  return { submit, errors, setErrors, formError };
}
