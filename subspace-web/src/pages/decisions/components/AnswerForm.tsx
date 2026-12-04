import { useEffect, useRef } from "react";

import {
  answerKind,
  approvalOf,
  notesAskedFor,
  notesLabel,
  rejectDropsNotes,
} from "@/pages/decisions/answering.ts";
import { optionHintId } from "@/pages/decisions/answer-ids.ts";
import { Button } from "@/components/ui/button.tsx";
import { useAnswer } from "@/pages/decisions/use-answer.ts";

import { ApprovalLine } from "./ApprovalLine.tsx";
import { NotesBox } from "./NotesBox.tsx";
import { OptionCards } from "./OptionCards.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { AnswerOutcome } from "@/pages/decisions/use-answer.ts";

export interface AnswerFormProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
  readonly lifecycle: boolean;
  readonly outcome: AnswerOutcome;
}

const savingLabels = {
  accept: { plain: "Accepting…", other: "Answering…" },
  reject: { plain: "Rejecting…", other: "Rejecting…" },
} as const;

/**
 * Answering a proposal: options (or an approval's two answers), the notes
 * or comment the rules ask for, and Accept or Answer with Reject.
 */
export function AnswerForm({
  decision,
  reference,
  lifecycle,
  outcome,
}: AnswerFormProps) {
  const answer = useAnswer(decision, reference, lifecycle, outcome);
  const form = useRef<HTMLFormElement>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const kind = answerKind(decision);
  const options = decision.choices?.options ?? [];
  const rule = notesAskedFor(decision, answer.optionId, lifecycle);
  const saving = answer.saving !== null;
  const { problem } = answer;

  const hint = options
    .find((option) => option.id === answer.optionId)
    ?.description?.trim()
    ? optionHintId(answer.optionId ?? "")
    : null;

  const showsRejectHint =
    !lifecycle &&
    kind === "choices" &&
    rule !== null &&
    answer.notes.trim() !== "";

  // A problem moves focus to its field.
  useEffect(() => {
    if (problem?.field === "notes") notesRef.current?.focus();

    if (problem?.field === "option")
      form.current
        ?.querySelector<HTMLInputElement>(
          'input[type="radio"]:checked, input[type="radio"]',
        )
        ?.focus();
  }, [problem]);

  const press = (action: "accept" | "reject") => {
    void answer.send(action);
  };

  const label = (action: "accept" | "reject", idle: string) =>
    answer.saving === action
      ? savingLabels[action][kind === "plain" ? "plain" : "other"]
      : idle;

  const actionProblem =
    problem !== null &&
    (problem.field === "action" || (problem.field === "notes" && rule === null))
      ? problem.message
      : null;

  return (
    <form
      ref={form}
      noValidate
      aria-busy={saving}
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        press("accept");
      }}
    >
      {kind === "approval" ? <ApprovalLine decision={decision} /> : null}
      {kind === "plain" ? null : (
        <OptionCards
          options={options}
          recommendedId={decision.choices?.recommendedOptionId ?? null}
          chosen={answer.optionId}
          error={problem?.field === "option" ? problem.message : null}
          disabled={saving}
          onChoose={(id) => {
            answer.choose(id);
          }}
        />
      )}
      {rule === null ? null : (
        <NotesBox
          ref={notesRef}
          label={notesLabel(decision, answer.optionId, rule, lifecycle)}
          required={rule === "required"}
          value={answer.notes}
          error={problem?.field === "notes" ? problem.message : null}
          hintId={hint}
          saving={saving}
          onChange={(value) => {
            answer.write(value);
          }}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          aria-disabled={saving ? true : undefined}
        >
          {label("accept", kind === "plain" ? "Accept" : "Answer")}
        </Button>
        {approvalOf(decision) === null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-disabled={saving ? true : undefined}
            aria-describedby={
              showsRejectHint ? "decision-reject-hint" : undefined
            }
            onClick={() => {
              press("reject");
            }}
          >
            {label("reject", "Reject")}
          </Button>
        ) : null}
        {showsRejectHint ? (
          <p
            id="decision-reject-hint"
            className="text-[13px] text-muted-foreground"
          >
            {rejectDropsNotes}
          </p>
        ) : null}
      </div>
      {actionProblem === null ? null : (
        <p role="alert" className="text-[13px] text-danger">
          {actionProblem}
        </p>
      )}
    </form>
  );
}
