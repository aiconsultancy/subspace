import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  describeActivity,
  loggedDecisionIds,
} from "@/integrations/issues/activity.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useCommentWrites } from "@/pages/issues/components/conversation/use-comment-writes.ts";
import {
  useActivity,
  useDecisionKeys,
  useThreads,
} from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeErrorSentence } from "@/pages/issues/messages.ts";

import type {
  Comment,
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

const conflictText =
  "Someone else changed this comment while you were working. It has been reloaded with your text kept; save it again.";

/**
 * The Activity panel's data and state: activity lines, comment threads,
 * which comment is being replied to or edited, and the notice after a
 * failed write. Conflicts and refusals of rights read everything again.
 */
export function useConversation(
  issue: IssueDetail,
  states: readonly WorkflowState[] | undefined,
) {
  const key = issue.identifier;
  const { queryClient } = useServices();
  const threads = useThreads(key, true);
  const activity = useActivity(key, true);
  const entries = activity.data?.items ?? [];
  const decisionKeys = useDecisionKeys(loggedDecisionIds(entries));
  const writes = useCommentWrites(key);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fail = (error: unknown) => {
    const problem = toApiError(error);
    const conflict = problem.kind === "versionConflict";

    setNotice(conflict ? conflictText : writeErrorSentence(problem, "comment"));

    if (conflict || problem.kind === "forbidden")
      void queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) });
  };

  /** Runs a write; true when it worked. */
  const attempt = async (write: () => Promise<unknown>) => {
    try {
      await write();
      setNotice(null);

      return true;
    } catch (error) {
      fail(error);

      return false;
    }
  };

  const failed = threads.data === undefined ? threads.error : activity.error;

  return {
    lines:
      activity.data === undefined
        ? undefined
        : describeActivity(entries, {
            issueType: issue.type,
            states,
            decisionKeys,
          }),
    moreActivity: (activity.data?.nextCursor ?? null) !== null,
    threads: threads.data,
    problem:
      (threads.data === undefined || activity.data === undefined) &&
      failed !== null
        ? toApiError(failed)
        : null,
    handleRetry: () => {
      void threads.refetch();
      void activity.refetch();
    },
    busy: writes.busy,
    notice,
    replyTo,
    editingId,
    startReply: (id: string | null) => {
      setEditingId(null);
      setReplyTo(id);
    },
    startEdit: (id: string | null) => {
      setReplyTo(null);
      setEditingId(id);
    },
    comment: async (body: string) => {
      if (body.trim() === "") {
        setNotice("Write a comment first.");

        return false;
      }

      return attempt(async () => writes.post(body.trim(), null));
    },
    reply: async (root: Comment, body: string) => {
      if (await attempt(async () => writes.post(body.trim(), root.id)))
        setReplyTo(null);
    },
    edit: async (comment: Comment, body: string) => {
      if (
        body.trim() === comment.body.trim() ||
        (await attempt(async () => writes.edit(comment, body.trim())))
      )
        setEditingId(null);
    },
    setResolved: async (root: Comment, resolved: boolean) => {
      await attempt(async () => writes.resolve(root, resolved));
    },
  };
}

export type Conversation = ReturnType<typeof useConversation>;
