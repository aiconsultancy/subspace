import { createContext, use, useState } from "react";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { useReviewDecision } from "@/integrations/documents/reviews.ts";
import type { ReviewState, SaveDraft } from "@/integrations/documents/types.ts";
import type { ReviewInput } from "./ReviewComparison.tsx";

/** Only fields changed by the author can outlive a refused read. */
export interface LocalEdits {
  readonly title?: string | undefined;
  readonly content?: string | undefined;
  readonly interrupted?: boolean;
}

export interface ReviewNote {
  readonly scope: string;
  readonly number: number;
  readonly text: string;
}

export const ReviewInputs = createContext<{
  edits: LocalEdits | undefined;
  setEdits: (edits: LocalEdits | undefined) => void;
  note: ReviewNote | undefined;
  setNote: (note: ReviewNote | undefined) => void;
} | null>(null);

export function useReviewInputs() {
  const inputs = use(ReviewInputs);

  if (!inputs) throw new Error("Missing document review scope.");

  return inputs;
}

export function useSharedEdits(
  base: Pick<SaveDraft, "title" | "content">,
  copy: boolean,
  saving: boolean,
  onClose: () => void,
) {
  const inputs = useReviewInputs();
  const edits = copy || inputs.edits?.interrupted ? undefined : inputs.edits;
  const title = edits?.title ?? base.title;
  const content = edits?.content ?? base.content;

  const change = (newTitle: string, newContent: string) => {
    const changedTitle = newTitle !== base.title;
    const changedContent = newContent !== base.content;
    inputs.setEdits(
      changedTitle || changedContent
        ? {
            title: changedTitle ? newTitle : undefined,
            content: changedContent ? newContent : undefined,
          }
        : undefined,
    );
  };

  const close = () => {
    if (!copy) inputs.setEdits(undefined);
    onClose();
  };

  const guard = useDiscardGuard({
    dirty: title !== base.title || content !== base.content,
    onClose: () => {
      if (!saving) close();
    },
  });

  return { title, content, change, guard, close };
}

export function useReviewFeedback(
  id: string,
  scope: string,
  state: ReviewState,
  stale: boolean,
) {
  const write = useReviewDecision(id);
  const { note, setNote, edits } = useReviewInputs();
  const [selection, setSelection] = useState<ReviewInput["selection"]>();

  // The review poll can retire the draft before the document poll sees a
  // move. Keep the person's own words, but forget the old passage immediately.
  const sameDraft =
    scope === note?.scope &&
    note.number === state.draft?.number &&
    state.canEdit;

  if (!sameDraft && selection !== undefined) setSelection(undefined);

  const quote =
    sameDraft && typeof selection === "object" ? selection.quote : undefined;

  const current = sameDraft && state.canReview && !stale;
  const unsent = !current && (Boolean(note?.text) || Boolean(quote));

  const clearFeedback = () => {
    setNote(undefined);
    setSelection(undefined);
  };

  return {
    write,
    unsent,
    quote,
    clearFeedback,
    interrupted: edits?.interrupted,
    input: current ? { text: note.text, selection } : undefined,
    onFeedback: (input: ReviewInput) => {
      if (!state.draft || !state.canEdit || unsent) return;
      setNote({ text: input.text, scope, number: state.draft.number });
      setSelection(input.selection);
    },
  };
}
