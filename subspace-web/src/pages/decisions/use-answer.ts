import { useState } from "react";

import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import {
  answerProblem,
  buildResponse,
  changedWhileAnswering,
  commentNotSent,
  customOption,
  defaultOptionId,
  notesAskedFor,
  optionById,
  optionGone,
} from "./answering.ts";
import { useChangeDecisionStatus } from "@/integrations/decisions/mutations.ts";

import type { AnswerMode, AnswerProblem } from "./answering.ts";
import type {
  ApprovalProgress,
  DecisionDetail,
} from "@/integrations/decisions/types.ts";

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
 * What the person started answering: the version and reviewer rule they
 * saw, and their option.
 */
interface Started {
  readonly version: number;
  readonly approvalProgress: ApprovalProgress | null;
  readonly optionId: string | null;
  /** The option's label, to name it if it disappears. */
  readonly label: string | null;
}

/**
 * The answer form's state: the chosen option, a notes draft per option,
 * the problem to show and the action being saved. The answer is sent with
 * the version the person started from, so a proposal edited meanwhile is
 * a conflict; an option that disappears is named, never swapped silently.
 */
export function useAnswer(
  decision: DecisionDetail,
  reference: string,
  outcome: AnswerOutcome,
  mode: AnswerMode,
) {
  const status = useChangeDecisionStatus(reference);

  const initialId = decision.customAnswer
    ? customOption.id
    : (decision.selectedOptionId ?? null);

  const [custom, setCustom] = useState(decision.customAnswer ?? "");
  const [reason, setReason] = useState("");

  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>(() =>
    mode === "change" ? { [initialId ?? ""]: decision.answerNotes ?? "" } : {},
  );

  const [problem, setProblem] = useState<AnswerProblem | null>(null);
  const [saving, setSaving] = useState<AnswerAction | null>(null);

  const startWith = (
    optionId: string | null,
    from: Pick<Started, "version" | "approvalProgress"> | undefined,
  ): Started => ({
    version: from?.version ?? decision.version,
    approvalProgress: from
      ? from.approvalProgress
      : (decision.approvalProgress ?? null),
    optionId,
    label: optionById(decision, optionId)?.label ?? null,
  });

  const [started, setStarted] = useState<Started | null>(() =>
    mode === "new" ? null : startWith(initialId, undefined),
  );

  // Until the person starts, the form follows the proposal's default.
  const chosen =
    started === null ? defaultOptionId(decision) : started.optionId;

  const gone = chosen !== null && optionById(decision, chosen) === null;
  const optionId = gone ? null : chosen;

  const shown: AnswerProblem | null =
    problem ??
    (gone && started !== null && started.label !== null
      ? { field: "option", message: optionGone(started.label) }
      : null);

  const draftKey = optionId ?? "";
  const notes = drafts[draftKey] ?? "";
  // The form shows no notes box for this answer: nothing typed is sent.
  const notesHidden = notesAskedFor(decision, optionId) === null;

  const refused = async (error: unknown) => {
    const apiError = toApiError(error);

    switch (apiError.kind) {
      case "invalid": {
        const found = answerProblem(apiError);

        // A problem with a box the form no longer shows is said under the form.
        setProblem(
          (found.field === "notes" && (notesHidden || mode === "reopen")) ||
            (found.field === "custom" && optionId !== customOption.id)
            ? { field: "action", message: found.message }
            : found,
        );
        break;
      }

      case "versionConflict": {
        const latest = await outcome.reread();

        if (latest === null) outcome.onGone();
        else if ((latest.status === "proposed") === (mode === "new")) {
          // They have been told to check it: the next answer is against it.
          setStarted((current) =>
            current === null
              ? null
              : {
                  ...current,
                  version: latest.version,
                  approvalProgress: latest.approvalProgress ?? null,
                },
          );
          outcome.onWarning(
            mode === "new"
              ? changedWhileAnswering
              : "This decision changed. Check the latest answer before saving again.",
          );
        } else if (mode === "new") outcome.onAnsweredMeanwhile();
        else outcome.onWarning("This decision has already been reopened.");

        break;
      }

      case "forbidden": {
        await outcome.reread();
        outcome.onWarning(writeProblem(apiError, "decision"));
        break;
      }

      case "notFound": {
        outcome.onGone();
        break;
      }

      default: {
        setProblem({
          field: "action",
          message: writeProblem(apiError, "decision"),
        });
      }
    }
  };

  /** Sends the answer; returns the problem found before sending, if any. */
  const send = async (action: AnswerAction) => {
    if (saving !== null) return null;

    // A comment typed before the box went is dropped, and the person told.
    if (notesHidden && notes.trim() !== "") {
      const dropped: AnswerProblem = {
        field: "action",
        message: commentNotSent,
      };

      setDrafts((current) => ({ ...current, [draftKey]: "" }));
      setProblem(dropped);

      return dropped;
    }

    const from = started ?? startWith(optionId, undefined);
    const draft = { action, optionId, custom, notes: notesHidden ? "" : notes };

    const built = buildResponse(
      {
        ...decision,
        version: from.version,
        approvalProgress: from.approvalProgress,
      },
      draft,
      mode,
      reason,
    );

    if (!built.ok) {
      setProblem(built.problem);

      return built.problem;
    }

    setStarted(from);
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
    custom,
    reason,
    handleCustom: (value: string) => {
      setCustom(value);

      if (problem?.field === "custom") setProblem(null);
    },
    handleReason: (value: string) => {
      setReason(value);

      if (problem?.field === "reason") setProblem(null);
    },
    problem: shown,
    saving,
    send,
    choose: (id: string) => {
      // Choosing again after an option went is answering the newer proposal.
      setStarted((current) =>
        startWith(id, current === null || gone ? undefined : current),
      );
      setProblem(null);
    },
    write: (value: string) => {
      setStarted((current) => current ?? startWith(optionId, undefined));
      setDrafts((current) => ({ ...current, [draftKey]: value }));

      if (problem?.field === "notes") setProblem(null);
    },
  };
}
