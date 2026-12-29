import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Textarea } from "@/components/ui/input.tsx";
import { passageSource, sourcePassage } from "@/lib/markdown/passages.ts";

import { ChangedLines } from "./ChangedLines.tsx";

import type {
  DecideReview,
  ProjectDocument,
  ReviewDraft,
} from "@/integrations/documents/types.ts";
import type { Passage, PassageProblem } from "@/lib/markdown/passages.ts";

export interface ReviewInput {
  readonly text: string;
  readonly selection: Passage | PassageProblem | undefined;
}

interface ComparisonProps {
  readonly document: ProjectDocument;
  readonly draft: ReviewDraft;
  /** Only a verdict in flight locks local text. A refresh blocks submission alone. */
  readonly submitting: boolean;
  readonly disabled: boolean;
  readonly canReview: boolean;
  readonly input: ReviewInput | undefined;
  readonly onFeedback: (input: ReviewInput) => void;
  readonly onDecision: (decision: DecideReview) => void;
}

const problem = {
  long: "Select at most 10,000 characters.",
  repeated: "Select more text to identify the passage.",
  unplaced: "Select whole characters.",
};

export function ReviewComparison({
  document,
  draft,
  disabled,
  submitting,
  canReview,
  input,
  onFeedback,
  onDecision,
}: ComparisonProps) {
  const feedback = input?.text ?? "";
  const selection = input?.selection;
  const number = draft.number;
  const source = passageSource(draft.content);

  return (
    <>
      <p className="text-sm font-semibold">
        Changes from published revision {document.revisionNumber}
      </p>
      <ChangedLines document={document} draft={draft} />
      <FormField
        id="review-text"
        label={`Draft ${number} · ${draft.title}`}
        help={
          canReview
            ? "Select text above to quote a passage in your feedback."
            : undefined
        }
      >
        <Textarea
          readOnly
          id="review-text"
          className="font-mono text-xs"
          rows={8}
          value={source}
          aria-describedby={canReview ? "review-text-help" : undefined}
          onSelect={(event) => {
            const { selectionStart: start, selectionEnd: end } =
              event.currentTarget;

            if (submitting || !canReview || !source.slice(start, end).trim())
              return;
            onFeedback({
              text: feedback,
              selection: sourcePassage(source, { start, end }),
            });
          }}
        />
      </FormField>
      {canReview ? (
        <>
          {selection === undefined ? null : (
            <div className="flex items-start gap-2 text-sm wrap-anywhere">
              {typeof selection === "string" ? (
                <Callout tone="warning">{problem[selection]}</Callout>
              ) : (
                <q className="max-h-28 overflow-auto">{selection.quote}</q>
              )}
              <Button
                size="xs"
                variant="ghost"
                disabled={submitting}
                onClick={() => {
                  onFeedback({ text: feedback, selection: undefined });
                }}
              >
                Remove quote
              </Button>
            </div>
          )}
          <FormField
            id="review-feedback"
            label="Feedback"
            help="Required to request changes."
          >
            <Textarea
              id="review-feedback"
              aria-describedby="review-feedback-help"
              rows={2}
              maxLength={10_000}
              value={feedback}
              readOnly={submitting}
              onChange={(event) => {
                onFeedback({ text: event.target.value, selection });
              }}
            />
          </FormField>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={
                disabled || !feedback.trim() || typeof selection === "string"
              }
              onClick={() => {
                if (typeof selection !== "string")
                  onDecision({
                    decision: "request-changes",
                    draftNumber: number,
                    feedback: feedback.trim(),
                    ...(selection && { passage: selection }),
                  });
              }}
            >
              Request changes
            </Button>
            <Button
              size="sm"
              disabled={
                disabled || Boolean(feedback.trim()) || Boolean(selection)
              }
              onClick={() => {
                onDecision({ decision: "approve", draftNumber: number });
              }}
            >
              Approve and publish draft {number}
            </Button>
          </div>
        </>
      ) : null}
    </>
  );
}
