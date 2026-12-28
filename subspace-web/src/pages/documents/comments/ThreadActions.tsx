import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { useCommentDraft } from "@/integrations/documents/comment-drafts.ts";

import { DraftForm } from "./DraftForm.tsx";

import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { DocumentComments } from "./use-document-comments.ts";
import type { ThreadWrites } from "./use-thread-writes.ts";

interface ThreadActionsProps {
  readonly root: DocumentComment;
  readonly comments: DocumentComments;
  readonly writes: ThreadWrites;
}

/** Reply with its form, and Resolve thread or Reopen thread, as each applies. */
export function ThreadActions({
  root: { id, version, deletedAt, resolved, resolvedBy },
  comments,
  writes,
}: ThreadActionsProps) {
  const target = { on: "reply", comment: id } as const;
  const reply = useCommentDraft(comments.documentId, target);
  const replying = reply.draft !== undefined;
  const [opened, setOpened] = useState(false);
  const writable = comments.readOnly === null && deletedAt === null;

  return (
    <>
      {resolved ? (
        <p className="text-[13px] font-semibold text-success">
          {resolvedBy === null
            ? "Resolved"
            : `Resolved by ${resolvedBy.displayName}`}
        </p>
      ) : null}
      {writable ? (
        <div className="flex flex-wrap gap-1">
          {resolved || replying ? null : (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                reply.change({});
                setOpened(true);
              }}
            >
              Reply
            </Button>
          )}
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="aria-disabled:opacity-50"
            // A button that is off would lose the focus.
            aria-disabled={writes.busy}
            onClick={() => {
              if (!writes.busy)
                void writes.run({
                  action: "resolve",
                  id,
                  version,
                  resolved: !resolved,
                });
            }}
          >
            {resolved ? "Reopen thread" : "Resolve thread"}
          </Button>
        </div>
      ) : null}
      {replying ? (
        <DraftForm
          comments={comments}
          target={target}
          focusOnOpen={opened}
          onClose={writes.handleClosed}
        />
      ) : null}
    </>
  );
}
