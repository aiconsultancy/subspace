import { useId, useState } from "react";

import { Button } from "@/components/ui/button.tsx";

import { ArchivedReplies } from "./ArchivedReplies.tsx";
import { CommentArticle } from "./CommentArticle.tsx";

import type { Comment } from "@/integrations/issues/types.ts";
import type { Conversation } from "./use-conversation.ts";

interface ArchivedThreadProps {
  readonly issueKey: string;
  readonly conversation: Conversation;
  readonly userId: string;
  readonly root: Comment;
  readonly canRestore: boolean;
  readonly onRestored: () => void;
}

/** A read-only root with a reply disclosure and a restore action for contributors. */
export function ArchivedThread({
  issueKey,
  root,
  conversation,
  userId,
  canRestore,
  onRestored,
}: ArchivedThreadProps) {
  const [expanded, setExpanded] = useState(false);
  const repliesId = useId();

  const restore = async () => {
    if (await conversation.setArchived(root, false)) onRestored();
  };

  return (
    <li className="flex flex-col gap-2.5 border-b border-line py-3">
      <CommentArticle
        comment={root}
        thread={null}
        conversation={conversation}
        canDiscuss={false}
        userId={userId}
      />
      {root.resolved ? (
        <p className="text-[13px] font-semibold text-success">Resolved</p>
      ) : null}
      {root.hasReplies || canRestore ? (
        <div className="flex flex-wrap gap-1">
          {root.hasReplies ? (
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={expanded}
              aria-controls={repliesId}
              onClick={() => {
                setExpanded(!expanded);
              }}
            >
              {expanded
                ? "Hide replies"
                : `Show replies (${String(root.replyCount)})`}
            </Button>
          ) : null}
          {canRestore ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={conversation.busy}
              onClick={() => {
                void restore();
              }}
            >
              Restore thread
            </Button>
          ) : null}
        </div>
      ) : null}
      {root.hasReplies ? (
        <div id={repliesId} hidden={!expanded}>
          {expanded ? (
            <ArchivedReplies
              issueKey={issueKey}
              rootId={root.id}
              conversation={conversation}
              userId={userId}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
