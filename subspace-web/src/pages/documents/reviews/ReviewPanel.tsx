import { useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useReviewDecision } from "@/integrations/documents/reviews.ts";
import { placeProblem } from "@/pages/documents/place-problem.ts";

import { ReviewComparison } from "./ReviewComparison.tsx";
import type { ReviewInput } from "./ReviewComparison.tsx";

import type {
  ProjectDocument,
  ReviewState,
} from "@/integrations/documents/types.ts";

const status = {
  draft: "Ready to request review",
  "in-review": "In review",
  "changes-requested": "Changes requested",
  approved: "Approved",
};

interface ReviewNote extends ReviewInput {
  readonly number: number;
}

function staleNote(
  note: ReviewNote | undefined,
  state: ReviewState,
  stale: boolean,
) {
  if (
    note &&
    (note.text || typeof note.selection === "object") &&
    (note.number !== state.draft?.number || !state.canReview || stale)
  )
    return note;

  return;
}

function draftOutdated({ draft }: ReviewState, document: ProjectDocument) {
  return (
    draft !== null &&
    draft.status !== "approved" &&
    draft.baseVersion !== document.version
  );
}

interface ReviewPanelProps {
  readonly document: ProjectDocument;
  readonly state: ReviewState;
  readonly failed: boolean;
  readonly fetching: boolean;
  readonly onRefresh: () => void;
  readonly onEdit: () => void;
}

/** Keep the published page available while a contributor reviews a specific draft. */
export function ReviewPanel({
  document,
  state,
  failed,
  fetching,
  onRefresh,
  onEdit,
}: ReviewPanelProps) {
  const write = useReviewDecision(document.id);
  const [note, setNote] = useState<ReviewNote>();
  const [comparing, setComparing] = useState<number>();
  const { draft } = state;
  const expanded = draft && comparing === draft.number;
  const disabled = write.isPending || fetching || failed;

  const stale = draftOutdated(state, document);
  const unsent = write.isPending ? undefined : staleNote(note, state, stale);

  const title = draft ? `Shared draft ${draft.number}` : "Review required";

  return (
    <Panel
      title={title}
      headingLevel={2}
      count={draft ? status[draft.status] : undefined}
      className="text-sm"
      action={
        <div className="flex flex-wrap gap-2">
          {draft && draft.status !== "approved" ? (
            <Button
              size="sm"
              variant="outline"
              aria-expanded={Boolean(expanded)}
              onClick={() => {
                setComparing(expanded ? undefined : draft.number);
              }}
            >
              {expanded ? "Hide comparison" : "Compare draft"}
            </Button>
          ) : null}
          {state.canEdit ? (
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={onEdit}
            >
              {draft && draft.status !== "approved"
                ? "Edit shared draft"
                : "New shared draft"}
            </Button>
          ) : null}
        </div>
      }
    >
      <RefreshNotice failed={failed} />
      {failed ? (
        <Button size="sm" variant="outline" onClick={onRefresh}>
          Refresh review
        </Button>
      ) : null}
      {draft?.status === "approved" ? (
        <p>Published as revision {draft.publishedRevisionNumber}.</p>
      ) : (
        <p className="text-muted-foreground">
          {state.policy.mode === "home-managers"
            ? "A home manager"
            : "A named reviewer"}{" "}
          must approve the draft before publication.
          {draft?.status === "in-review" && !state.canReview
            ? " Waiting for another reviewer."
            : null}
        </p>
      )}
      {stale ? (
        <Callout tone="warning">
          The document changed. Compare the draft with the latest revision and
          save a new draft before requesting review.
        </Callout>
      ) : null}
      {draft?.passage ? (
        <q className="rounded-md border border-line bg-pane p-2 wrap-anywhere whitespace-pre-wrap">
          {draft.passage.quote}
        </q>
      ) : null}
      {draft?.feedback ? (
        <p className="wrap-anywhere whitespace-pre-wrap">{draft.feedback}</p>
      ) : null}
      {write.error ? (
        <Callout tone="error">
          {placeProblem(write.error, "review", {}).summary}
        </Callout>
      ) : null}
      {unsent ? (
        <Callout tone="warning">
          Unsent feedback on draft {unsent.number}. Copy anything you want to
          keep, then discard it to review another draft.
          {typeof unsent.selection === "object" ? (
            <q className="wrap-anywhere whitespace-pre-wrap">
              {unsent.selection.quote}
            </q>
          ) : null}
          <p className="wrap-anywhere whitespace-pre-wrap">{unsent.text}</p>
          <Button
            size="xs"
            variant="link"
            onClick={() => {
              setNote(undefined);
            }}
          >
            Discard feedback
          </Button>
        </Callout>
      ) : null}
      {expanded && draft.status !== "approved" ? (
        <ReviewComparison
          key={draft.number}
          document={document}
          draft={draft}
          disabled={disabled}
          submitting={write.isPending}
          canReview={state.canReview && !stale && !unsent}
          input={note?.number === draft.number ? note : undefined}
          onFeedback={(input) => {
            setNote({ ...input, number: draft.number });
          }}
          onDecision={(decision) => {
            write.mutate(decision, {
              onSuccess: () => {
                setNote(undefined);
              },
            });
          }}
        />
      ) : null}
      {draft?.status === "draft" && !stale && state.canEdit ? (
        <Button
          className="self-end"
          size="sm"
          disabled={disabled || unsent !== undefined}
          onClick={() => {
            write.mutate({ draftNumber: draft.number });
          }}
        >
          Request review of draft {draft.number}
        </Button>
      ) : null}
    </Panel>
  );
}
