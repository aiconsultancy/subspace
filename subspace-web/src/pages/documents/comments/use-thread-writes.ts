import { useState } from "react";

import { useWriteDocumentComment } from "@/integrations/documents/comment-writes.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { focusIsLost } from "./focus-is-lost.ts";

import type { RefObject } from "react";
import type { DocumentCommentWrite } from "@/integrations/documents/comment-writes.ts";
import type { DocumentComment } from "@/integrations/documents/comments.ts";

type ThreadWrite = Extract<
  DocumentCommentWrite,
  { readonly action: "delete" | "resolve" }
>;

/**
 * The changes to a thread that have no form: Resolve, Reopen and Delete. The
 * thread's card takes the focus of a control or a form that goes with them.
 */
export function useThreadWrites(
  documentId: string,
  card: RefObject<HTMLElement | null>,
) {
  const write = useWriteDocumentComment(documentId);
  const [problem, setProblem] = useState<string | null>(null);

  const focusCard = () => {
    card.current?.focus({ preventScroll: true });
  };

  return {
    busy: write.isPending,
    /** Why the last one was refused. */
    problem,
    run: async (change: ThreadWrite) => {
      setProblem(null);

      try {
        await write.mutateAsync(change);

        // A deleted comment is about to lose its buttons.
        if (
          focusIsLost() ||
          (change.action === "delete" &&
            document.activeElement?.closest(`#comment-${change.id}`))
        )
          focusCard();
      } catch (error) {
        setProblem(writeProblem(toApiError(error), "comment"));
      }
    },
    /** After a form was saved, or cancelled, when its button still has the focus. */
    handleClosed: (saved: DocumentComment | null) => {
      if (saved === null || focusIsLost()) focusCard();
    },
  };
}

export type ThreadWrites = ReturnType<typeof useThreadWrites>;
