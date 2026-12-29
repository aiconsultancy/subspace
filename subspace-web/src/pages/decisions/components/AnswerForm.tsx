import { useEffect, useRef } from "react";

import {
  answerKind,
  approvalOf,
  customOption,
  notesAskedFor,
  notesLabel,
} from "@/pages/decisions/answering.ts";
import { optionHintId } from "@/pages/decisions/answer-ids.ts";
import { Button } from "@/components/ui/button.tsx";
import { useAnswer } from "@/pages/decisions/use-answer.ts";

import { ApprovalLine } from "./ApprovalLine.tsx";
import { NotesBox } from "./NotesBox.tsx";
import { OptionCards } from "./OptionCards.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { AnswerMode } from "@/pages/decisions/answering.ts";
import type { AnswerOutcome } from "@/pages/decisions/use-answer.ts";

export interface AnswerFormProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
  readonly outcome: AnswerOutcome;
  readonly mode?: AnswerMode;
  readonly onCancel?: () => void;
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
  outcome,
  mode = "new",
  onCancel,
}: AnswerFormProps) {
  const answer = useAnswer(decision, reference, outcome, mode);
  const form = useRef<HTMLFormElement>(null);
  const customRef = useRef<HTMLTextAreaElement>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const reopening = mode === "reopen";
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const kind = answerKind(decision);
  const options = decision.choices?.options ?? [];
  const rule = notesAskedFor(decision, answer.optionId);
  const saving = answer.saving !== null;
  const { problem } = answer;

  const hint = options
    .find((option) => option.id === answer.optionId)
    ?.description?.trim()
    ? optionHintId(answer.optionId ?? "")
    : null;

  useEffect(() => {
    if (mode !== "new") reasonRef.current?.focus();
  }, [mode]);

  // A problem moves focus to its field.
  useEffect(() => {
    if (problem?.field === "custom") customRef.current?.focus();

    if (problem?.field === "reason") reasonRef.current?.focus();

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

  const submit = {
    new: kind === "plain" ? "Accept" : "Answer",
    change: decision.status === "rejected" ? "Accept decision" : "Save answer",
    reopen: "Confirm reopening",
  };

  const actionProblem = problem?.field === "action" ? problem.message : null;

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
      {mode === "new" ? null : (
        <NotesBox
          id="decision-reason"
          ref={reasonRef}
          label="Reason for change (required)"
          required
          limit={1000}
          value={answer.reason}
          error={problem?.field === "reason" ? problem.message : null}
          hintId={null}
          saving={saving}
          onChange={answer.handleReason}
        />
      )}
      {kind === "approval" ? <ApprovalLine decision={decision} /> : null}
      {reopening || kind === "plain" ? null : (
        <OptionCards
          options={kind === "choices" ? [...options, customOption] : options}
          recommendedId={decision.choices?.recommendedOptionId ?? null}
          chosen={answer.optionId}
          error={problem?.field === "option" ? problem.message : null}
          disabled={saving}
          onChoose={(id) => {
            answer.choose(id);
          }}
        />
      )}
      {!reopening && answer.optionId === customOption.id ? (
        <NotesBox
          id="decision-custom"
          ref={customRef}
          label="Custom answer (required)"
          required
          value={answer.custom}
          error={problem?.field === "custom" ? problem.message : null}
          hintId={null}
          saving={saving}
          onChange={answer.handleCustom}
        />
      ) : null}
      {reopening || rule === null ? null : (
        <NotesBox
          ref={notesRef}
          label={notesLabel(decision, answer.optionId, rule)}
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
          {label("accept", submit[mode])}
        </Button>
        {!reopening && approvalOf(decision) === null ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-disabled={saving ? true : undefined}
            onClick={() => {
              press("reject");
            }}
          >
            {label(
              "reject",
              decision.status === "rejected" ? "Save rejection" : "Reject",
            )}
          </Button>
        ) : null}
        {mode !== "new" && onCancel ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={onCancel}
          >
            Cancel
          </Button>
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
