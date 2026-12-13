import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import {
  describeActivity,
  loggedDecisionIds,
} from "@/pages/issues/activity.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useCommentWrites } from "@/pages/issues/components/conversation/use-comment-writes.ts";
import {
  useActivity,
  useDecisionKeys,
  useThreads,
} from "@/integrations/issues/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { Thread } from "@/integrations/issues/api.ts";
import type {
  Comment,
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

const conflictText =
  "Someone else changed this comment while you were working. It has been reloaded with your text kept; save it again.";

/**
 * The comment being edited: the version the person started from (sent with
 * the save, so a newer edit is refused with a 409) and, after a conflict,
 * the newer text they are now editing on top of.
 */
interface Editing {
  readonly id: string;
  readonly version: number;
  readonly newer: string | null;
}

/** The text being written for one form: a reply to a thread, or an edit. */
interface Draft {
  readonly target: string;
  readonly text: string;
}

const replyTarget = (rootId: string) => `reply:${rootId}`;
const editTarget = (commentId: string) => `edit:${commentId}`;

function findComment(
  threads: readonly Thread[] | undefined,
  id: string,
): Comment | undefined {
  for (const thread of threads ?? []) {
    if (thread.root.id === id) return thread.root;

    const reply = thread.replies.find((comment) => comment.id === id);

    if (reply) return reply;
  }

  return undefined;
}

/**
 * The Activity panel's data and state: activity lines, comment threads,
 * the new comment's text, which comment is being replied to or edited and
 * its draft, and the notice after a failed write. The drafts live here so
 * they outlast their forms, which the comment filter can hide and the
 * comment order can move; a reply's or edit's draft belongs to that reply
 * or edit, so a write that completes clears only its own. `onPosted` hears of each new
 * top-level comment. Conflicts and refusals of rights read everything
 * again.
 */
export function useConversation(
  issue: IssueDetail,
  states: readonly WorkflowState[] | undefined,
  onPosted: (comment: Comment) => void,
) {
  const key = issue.identifier;
  const { queryClient } = useServices();
  const threads = useThreads(key, true);
  const activity = useActivity(issue, true);
  const entries = activity.data?.items ?? [];
  const decisionKeys = useDecisionKeys(loggedDecisionIds(entries));
  const writes = useCommentWrites(issue);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [newComment, setNewComment] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  const fail = (error: unknown) => {
    const problem = toApiError(error);
    const conflict = problem.kind === "versionConflict";

    setNotice(conflict ? conflictText : writeProblem(problem, "comment"));

    if (conflict || problem.kind === "forbidden") {
      void queryClient.invalidateQueries({ queryKey: issueKeys.detail(key) });
      void queryClient.invalidateQueries({
        queryKey: issueKeys.activity(issue.id),
      });
    }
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

  const replying = replyTo === null ? null : replyTarget(replyTo);
  const target = editing === null ? replying : editTarget(editing.id);

  /** Forgets one form's draft, if it is still the one being written. */
  const clearDraft = (done: string) => {
    setDraft((current) => (current?.target === done ? null : current));
  };

  const failed = threads.data === undefined ? threads.error : activity.error;

  // After a conflict: read the comments again, and edit on top of the
  // newer comment, which is shown above the person's kept text.
  const rebaseEdit = async (id: string) => {
    await queryClient.refetchQueries({ queryKey: issueKeys.threads(key) });

    const latest = findComment(
      queryClient.getQueryData<readonly Thread[]>(issueKeys.threads(key)),
      id,
    );

    if (latest)
      setEditing((current) =>
        current?.id === id
          ? { id, version: latest.version, newer: latest.body }
          : current,
      );
  };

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
    /** The text in the new comment box. */
    projectKey: issue.projectKey,
    newComment,
    handleNewCommentChange: setNewComment,
    /** The text of the reply or edit being written. */
    draft: draft?.target === target ? draft.text : "",
    handleDraftChange: (text: string) => {
      if (target !== null) setDraft({ target, text });
    },
    replyTo,
    editingId: editing?.id ?? null,
    /** The newer comment, after a conflict while editing. */
    newerText: editing?.newer ?? null,
    startReply: (id: string | null) => {
      setEditing(null);
      setDraft(null);
      setReplyTo(id);
    },
    startEdit: (comment: Comment | null) => {
      setReplyTo(null);
      setDraft(
        comment === null
          ? null
          : { target: editTarget(comment.id), text: comment.body },
      );
      setEditing(
        comment === null
          ? null
          : { id: comment.id, version: comment.version, newer: null },
      );
    },
    /**
     * Posts the new comment's text. Once posted it clears the box, unless
     * the person has since written something else there; a refused post
     * keeps the text.
     */
    comment: async () => {
      const sent = newComment;
      const body = sent.trim();

      if (body === "") {
        setNotice("Write a comment first.");

        return;
      }

      const posted = await attempt(async () => {
        onPosted(await writes.post(body, null));
      });

      if (posted) setNewComment((current) => (current === sent ? "" : current));
    },
    // A reply joins a thread the comment filter shows, which stays shown.
    reply: async (root: Comment, body: string) => {
      if (await attempt(async () => writes.post(body.trim(), root.id))) {
        setReplyTo((current) => (current === root.id ? null : current));
        clearDraft(replyTarget(root.id));
      }
    },
    edit: async (comment: Comment, body: string) => {
      const version =
        editing?.id === comment.id ? editing.version : comment.version;

      const done = () => {
        setEditing((current) => (current?.id === comment.id ? null : current));
        clearDraft(editTarget(comment.id));
      };

      if (body.trim() === comment.body.trim()) {
        done();

        return;
      }

      try {
        await writes.edit({ id: comment.id, version }, body.trim());
        setNotice(null);
        done();
      } catch (error) {
        fail(error);

        if (toApiError(error).kind === "versionConflict")
          await rebaseEdit(comment.id);
      }
    },
    setResolved: async (root: Comment, resolved: boolean) => {
      await attempt(async () => writes.resolve(root, resolved));
    },
  };
}

export type Conversation = ReturnType<typeof useConversation>;
