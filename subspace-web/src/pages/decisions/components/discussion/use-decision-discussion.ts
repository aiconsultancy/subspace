import { useState } from "react";

import {
  useDecisionComments,
  useWriteDecisionComment,
} from "@/integrations/decisions/comments.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { storeCommentOrder, storedCommentOrder } from "@/lib/comment-order.ts";

import type { DecisionCommentWrite } from "@/integrations/decisions/comments.ts";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { CommentOrder } from "@/lib/comment-order.ts";

export function useDecisionDiscussion(decision: DecisionDetail) {
  const { me } = useIdentity();
  const supported = me.features.includes("decisionLifecycle");
  const writable = !decision.project.archived;
  const comments = useDecisionComments(decision.id, null, supported);
  const mutation = useWriteDecisionComment(decision.id);
  const [order, setOrder] = useState(storedCommentOrder);
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const failure = comments.isError ? toApiError(comments.error) : null;
  const sent = mutation.isPending ? mutation.variables : undefined;

  async function write(change: DecisionCommentWrite) {
    try {
      await mutation.mutateAsync(change);

      return null;
    } catch (error) {
      return writeProblem(toApiError(error), "comment");
    }
  }

  async function add(onPosted: () => void) {
    const refusal = await write({ action: "add", body: draft });

    setNotice(refusal);

    if (refusal === null) {
      onPosted();
      setDraft("");
    }
  }

  function changeOrder(next: CommentOrder) {
    setOrder(next);
    storeCommentOrder(next);
  }

  return {
    me,
    supported,
    writable,
    comments,
    busy: mutation.isPending,
    order,
    changeOrder,
    draft,
    setDraft,
    /** Whether the new comment is being posted, and not a reply. */
    sendingDraft: sent?.action === "add" && sent.parent === undefined,
    notice,
    failure,
    write,
    add,
  };
}
