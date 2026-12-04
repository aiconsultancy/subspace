import { useState } from "react";

import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import {
  answerProblemFrom,
  buildAnswer,
  changedWhileAnswering,
  defaultOptionId,
  optionById,
} from "./answering.ts";
import { useChangeDecisionStatus } from "@/integrations/decisions/mutations.ts";

import type { AnswerProblem } from "./answering.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";

export type AnswerAction = "accept" | "reject";

/** What the answer section does after a refused or saved answer. */
export interface AnswerOutcome {
  /** The saved decision: show the person's own outcome. */
  readonly onAnswered: (saved: DecisionDetail) => void;
  /** Re-read quietly; the latest decision, or null when it is gone. */
  readonly reread: () => Promise<DecisionDetail | null>;
  /** A warning above the form (409 while still proposed, or 403). */
  readonly onWarning: (message: string) => void;
  /** Answered by someone else meanwhile. */
  readonly onAnsweredMeanwhile: () => void;
  readonly onGone: () => void;
}

/**
 * The answer form's state: the chosen option, a notes draft per option,
 * the problem to show and the action being saved.
 */
export function useAnswer(
  decision: DecisionDetail,
  reference: string,
  lifecycle: boolean,
  outcome: AnswerOutcome,
) {
  const status = useChangeDecisionStatus(reference);
  const [chosen, setChosen] = useState(() => defaultOptionId(decision));
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [problem, setProblem] = useState<AnswerProblem | null>(null);
  const [saving, setSaving] = useState<AnswerAction | null>(null);

  // A re-read may drop the chosen option; fall back to the default.
  const optionId =
    chosen !== null && optionById(decision, chosen) === null
      ? defaultOptionId(decision)
      : chosen;

  const draftKey = optionId ?? "";
  const notes = drafts[draftKey] ?? "";

  const refused = async (error: unknown) => {
    const apiError = toApiError(error);

    switch (apiError.kind) {
      case "invalid": {
        setProblem(answerProblemFrom(apiError));
        break;
      }

      case "versionConflict": {
        const latest = await outcome.reread();

        if (latest === null) outcome.onGone();
        else if (latest.status === "proposed")
          outcome.onWarning(changedWhileAnswering);
        else outcome.onAnsweredMeanwhile();

        break;
      }

      case "forbidden": {
        await outcome.reread();
        outcome.onWarning(apiError.message);
        break;
      }

      case "notFound": {
        outcome.onGone();
        break;
      }

      case "refused": {
        setProblem({ field: "action", message: apiError.message });
        break;
      }

      default: {
        setProblem({
          field: "action",
          message: problemMessage(apiError, "decision"),
        });
      }
    }
  };

  /** Sends the answer; returns the problem found before sending, if any. */
  const send = async (action: AnswerAction) => {
    if (saving !== null) return null;

    const built = buildAnswer(decision, { action, optionId, notes }, lifecycle);

    if (!built.ok) {
      setProblem(built.problem);

      return built.problem;
    }

    setProblem(null);
    setSaving(action);

    const saved = await status
      .mutateAsync(built.body)
      .catch(async (error: unknown) => {
        await refused(error);

        return null;
      });

    setSaving(null);

    if (saved !== null) outcome.onAnswered(saved);

    return null;
  };

  return {
    optionId,
    notes,
    problem,
    saving,
    send,
    choose: (id: string) => {
      setChosen(id);
      setProblem(null);
    },
    write: (value: string) => {
      setDrafts((current) => ({ ...current, [draftKey]: value }));

      if (problem?.field === "notes") setProblem(null);
    },
  };
}
