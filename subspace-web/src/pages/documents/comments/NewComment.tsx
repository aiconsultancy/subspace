import { Button } from "@/components/ui/button.tsx";
import {
  commentDraftKey,
  useCommentDraft,
  useCommentDrafts,
} from "@/integrations/documents/comment-drafts.ts";
import { quoteText } from "@/lib/markdown/quote-text.ts";

import { DraftForm } from "./DraftForm.tsx";
import { PassageQuote } from "./PassageQuote.tsx";
import { focusIsLost } from "./focus-is-lost.ts";

import type { DocumentComments } from "./use-document-comments.ts";

const target = { on: "document" } as const;

/** Writes a comment on the document, or on the passage chosen in its text. */
export function NewComment({
  comments,
}: {
  readonly comments: DocumentComments;
}) {
  const { documentId, readOnly, rendered, started, showThread } = comments;
  const key = commentDraftKey(documentId, target);
  const drafts = useCommentDrafts();
  const draft = useCommentDraft(key);
  const passage = draft?.passage ?? null;

  if (readOnly !== null && (draft?.text ?? "").trim() === "")
    return <p className="text-[13px] text-muted-foreground">{readOnly}</p>;

  return (
    <div className="flex flex-col gap-2">
      {passage === null ? null : (
        <div className="flex flex-col items-start gap-1">
          <PassageQuote words={quoteText(passage.quote)} onShow={null} />
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={draft?.sending}
            onClick={() => {
              drafts.change(key, { passage: null });
            }}
          >
            Remove quote
          </Button>
        </div>
      )}
      <DraftForm
        // Begun again from the text, it takes the focus again.
        key={started}
        comments={comments}
        target={target}
        label="Add a comment"
        submitLabel="Comment"
        hint={
          rendered && passage === null
            ? "Select text to comment on a passage."
            : undefined
        }
        focusOnOpen={started > 0}
        stays
        toWrite={({ text, passage: about }) => ({
          action: "add",
          body: text,
          passage: about,
        })}
        onClose={(saved) => {
          if (saved && focusIsLost()) showThread(saved.id);
        }}
      />
    </div>
  );
}
